import type { Delivery } from "@prood/application";

export type DraflowFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface DraflowHttpDispatcherConfig {
  /** Base URL of the Draflow server, for example `http://127.0.0.1:8787`. */
  baseUrl: string;
  /** Scoped service token sent as `Authorization: Bearer <token>`. */
  serviceToken: string;
  /** Per-request timeout. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Delivery endpoint path. Defaults to `/api/v1/prood/deliveries`. */
  path?: string;
  /** Injectable fetch implementation for tests or custom transports. */
  fetch?: DraflowFetch;
}

export interface DraflowDispatchErrorOptions {
  retryable: boolean;
  status?: number;
  code?: string;
  cause?: unknown;
}

/**
 * A failed Draflow dispatch. `retryable` distinguishes capacity/transport
 * failures (429, 503 QueueFull, timeouts, 5xx) from terminal 4xx failures.
 */
export class DraflowDispatchError extends Error {
  readonly retryable: boolean;
  readonly status: number | undefined;
  readonly code: string | undefined;

  constructor(message: string, options: DraflowDispatchErrorOptions) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = "DraflowDispatchError";
    this.retryable = options.retryable;
    this.status = options.status;
    this.code = options.code;
  }
}

export function isRetryableDraflowDispatchError(error: unknown): boolean {
  return error instanceof DraflowDispatchError && error.retryable;
}

const DEFAULT_DELIVERY_PATH = "/api/v1/prood/deliveries";
const DEFAULT_TIMEOUT_MS = 10_000;

function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) {
    throw new Error(`${label} must not be empty`);
  }
  return trimmed;
}

function resolveDeliveryUrl(baseUrl: string, path: string): string {
  const trimmedBase = requireNonEmpty(baseUrl, "Draflow baseUrl").replace(/\/+$/, "");
  const parsed = new URL(trimmedBase);
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`Draflow baseUrl must use http(s): ${baseUrl}`);
  }
  const suffix = path.trim().startsWith("/") ? path.trim() : `/${path.trim()}`;
  return `${trimmedBase}${suffix}`;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

function isCapacityRejection(status: number, body: string): boolean {
  if (status === 429) return true;
  if (status !== 503) return false;
  try {
    const parsed = JSON.parse(body);
    return parsed?.code === "QueueFull" || parsed?.error === "QueueFull";
  } catch { return false; }
}

// This is Draflow describeDelivery().key. Revision and proposal are checked
// separately by the receiver so a conflicting replay cannot create a second run.
async function deliveryKey(d: Delivery): Promise<string> {
  const identity = JSON.stringify([d.organization, d.project, d.event, d.rule]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(identity));
  return Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, "0")).join("");
}

function parseRunId(text: string, key: string): string | null {
  const ids = new Set<string>();
  function collect(value: unknown, depth: number): boolean {
    if (!value || typeof value !== "object" || Array.isArray(value) || depth > 4) return false;
    const record = value as Record<string, unknown>;
    if (record.accepted === false || record.error || (record.deliveryId !== undefined && record.deliveryId !== key)) return false;
    for (const field of ["run", "runId", "run_id", "deliveryRun", "delivery_run"]) {
      const id = record[field];
      if (id === undefined) continue;
      if (typeof id !== "string" || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(id)) return false;
      ids.add(id);
    }
    for (const field of ["delivery", "receipt", "data", "result"]) {
      if (record[field] !== undefined && !collect(record[field], depth + 1)) return false;
    }
    return true;
  }
  try {
    return collect(JSON.parse(text), 0) && ids.size === 1 ? [...ids][0]! : null;
  } catch { return null; }
}

/**
 * Creates the forward-direction Prood -> Draflow dispatcher described in
 * ADR-0002. The returned function posts a `Delivery` and resolves with the
 * durable receipt/run id returned by Draflow.
 */
export function createDraflowHttpDispatcher(
  config: DraflowHttpDispatcherConfig,
): (delivery: Delivery) => Promise<string> {
  const url = resolveDeliveryUrl(
    config.baseUrl,
    config.path ?? DEFAULT_DELIVERY_PATH,
  );
  const serviceToken = requireNonEmpty(
    config.serviceToken,
    "Draflow serviceToken",
  );
  const timeoutMs =
    config.timeoutMs === undefined
      ? DEFAULT_TIMEOUT_MS
      : Math.max(1, Math.trunc(config.timeoutMs));
  if (!Number.isFinite(timeoutMs)) {
    throw new RangeError(`Invalid Draflow timeoutMs: ${config.timeoutMs}`);
  }
  const fetchImpl = config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("No fetch implementation is available for Draflow dispatch");
  }

  return async function dispatchDelivery(delivery: Delivery): Promise<string> {
    const body = JSON.stringify(delivery);
    const key = await deliveryKey(delivery);
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new DraflowDispatchError(
            `Draflow delivery timed out after ${timeoutMs}ms`,
            {
              retryable: true,
              code: "DRAFLOW_TIMEOUT",
            },
          ),
        );
      }, timeoutMs);
      if (typeof timer === "object" && "unref" in timer) {
        timer.unref();
      }
    });

    let response: Response;
    let text: string;
    try {
      const requestPromise = (async () => {
        const res = await fetchImpl(url, {
          redirect: "error",
          method: "POST",
          headers: {
            "Idempotency-Key": key,
            Authorization: `Bearer ${serviceToken}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body,
          signal: controller.signal,
        });
        // Keep the abort timer armed while reading the response body so a
        // stalled server that flushed headers cannot hang the worker or stop().
        const bodyText = await res.text();
        return { res, bodyText };
      })();
      // Prevent late unhandled rejections if the timeout wins the race.
      void requestPromise.catch(() => undefined);

      const completed = await Promise.race([requestPromise, timeoutError]);
      response = completed.res;
      text = completed.bodyText;
    } catch (error) {
      if (error instanceof DraflowDispatchError) {
        throw error;
      }
      const aborted =
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      throw new DraflowDispatchError(
        aborted
          ? `Draflow delivery timed out after ${timeoutMs}ms`
          : "Draflow delivery request failed",
        {
          retryable: true,
          code: aborted ? "DRAFLOW_TIMEOUT" : "DRAFLOW_TRANSPORT_ERROR",
          cause: error,
        },
      );
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }

    if (!response.ok) {
      const retryable =
        isRetryableStatus(response.status);
      throw new DraflowDispatchError(
        `Draflow delivery rejected (${response.status})`,
        {
          retryable,
          status: response.status,
          code: isCapacityRejection(response.status, text) ? "DRAFLOW_CAPACITY"
            : retryable ? "DRAFLOW_RETRYABLE" : "DRAFLOW_TERMINAL",
        },
      );
    }

    const run = parseRunId(text, key);
    if (!run) {
      throw new DraflowDispatchError(
        "Draflow accepted the delivery without returning a durable receipt id",
        {
          retryable: true,
          status: response.status,
          code: "DRAFLOW_MISSING_RECEIPT",
        },
      );
    }
    return run;
  };
}
