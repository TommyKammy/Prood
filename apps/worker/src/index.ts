import { startTaskNotifications } from "./task-notifications.js";
import { assertRecoveryReady, createWorkerService } from "@prood/persistence-common";
import { exportRecovery } from "./recovery.js";
export * from "./recovery.js";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createRealtimeUseCases,
  createSystemIdGenerator,
  getRetentionPolicyWarnings,
  resolveAuditBackpressurePolicyFromEnv,
  resolveRetentionPolicyFromEnv,
  type Clock,
  type PostgresTxidGuardMode,
} from "@prood/application";
import { createSmtpEmailTransportFromEnv } from "@prood/integration-email";
import { createProodAccessKitEvaluatorFromEnv } from "@prood/integration-accesskit";
import { createOtelTelemetryFromEnv } from "@prood/integration-otel";
import { createRetracedOutboxDispatcherFromEnv } from "@prood/integration-retraced";
import {
  createAttachmentStorageFromEnv,
  resolveAttachmentLimitsFromEnv,
} from "@prood/integration-storage";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import { createPostgresDatabase } from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import {
  createDraflowHttpDispatcher,
  type DraflowFetch,
} from "./draflow-client.js";
import {
  resolveWorkerMetricsServerConfig,
  startWorkerMetricsServer,
  type WorkerMetricsServerHandle,
} from "./metrics-server.js";
import {
  createProodWorker,
  resolveWorkerOutboxRetryOptions,
  type ProodWorker,
} from "./worker.js";

export * from "./draflow-client.js";
export * from "./metrics-server.js";
export * from "./worker.js";

export interface WorkerProcessOptions {
  outboxDispatcher?: Parameters<typeof createProodWorker>[0]["outboxDispatcher"];
  automationDispatcher?: Parameters<typeof createProodWorker>[0]["automationDispatcher"];
  emailTransport?: Parameters<typeof createProodWorker>[0]["emailTransport"];
  emailAppBaseUrl?: string | null;
  attachmentStorage?: Parameters<typeof createProodWorker>[0]["attachmentStorage"];
  authzEvaluator?: Parameters<typeof createProodWorker>[0]["authzEvaluator"];
  fetch?: DraflowFetch;
  clock?: Clock;
}

export interface WorkerProcessHandle {
  worker: ProodWorker;
  db: KyselyBackedDatabaseClient;
  metricsServer?: WorkerMetricsServerHandle;
  shutdown(): Promise<void>;
}

function parseOptionalPositiveInt(
  raw: string | undefined,
  label: string,
): number | undefined {
  if (raw === undefined || raw.trim() === "") {
    return undefined;
  }
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    throw new RangeError(`Expected a positive integer for ${label}: ${raw}`);
  }
  return Math.trunc(parsed);
}

export function resolvePostgresTxidGuardMode(
  env: NodeJS.ProcessEnv = process.env,
): PostgresTxidGuardMode {
  const raw = env.PROOD_PG_TXID_GUARD_MODE?.trim();
  if (!raw) {
    return "refuse";
  }
  if (raw === "refuse" || raw === "auto-finalize") {
    return raw;
  }
  throw new Error(
    `Invalid PROOD_PG_TXID_GUARD_MODE: ${raw} (expected refuse or auto-finalize)`,
  );
}

/**
 * Worker-local database selector. Kept in `apps/worker` (rather than importing
 * `apps/server`) so the server -> worker dependency stays one-directional.
 */
export function selectWorkerDatabaseClient(
  env: NodeJS.ProcessEnv = process.env,
): KyselyBackedDatabaseClient {
  const driver =
    env.PROOD_DB_DRIVER ?? (env.DATABASE_URL ? "postgres" : "sqlite");
  if (driver === "postgres") {
    const url = env.DATABASE_URL;
    if (!url) {
      throw new Error("DATABASE_URL is required when PROOD_DB_DRIVER=postgres");
    }
    const schema = env.PROOD_PG_SCHEMA?.trim();
    return createPostgresDatabase({
      connectionString: url,
      ...(schema ? { schema } : {}),
    });
  }
  if (driver === "sqlite") {
    const dbPath =
      env.PROOD_SQLITE_PATH ?? resolve(process.cwd(), "prood.sqlite");
    return createSqliteDatabase({ filePath: dbPath });
  }
  throw new Error(`Unsupported PROOD_DB_DRIVER: ${driver}`);
}

