import { getZonedDateTimeParts, zonedWallTimeToUtc } from "./cron.js";
import { redactEmailText } from "./notifications.js";
import { DEFAULT_WORKSPACE_TIMEZONE, isValidIanaTimezone } from "./timezone.js";

/**
 * Pure, zero-dependency AI gateway domain rules, configuration validation,
 * budget window calculation, and prompt sanitization helpers (Stage 4 PR 26).
 */

export const AI_PURPOSES = [
  "task_summary",
  "note_draft",
  "search_assist",
  "automation_rule_draft",
] as const;

export type AiPurpose = (typeof AI_PURPOSES)[number];

export const AI_PROVIDER_KINDS = ["litellm", "openai_compatible"] as const;
export type AiProviderKind = (typeof AI_PROVIDER_KINDS)[number];

export const AI_EXECUTION_OUTCOMES = [
  "in_progress",
  "succeeded",
  "denied",
  "failed",
  "budget_exceeded",
  "timeout",
] as const;
export type AiExecutionOutcome = (typeof AI_EXECUTION_OUTCOMES)[number];

export const AI_PROPOSAL_STATUSES = [
  "pending",
  "saved_as_note",
  "dismissed",
] as const;
export type AiProposalStatus = (typeof AI_PROPOSAL_STATUSES)[number];

export type AiModelsConfig = Readonly<Partial<Record<AiPurpose, string>>>;

export const DEFAULT_AI_TIMEOUT_MS = 20_000;
export const MIN_AI_TIMEOUT_MS = 1_000;
export const MAX_AI_TIMEOUT_MS = 120_000;
export const MAX_AI_PROMPT_CHARS = 24_000;
export const MAX_AI_USER_INSTRUCTION_CHARS = 2_000;
export const MAX_AI_RESPONSE_CHARS = 32_000;
export const MAX_AI_MODEL_NAME_LENGTH = 128;

const VALID_PURPOSES = new Set<string>(AI_PURPOSES);
const VALID_PROVIDERS = new Set<string>(AI_PROVIDER_KINDS);
const MODEL_NAME_RE = /^[A-Za-z0-9._:/@-]{1,128}$/;

export function isValidAiPurpose(value: unknown): value is AiPurpose {
  return typeof value === "string" && VALID_PURPOSES.has(value);
}

export function isValidAiProviderKind(value: unknown): value is AiProviderKind {
  return typeof value === "string" && VALID_PROVIDERS.has(value);
}

export function isValidAiModelName(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.trim().length > 0 &&
    value.trim().length <= MAX_AI_MODEL_NAME_LENGTH &&
    MODEL_NAME_RE.test(value.trim())
  );
}

/** A configured model identifier, never a provider-supplied response or credential. */
export function isAuditableAiModel(value: unknown): value is string {
  return isValidAiModelName(value) && !/(^sk-|[A-Za-z0-9._-]+@[A-Za-z0-9.-]+\.[a-z]{2,})/i.test(value);
}

export function isValidAiTimeoutMs(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= MIN_AI_TIMEOUT_MS &&
    value <= MAX_AI_TIMEOUT_MS
  );
}

export function isValidAiBudgetMicros(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000_000 // up to $1,000,000 USD
  );
}

export function isValidAiTokenLimit(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    value <= 1_000_000_000_000
  );
}

/**
 * Validates and normalizes an OpenAI-compatible gateway base URL.
 * Allows only `http:` / `https:` with no embedded userinfo (`user:pass@`),
 * query string, or fragment, and strips trailing slashes.
 */
export function normalizeAiGatewayBaseUrl(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return null;
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return null;
  }
  if (parsed.search !== "" || parsed.hash !== "") {
    return null;
  }
  if (!parsed.hostname) {
    return null;
  }
  return trimmed.replace(/\/+$/, "");
}

/**
 * Computes the UTC ISO timestamp of the start of the current calendar month
 * (day 1, 00:00:00) in the workspace's IANA timezone, used for monthly budget
 * and token cap enforcement.
 */
export function computeMonthStartUtcIso(
  now: Date,
  timeZone: string | null | undefined,
): string {
  const tz =
    timeZone && isValidIanaTimezone(timeZone)
      ? timeZone
      : DEFAULT_WORKSPACE_TIMEZONE;
  const parts = getZonedDateTimeParts(now, tz);
  return zonedWallTimeToUtc(
    {
      year: parts.year,
      month: parts.month,
      day: 1,
      hour: 0,
      minute: 0,
      second: 0,
    },
    tz,
  ).toISOString();
}

/**
 * Sanitizes and clamps untrusted text before placing it in an LLM prompt or
 * storing an AI-generated summary, redacting obvious credential patterns.
 */
export function sanitizeAiText(value: string, maxChars: number): string {
  const cleaned = value
    .replace(/\r\n?/g, "\n")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, " ")
    .trim();
  const redacted = redactEmailText(cleaned, Math.max(1, maxChars));
  return redacted;
}

/**
 * Masks an API key into its last 4 visible characters (when length >= 8) so
 * administrators can distinguish configured keys without ever exposing secrets.
 */
export function extractApiKeyLast4(apiKey: string): string | null {
  const trimmed = apiKey.trim();
  if (trimmed.length < 8) {
    return null;
  }
  return trimmed.slice(-4);
}

export const CLOUD_MODELS = { openai: "gpt-6-luna", opencode: "deepseek-v4.1-flash" } as const;
export type CloudProvider = keyof typeof CLOUD_MODELS;
export type CloudRoutes = Partial<Record<AiPurpose | "worker", CloudProvider>>;
export interface CloudSettings {
  keys: Partial<Record<CloudProvider, { encrypted: string; last4: string }>>;
  routes: CloudRoutes;
}

// USD micro-units. Use uncached input prices and round the entire request up.
export function cloudCostMicros(provider: CloudProvider, input: number, output: number) {
  const [read, write] = provider === "openai" ? [100, 500] as const : [300, 1200] as const;
  return Math.ceil((input * read + output * write) / 1000);
}
