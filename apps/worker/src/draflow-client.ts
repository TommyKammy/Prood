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
  return (
    status === 408 ||
    status === 425 ||
    status === 429 ||
    status === 500 ||
    status === 502 ||
    status === 503 ||
    status === 504
  );
}

function bodyMentionsQueueFull(text: string): boolean {
  return /queue[\s_-]?full/i.test(text);
}

function extractRunId(value: unknown, depth = 0): string | null {
  if (depth > 4) {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed ? trimmed : null;
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  for (const key of ["run", "runId", "run_id", "deliveryRun", "delivery_run"]) {
    const candidate = record[key];
    if (typeof candidate === "string" && candidate.trim()) {
      return candidate.trim();
    }
  }
  for (const key of ["delivery", "receipt", "data", "result"]) {
    const nested = extractRunId(record[key], depth + 1);
    if (nested) {
      return nested;
    }
  }
  return null;
}

function parseRunId(text: string): string | null {
  const trimmed = text.trim();
  if (!trimmed) {
    return null;
  }
  try {
    return extractRunId(JSON.parse(trimmed));
  } catch {
    return trimmed;
  }
}

function describeBody(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return "(empty response)";
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["error", "code", "message", "detail"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) {
          return value.trim();
        }
      }
    }
  } catch {
    // Fall through to the raw response below.
  }
  return trimmed.length > 500 ? `${trimmed.slice(0, 500)}...` : trimmed;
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
            Authorization: `Bearer ${serviceToken}`,
            "Content-Type": "application/json",
            Accept: "application/json",
          },
          body: JSON.stringify(delivery),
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
          : `Draflow delivery request failed: ${
              error instanceof Error ? error.message : String(error)
            }`,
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
        isRetryableStatus(response.status) || bodyMentionsQueueFull(text);
      throw new DraflowDispatchError(
        `Draflow delivery rejected (${response.status}): ${describeBody(text)}`,
        {
          retryable,
          status: response.status,
          code: retryable ? "DRAFLOW_RETRYABLE" : "DRAFLOW_TERMINAL",
        },
      );
    }

    const run = parseRunId(text);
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