function createEnvironmentDraflowDispatcher(
  env: NodeJS.ProcessEnv,
  fetchImpl: DraflowFetch | undefined,
) {
  const baseUrl = env.PROOD_DRAFLOW_URL?.trim();
  if (!baseUrl) {
    return undefined;
  }
  const serviceToken = env.PROOD_DRAFLOW_SERVICE_TOKEN?.trim();
  if (!serviceToken) {
    throw new Error(
      "PROOD_DRAFLOW_SERVICE_TOKEN is required when PROOD_DRAFLOW_URL is set",
    );
  }
  const path = env.PROOD_DRAFLOW_DELIVERY_PATH?.trim();
  const timeoutMs = parseOptionalPositiveInt(
    env.PROOD_DRAFLOW_TIMEOUT_MS,
    "PROOD_DRAFLOW_TIMEOUT_MS",
  );
  return createDraflowHttpDispatcher({
    baseUrl,
    serviceToken,
    ...(path ? { path } : {}),
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

/**
 * Starts the standalone unified worker process. A refused PostgreSQL txid guard
 * closes the DB and rejects so the CLI entry exits non-zero.
 */
export async function startWorkerProcess(
  env: NodeJS.ProcessEnv = process.env,
  processOptions: WorkerProcessOptions = {},
): Promise<WorkerProcessHandle> {
  const db = selectWorkerDatabaseClient(env);
  let telemetry: ReturnType<typeof createOtelTelemetryFromEnv> | undefined;
  try {
    await db.migrate();
    await assertRecoveryReady(db);

    if (db.driver === "postgres") {
      const guard = await createRealtimeUseCases({
        uow: db.uow,
        clock: processOptions.clock ?? { now: () => new Date() },
        idGenerator: createSystemIdGenerator(),
      }).checkPostgresTxidGuard({
        mode: resolvePostgresTxidGuardMode(env),
      });
      if (!guard.ok) {
        throw new Error(
          `PostgreSQL realtime txid guard refused worker startup: MAX(txid)=${guard.maxTxid} >= pg_snapshot_xmax=${guard.xmax}; run "prood restore finalize" or set PROOD_PG_TXID_GUARD_MODE=auto-finalize`,
        );
      }
    }

    const automationDispatcher =
      processOptions.automationDispatcher ??
      createEnvironmentDraflowDispatcher(env, processOptions.fetch);

    const outboxDispatcher =
      processOptions.outboxDispatcher ??
      createRetracedOutboxDispatcherFromEnv(env, processOptions.fetch);

    const envSmtp = processOptions.emailTransport
      ? undefined
      : createSmtpEmailTransportFromEnv(env);
    const emailTransport =
      processOptions.emailTransport ?? envSmtp?.transport;
    const emailAppBaseUrl =
      processOptions.emailAppBaseUrl !== undefined
        ? processOptions.emailAppBaseUrl
        : (envSmtp?.appBaseUrl ??
          env.PROOD_APP_BASE_URL?.trim() ??
          env.PROOD_BASE_URL?.trim() ??
          null);

    const attachmentStorage =
      processOptions.attachmentStorage ??
      createAttachmentStorageFromEnv(env, {
        ...(processOptions.fetch ? { fetch: processOptions.fetch } : {}),
      });
    const attachmentLimits = resolveAttachmentLimitsFromEnv(env);
    const retentionPolicy = resolveRetentionPolicyFromEnv(env, {
      ...(attachmentLimits.deletedRetentionMs !== undefined
        ? { attachmentDeletedRetentionMs: attachmentLimits.deletedRetentionMs }
        : {}),
    });
    for (const warning of getRetentionPolicyWarnings(retentionPolicy)) {
      console.warn(`[prood-worker] ${warning}`);
    }

    const authzEvaluator =
      processOptions.authzEvaluator ?? createProodAccessKitEvaluatorFromEnv(env);
    telemetry = createOtelTelemetryFromEnv(env, {
      defaultServiceName: "prood-worker",
    });
    const retryOptions = resolveWorkerOutboxRetryOptions(env);
    const auditBackpressurePolicy = resolveAuditBackpressurePolicyFromEnv(env, {
      retracedConfigured: Boolean(outboxDispatcher),
    });
    const worker = createProodWorker({
      recoverWorkerJobs: () => createWorkerService(db).recoverJobs(),
      recoveryExport: () => exportRecovery(db, env),
      uow: db.uow,
      authzEvaluator,
      telemetry,
      auditBackpressurePolicy,
      retentionPolicy,
      ...retryOptions,
      ...(processOptions.clock ? { clock: processOptions.clock } : {}),
      ...(outboxDispatcher ? { outboxDispatcher } : {}),
      ...(automationDispatcher ? { automationDispatcher } : {}),
      ...(emailTransport ? { emailTransport, emailAppBaseUrl } : {}),
      attachmentStorage,
      attachmentGc: {
        ...(attachmentLimits.uploadGraceMs !== undefined
          ? { uploadGraceMs: attachmentLimits.uploadGraceMs }
          : {}),
        ...(attachmentLimits.deletedRetentionMs !== undefined
          ? { deletedRetentionMs: attachmentLimits.deletedRetentionMs }
          : {}),
      },
    });
    await worker.start();
    const metricsConfig = resolveWorkerMetricsServerConfig(env);
    let metricsServer: WorkerMetricsServerHandle | undefined;
    if (metricsConfig) {
      try {
        metricsServer = await startWorkerMetricsServer({
          worker,
          host: metricsConfig.host,
          port: metricsConfig.port,
        });
      } catch (error) {
        await worker.stop().catch(() => undefined);
        if (envSmtp?.transport.close) {
          await envSmtp.transport.close().catch(() => undefined);
        }
        throw error;
      }
    }
    console.log(
      `[prood-worker] started ${worker.workerId} (${db.driver})${
        outboxDispatcher ? " with Retraced dispatch" : ""
      }${automationDispatcher ? " with Draflow dispatch" : ""}${
        emailTransport ? " with SMTP email dispatch" : ""
      }${metricsServer ? ` metrics=${metricsServer.url}` : ""}`,
    );

    const stopNotices = env.PROOD_TASK_NOTIFICATION_KEYS_FILE
      ? startTaskNotifications(db.uow, env.PROOD_TASK_NOTIFICATION_KEYS_FILE) : undefined;
    let shutdownPromise: Promise<void> | null = null;
    const shutdown = (): Promise<void> => {
      if (shutdownPromise) {
        return shutdownPromise;
      }
      shutdownPromise = (async () => {
        try {
          if (metricsServer) {
            await metricsServer.close().catch(() => undefined);
          }
          await stopNotices?.();
          await worker.stop();
        } finally {
          if (envSmtp?.transport.close) {
            await envSmtp.transport.close().catch(() => undefined);
          }
          await db.close();
          await telemetry?.shutdown?.().catch(() => undefined);
        }
      })();
      return shutdownPromise;
    };

    const stopAndExit = (signal: string) => {
      void shutdown()
        .then(() => {
          console.log(`[prood-worker] stopped after ${signal}`);
          process.exit(0);
        })
        .catch((error) => {
          console.error("[prood-worker] shutdown failed:", error);
          process.exit(1);
        });
    };
    process.once("SIGINT", () => stopAndExit("SIGINT"));
    process.once("SIGTERM", () => stopAndExit("SIGTERM"));

    return {
      worker,
      db,
      ...(metricsServer ? { metricsServer } : {}),
      shutdown,
    };
  } catch (error) {
    await db.close().catch(() => undefined);
    await telemetry?.shutdown?.().catch(() => undefined);
    throw error;
  }
}

const entryPath = process.argv[1];
if (
  entryPath &&
  fileURLToPath(import.meta.url) === resolve(entryPath)
) {
  void startWorkerProcess().catch((error) => {
    console.error(
      "[prood-worker] startup failed:",
      error instanceof Error ? error.message : error,
    );
    process.exitCode = 1;
  });
}
