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

export const CLOUD_PROVIDERS = ["openai", "opencode_go", "opencode"] as const;
export type CloudProvider = (typeof CLOUD_PROVIDERS)[number];
export const CLOUD_MODELS = {
  openai: "gpt-6-luna",
  opencode: "deepseek-v4.1-flash",
  opencode_go: "deepseek-v4.1-flash",
} as const;
export function isCloudProvider(value: unknown): value is CloudProvider {
  return CLOUD_PROVIDERS.some((p) => p === value);
}
export function cloudRoot(provider: CloudProvider) {
  if (provider === "openai") return "https://api.openai.com";
  return provider === "opencode_go" ? "https://opencode.ai/inference/go" : "https://opencode.ai/inference";
}
export function cloudEndpoint(provider: CloudProvider) {
  return cloudRoot(provider) + (provider === "openai" ? "/v1/responses" : "/openai/v1/chat/completions");
}
export type CloudRoutes = Partial<Record<AiPurpose | "worker", CloudProvider>>;
export interface CloudCatalog {
  checkedAt: string;
  count: number;
  latencyMs: number;
  models?: string[];
  selected?: string | null;
}
export interface CloudSettings {
  keys: Partial<Record<CloudProvider, { encrypted: string; last4: string; catalog?: CloudCatalog }>>;
  routes: CloudRoutes;
}

// USD per million text tokens, standard short context, uncached. Go uses the
// equivalent pay-as-you-go estimate for budgeting, even for included usage.
const openAiRates = new Map<string, [number, number]>([
  ["gpt-5.4", [2.5, 15]],
  ["gpt-5.4-mini", [0.75, 4.5]],
  ["gpt-5.5", [5, 30]],
  ["gpt-5-mini", [0.25, 2]],
  ["gpt-6-luna", [0.1, 0.5]],
  ["gpt-6.1-terra", [1, 5]],
  ["gpt-6.2-sol", [2, 10]],
  ["gpt-6.3-astra", [8, 40]],
]);
const consoleRates = new Map<string, [number, number]>([
  ["deepseek-v4.1-flash", [0.3, 1.2]],
  ["deepseek-v4.1-flash-fast", [0.6, 2.4]],
  ["deepseek-v4.1-flash-ultra-fast", [1.2, 4.8]],
  ["deepseek-v4-pro", [1.74, 3.48]],
  ["minimax-m3.1-flash", [0.15, 0.6]],
  ["minimax-m3", [0.3, 1.2]],
  ["minimax-m2.7", [0.3, 1.2]],
  ["minimax-m2.5", [0.3, 1.2]],
  ["glm-5.3-flash", [0.15, 0.5]],
  ["glm-5.3", [1.4, 4.4]],
  ["glm-5.3-fast", [2.8, 8.8]],
  ["kimi-k2.5", [0.6, 3]],
  ["kimi-k2.6", [0.95, 4]],
  ["kimi-k3", [3, 15]],
  ["kimi-k3.1-pro", [2, 10]],
  ["kimi-k3.1-pro-fast", [4, 20]],
  ["qwen3.8-max", [2, 6]],
  ["qwen3.8-flash", [0.15, 0.47]],
  ["qwen3.6-plus", [0.5, 3]],
]);
export function cloudRates(provider: CloudProvider, model: string) {
  return (provider === "openai" ? openAiRates : consoleRates).get(model);
}
export function selectedCloudModel(provider: CloudProvider, catalog?: CloudCatalog) {
  // Pre-catalog connections keep their original model until refreshed.
  if (!catalog?.models) return CLOUD_MODELS[provider];
  const id = catalog.selected;
  return id && catalog.models.includes(id) && cloudRates(provider, id) ? id : null;
}
export function cloudCostMicros(provider: CloudProvider, input: number, output: number, model: string) {
  const rates = cloudRates(provider, model);
  if (!rates) throw new Error("Unpriced cloud model");
  return Math.ceil((input * Math.round(rates[0] * 1000) + output * Math.round(rates[1] * 1000)) / 1000);
}
