import { Client } from "pg";

const VALID_PG_IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
const INITIAL_BACKOFF_MS = 250;
const MAX_BACKOFF_MS = 30_000;

export interface PostgresRealtimeListenerOptions {
  connectionString: string;
  schema?: string;
  /** Defaults to `prood_realtime`. Must be a safe PostgreSQL identifier. */
  channel?: string;
  onNotify: (workspaceId: string) => void;
  onError?: (error: Error) => void;
}

export interface PostgresRealtimeListener {
  isConnected(): boolean;
  close(): Promise<void>;
}

function quoteIdentifier(identifier: string): string {
  return `"${identifier.replace(/"/g, '""')}"`;
}

/**
 * Dedicated PostgreSQL LISTEN connection for realtime wakeups. The connection
 * reconnects with capped exponential backoff after network/server failures and
 * `close()` tears it down without leaving timers or sockets behind.
 */
export async function createPostgresRealtimeListener(
  options: PostgresRealtimeListenerOptions,
): Promise<PostgresRealtimeListener> {
  const channel = options.channel ?? "prood_realtime";
  if (!VALID_PG_IDENTIFIER.test(channel)) {
    throw new RangeError(`Invalid PostgreSQL NOTIFY channel: ${channel}`);
  }
  if (options.schema !== undefined && !VALID_PG_IDENTIFIER.test(options.schema)) {
    throw new RangeError(`Invalid PostgreSQL schema identifier: ${options.schema}`);
  }

  const reportError = (error: unknown): void => {
    const normalized = error instanceof Error ? error : new Error(String(error));
    if (options.onError) {
      options.onError(normalized);
      return;
    }
    console.error("[prood:postgres] realtime listener error:", normalized);
  };

  let closed = false;
  let connected = false;
  let activeClient: Client | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let generation = 0;
  let backoffMs = INITIAL_BACKOFF_MS;

  const clearReconnectTimer = (): void => {
    if (reconnectTimer !== null) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  };

  const scheduleReconnect = (): void => {
    if (closed || reconnectTimer !== null) {
      return;
    }
    const delay = backoffMs;
    backoffMs = Math.min(MAX_BACKOFF_MS, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectAndListen().catch((error) => {
        reportError(error);
        scheduleReconnect();
      });
    }, delay);
    if (typeof reconnectTimer === "object" && "unref" in reconnectTimer) {
      reconnectTimer.unref();
    }
  };

  const disposeClient = async (client: Client): Promise<void> => {
    client.removeAllListeners();
    try {
      await client.end();
    } catch {
      // The socket may already be gone; nothing else to release.
    }
  };

  const connectAndListen = async (): Promise<void> => {
    if (closed) {
      return;
    }
    const attemptGeneration = ++generation;
    const client = new Client({
      connectionString: options.connectionString,
      ...(options.schema !== undefined
        ? { options: `-c search_path=${options.schema}` }
        : {}),
    });
    activeClient = client;

    client.on("notification", (message) => {
      if (
        !closed &&
        message.channel === channel &&
        typeof message.payload === "string" &&
        message.payload.length > 0
      ) {
        try {
          options.onNotify(message.payload);
        } catch (error) {
          reportError(error);
        }
      }
    });
    client.on("error", (error) => {
      reportError(error);
      if (attemptGeneration === generation && !closed) {
        void disconnectAndReconnect(client, attemptGeneration);
      }
    });
    client.on("end", () => {
      if (attemptGeneration === generation && !closed) {
        void disconnectAndReconnect(client, attemptGeneration);
      }
    });

    try {
      await client.connect();
      if (closed || attemptGeneration !== generation) {
        await disposeClient(client);
        return;
      }
      await client.query(`LISTEN ${quoteIdentifier(channel)}`);
      connected = true;
      backoffMs = INITIAL_BACKOFF_MS;
    } catch (error) {
      connected = false;
      if (activeClient === client) {
        activeClient = null;
      }
      await disposeClient(client);
      throw error;
    }
  };

  const disconnectAndReconnect = async (
    client: Client,
    attemptGeneration: number,
  ): Promise<void> => {
    connected = false;
    // Bump the generation so late notifications from this client are ignored.
    if (attemptGeneration === generation) {
      generation += 1;
    }
    if (activeClient === client) {
      activeClient = null;
    }
    await disposeClient(client);
    if (!closed) {
      scheduleReconnect();
    }
  };

  try {
    await connectAndListen();
  } catch (error) {
    closed = true;
    clearReconnectTimer();
    const client = activeClient;
    activeClient = null;
    if (client) {
      await disposeClient(client);
    }
    throw error;
  }

  return {
    isConnected(): boolean {
      return connected && !closed;
    },
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      connected = false;
      generation += 1;
      clearReconnectTimer();
      const client = activeClient;
      activeClient = null;
      if (client) {
        await disposeClient(client);
      }
    },
  };
}
