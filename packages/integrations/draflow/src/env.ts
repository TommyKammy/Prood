import type { WorkspaceId } from "@prood/domain";

export interface DraflowOperatorEnvConfig {
  readonly operatorBaseUrl: string;
  readonly operatorConsoleUrl: string;
  readonly serviceToken: string;
  readonly timeoutMs: number;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const BEARER_TOKEN_PATTERN = /^[\x21-\x7e]{24,512}$/;

/**
 * Validates a Draflow operator base URL: must be `http:` or `https:` and MUST
 * NOT contain embedded credentials (`username` / `password`).
 */
export function normalizeDraflowOperatorUrl(raw: string): URL {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Draflow operator URL must not be empty");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid Draflow operator URL: ${raw}`);
  }
  if (
    (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
    parsed.username ||
    parsed.password
  ) {
    throw new Error("Invalid Draflow operator URL");
  }
  return parsed;
}

/**
 * Builds a safe deep-link URL to Draflow's operator console (`/operator/`) for
 * project/workspace administrators without embedding tokens or credentials.
 */
export function buildDraflowOperatorConsoleUrl(
  baseUrl: string,
  options?: {
    workspaceId?: WorkspaceId;
    runId?: string;
    workflowId?: string;
  },
): string {
  const base = normalizeDraflowOperatorUrl(baseUrl);
  const consoleUrl = new URL("/operator/", base.origin);
  if (options?.workspaceId) {
    consoleUrl.searchParams.set("organization", options.workspaceId);
  }
  if (options?.workflowId) {
    consoleUrl.searchParams.set("workflow", options.workflowId);
  }
  if (options?.runId) {
    consoleUrl.searchParams.set("run", options.runId);
  }
  return consoleUrl.href;
}

function parseOptionalTimeout(raw: string | undefined): number {
  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_TIMEOUT_MS;
  }
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`PROOD_DRAFLOW_TIMEOUT_MS must be a positive integer`);
  }
  return parsed;
}

/**
 * Parses Draflow Operator API configuration from environment variables.
 *
 * Returns `undefined` when `PROOD_DRAFLOW_OPERATOR_URL` is unset (or when
 * `PROOD_DRAFLOW_OPERATOR_URL` is set solely for UI console links without a
 * service token — callers may use `resolveDraflowOperatorConsoleUrlFromEnv`
 * separately for the link-only case).
 */
export function resolveDraflowOperatorEnvConfig(
  env: Readonly<Record<string, string | undefined>>,
): DraflowOperatorEnvConfig | undefined {
  const operatorRaw = env.PROOD_DRAFLOW_OPERATOR_URL?.trim();
  if (!operatorRaw) {
    return undefined;
  }
  const normalized = normalizeDraflowOperatorUrl(operatorRaw);
  const serviceToken = (
    env.PROOD_DRAFLOW_OPERATOR_TOKEN?.trim() ||
    env.PROOD_DRAFLOW_SERVICE_TOKEN?.trim() ||
    ""
  );
  if (!serviceToken) {
    return undefined;
  }
  if (!BEARER_TOKEN_PATTERN.test(serviceToken)) {
    throw new Error(
      "PROOD_DRAFLOW_SERVICE_TOKEN / PROOD_DRAFLOW_OPERATOR_TOKEN must be 24..512 printable ASCII characters",
    );
  }
  const timeoutMs = parseOptionalTimeout(env.PROOD_DRAFLOW_TIMEOUT_MS);
  return {
    operatorBaseUrl: normalized.origin,
    operatorConsoleUrl: new URL("/operator/", normalized.origin).href,
    serviceToken,
    timeoutMs,
  };
}

/**
 * Resolves and validates the operator console URL (even when no operator API
 * service token is configured).
 */
export function resolveDraflowOperatorConsoleUrlFromEnv(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const operatorRaw = env.PROOD_DRAFLOW_OPERATOR_URL?.trim();
  if (!operatorRaw) {
    return undefined;
  }
  const normalized = normalizeDraflowOperatorUrl(operatorRaw);
  return new URL("/operator/", normalized.origin).href;
}
