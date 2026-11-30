import type { OutboxEventRecord } from "@prood/application";
import {
  createRetracedClient,
  type RetracedClient,
  type RetracedFetch,
} from "./client.js";

export type RetracedEnv = Record<string, string | undefined>;

export interface RetracedEnvConfig {
  baseUrl: string;
  projectId: string;
  apiToken: string;
  timeoutMs?: number;
}

function trimmed(value: string | undefined): string | undefined {
  const result = value?.trim();
  return result ? result : undefined;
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

/**
 * Resolves Retraced settings from the environment.
 *
 * - `PROOD_RETRACED_URL` unset: the integration is intentionally disabled and
 *   the worker must not claim outbox rows.
 * - `PROOD_RETRACED_URL` set: project id and publisher API token are required.
 */
export function resolveRetracedEnvConfig(
  env: RetracedEnv,
): RetracedEnvConfig | undefined {
  const baseUrl = trimmed(env.PROOD_RETRACED_URL);
  if (!baseUrl) {
    return undefined;
  }
  const projectId = trimmed(env.PROOD_RETRACED_PROJECT_ID);
  if (!projectId) {
    throw new Error(
      "PROOD_RETRACED_PROJECT_ID is required when PROOD_RETRACED_URL is set",
    );
  }
  const apiToken = trimmed(env.PROOD_RETRACED_API_TOKEN);
  if (!apiToken) {
    throw new Error(
      "PROOD_RETRACED_API_TOKEN is required when PROOD_RETRACED_URL is set",
    );
  }
  const timeoutMs = parseOptionalPositiveInt(
    env.PROOD_RETRACED_TIMEOUT_MS,
    "PROOD_RETRACED_TIMEOUT_MS",
  );
  return {
    baseUrl,
    projectId,
    apiToken,
    ...(timeoutMs !== undefined ? { timeoutMs } : {}),
  };
}

export function createRetracedClientFromEnv(
  env: RetracedEnv,
  fetchImpl?: RetracedFetch,
): RetracedClient | undefined {
  const config = resolveRetracedEnvConfig(env);
  if (!config) {
    return undefined;
  }
  return createRetracedClient({
    ...config,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}

/**
 * Builds the worker outbox sink from `PROOD_RETRACED_*`. Returns `undefined`
 * when Retraced is not configured so outbox rows remain pending instead of
 * being consumed by an unconfigured integration.
 */
export function createRetracedOutboxDispatcherFromEnv(
  env: RetracedEnv,
  fetchImpl?: RetracedFetch,
): ((event: OutboxEventRecord) => Promise<void>) | undefined {
  const client = createRetracedClientFromEnv(env, fetchImpl);
  return client?.createOutboxDispatcher();
}
