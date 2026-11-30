/**
 * Error raised when a Retraced publisher/viewer request cannot be completed.
 *
 * `retryable` follows the worker retry contract:
 * - `true`: network failures, timeouts, 408, 429 and 5xx responses.
 * - `false`: deterministic client errors (400, 401, 403, 404, ...), which the
 *   unified worker records as terminal so one poison event cannot block the
 *   rest of the outbox queue.
 */
export interface RetracedDispatchErrorOptions {
  retryable: boolean;
  statusCode?: number;
  bodySummary?: string;
  cause?: unknown;
}

export class RetracedDispatchError extends Error {
  readonly retryable: boolean;
  readonly statusCode: number | undefined;
  readonly bodySummary: string;

  constructor(message: string, options: RetracedDispatchErrorOptions) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "RetracedDispatchError";
    this.retryable = options.retryable;
    this.statusCode = options.statusCode;
    this.bodySummary = options.bodySummary ?? "";
  }
}

export function isRetryableRetracedDispatchError(error: unknown): boolean {
  return error instanceof RetracedDispatchError && error.retryable;
}
