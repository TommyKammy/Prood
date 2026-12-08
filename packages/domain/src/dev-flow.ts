import { isValidIsoDate } from "./iso-date.js";
import { normalizeSearchText } from "./search.js";

export const TASK_TRIAGE_STATES = [
  "none",
  "pending",
  "accepted",
  "declined",
  "snoozed",
  "merged",
] as const;

export type TaskTriageState = (typeof TASK_TRIAGE_STATES)[number];

const TASK_TRIAGE_STATE_SET = /*#__PURE__*/ new Set<string>(TASK_TRIAGE_STATES);

export function isTaskTriageState(value: unknown): value is TaskTriageState {
  return typeof value === "string" && TASK_TRIAGE_STATE_SET.has(value);
}

export const TRIAGE_DECISIONS = [
  "accept",
  "decline",
  "snooze",
  "merge",
  "reopen",
] as const;

export type TriageDecision = (typeof TRIAGE_DECISIONS)[number];

const TRIAGE_DECISION_SET = /*#__PURE__*/ new Set<string>(TRIAGE_DECISIONS);

export function isTriageDecision(value: unknown): value is TriageDecision {
  return typeof value === "string" && TRIAGE_DECISION_SET.has(value);
}

export const PROJECT_CYCLE_STATUSES = [
  "upcoming",
  "active",
  "completed",
] as const;

export type ProjectCycleStatus = (typeof PROJECT_CYCLE_STATUSES)[number];

const PROJECT_CYCLE_STATUS_SET = /*#__PURE__*/ new Set<string>(
  PROJECT_CYCLE_STATUSES,
);

export function isProjectCycleStatus(
  value: unknown,
): value is ProjectCycleStatus {
  return typeof value === "string" && PROJECT_CYCLE_STATUS_SET.has(value);
}

export const MAX_CYCLE_NAME_LENGTH = 120;
export const MAX_CYCLE_DESCRIPTION_LENGTH = 2000;
export const MAX_CYCLES_PER_PROJECT = 200;
export const TASK_CYCLE_NONE_TOKEN = "none" as const;

export function validateCycleName(
  input: unknown,
): { ok: true; value: string } | { ok: false } {
  if (typeof input !== "string") {
    return { ok: false };
  }
  const trimmed = input.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_CYCLE_NAME_LENGTH) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

export function validateCycleDescription(
  input: unknown,
): { ok: true; value: string } | { ok: false } {
  if (input === undefined) {
    return { ok: true, value: "" };
  }
  if (typeof input !== "string") {
    return { ok: false };
  }
  const trimmed = input.trim();
  if (trimmed.length > MAX_CYCLE_DESCRIPTION_LENGTH) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

export function validateCycleDateRange(
  startsOn: unknown,
  endsOn: unknown,
): { ok: true; startsOn: string; endsOn: string } | { ok: false } {
  if (
    typeof startsOn !== "string" ||
    typeof endsOn !== "string" ||
    !isValidIsoDate(startsOn) ||
    !isValidIsoDate(endsOn) ||
    endsOn < startsOn
  ) {
    return { ok: false };
  }
  return { ok: true, startsOn, endsOn };
}

export interface CycleProgressMetrics {
  readonly totalTasks: number;
  readonly completedTasks: number;
  readonly incompleteTasks: number;
  readonly completionPercent: number;
}

export function computeCycleProgress(
  totalTasksRaw: number,
  completedTasksRaw: number,
): CycleProgressMetrics {
  const totalTasks = Math.max(0, Math.trunc(totalTasksRaw));
  const completedTasks = Math.min(
    totalTasks,
    Math.max(0, Math.trunc(completedTasksRaw)),
  );
  const incompleteTasks = totalTasks - completedTasks;
  const completionPercent =
    totalTasks === 0 ? 0 : Math.round((completedTasks / totalTasks) * 100);
  return {
    totalTasks,
    completedTasks,
    incompleteTasks,
    completionPercent,
  };
}

export const SIMILAR_TASKS_DEFAULT_LIMIT = 5;
export const SIMILAR_TASKS_MAX_LIMIT = 20;
export const SIMILAR_TASKS_DEFAULT_MIN_SCORE = 0.15;
export const SIMILAR_TASKS_CANDIDATE_CAP = 200;

const SIMILARITY_STOP_WORDS = /*#__PURE__*/ new Set<string>([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "with",
]);

const ASCII_WORD_REGEX = /[a-z0-9][a-z0-9_.-]{1,}/g;
const CJK_RUN_REGEX =
  /[\u3040-\u309f\u30a0-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af]{2,}/g;

export function extractSimilarityTokens(text: string): string[] {
  const normalized = normalizeSearchText(text);
  if (!normalized.trim()) {
    return [];
  }
  const seen = new Set<string>();
  const asciiMatches = normalized.match(ASCII_WORD_REGEX);
  if (asciiMatches) {
    for (const raw of asciiMatches) {
      const cleaned = raw.replace(/^[._-]+|[._-]+$/g, "");
      if (cleaned.length >= 2 && !SIMILARITY_STOP_WORDS.has(cleaned)) {
        seen.add(cleaned);
      }
    }
  }
  const cjkRuns = normalized.match(CJK_RUN_REGEX);
  if (cjkRuns) {
    for (const run of cjkRuns) {
      for (let i = 0; i < run.length - 1; i += 1) {
        seen.add(run.slice(i, i + 2));
      }
    }
  }
  return Array.from(seen);
}

function tokenDiceSimilarity(
  a: ReadonlySet<string>,
  b: ReadonlySet<string>,
): { ratio: number; matched: string[] } {
  if (a.size === 0 || b.size === 0) {
    return { ratio: 0, matched: [] };
  }
  const matched: string[] = [];
  for (const token of a) {
    if (b.has(token)) {
      matched.push(token);
    }
  }
  if (matched.length === 0) {
    return { ratio: 0, matched: [] };
  }
  return {
    ratio: (2 * matched.length) / (a.size + b.size),
    matched,
  };
}

export function scoreSimilarTask(
  source: { title: string; description: string },
  candidate: { title: string; description: string },
): { score: number; matchedTerms: string[] } {
  const sourceTitleNorm = normalizeSearchText(source.title).trim();
  const candidateTitleNorm = normalizeSearchText(candidate.title).trim();
  const sourceTitleSet = new Set(extractSimilarityTokens(source.title));
  const candidateTitleSet = new Set(extractSimilarityTokens(candidate.title));
  const sourceBodySet = new Set(
    extractSimilarityTokens(`${source.title} ${source.description}`),
  );
  const candidateBodySet = new Set(
    extractSimilarityTokens(`${candidate.title} ${candidate.description}`),
  );

  const titleSim = tokenDiceSimilarity(sourceTitleSet, candidateTitleSet);
  const bodySim = tokenDiceSimilarity(sourceBodySet, candidateBodySet);
  const hasSubstringBoost =
    sourceTitleNorm.length >= 4 &&
    candidateTitleNorm.length >= 4 &&
    (sourceTitleNorm.includes(candidateTitleNorm) ||
      candidateTitleNorm.includes(sourceTitleNorm));

  const rawScore =
    titleSim.ratio * 0.65 +
    bodySim.ratio * 0.25 +
    (hasSubstringBoost ? 0.1 : 0);
  const clamped = Math.min(1, Math.max(0, Math.round(rawScore * 1000) / 1000));

  const matchedSet = new Set<string>(titleSim.matched);
  for (const term of bodySim.matched) {
    matchedSet.add(term);
  }
  return {
    score: clamped,
    matchedTerms: Array.from(matchedSet).slice(0, 8),
  };
}

export const MAX_GITHUB_WEBHOOK_BODY_BYTES = 262_144;
export const MAX_GITHUB_WEBHOOK_MATCHED_TASKS = 20;
export const MIN_GITHUB_WEBHOOK_SECRET_LENGTH = 16;
export const MAX_GITHUB_WEBHOOK_SECRET_LENGTH = 256;
export const GITHUB_DELIVERY_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export const GITHUB_LINK_KINDS = ["pull_request", "issue"] as const;
export type GithubLinkKind = (typeof GITHUB_LINK_KINDS)[number];

export const GITHUB_LINK_STATES = ["open", "draft", "merged", "closed"] as const;
export type GithubLinkState = (typeof GITHUB_LINK_STATES)[number];

const GITHUB_REPO_PATTERN =
  /^[a-z0-9._-]{1,100}\/[a-z0-9._-]{1,100}$/;
const GLOBAL_ISSUE_KEY_PATTERN =
  /(?<![A-Za-z0-9])([A-Za-z][A-Za-z0-9]{1,9})-([1-9][0-9]{0,8})(?![A-Za-z0-9])/g;

export function normalizeGithubRepository(input: unknown): string | null {
  if (typeof input !== "string") {
    return null;
  }
  const normalized = input.trim().toLowerCase();
  if (!GITHUB_REPO_PATTERN.test(normalized)) {
    return null;
  }
  const [owner, repo] = normalized.split("/");
  if (
    !owner ||
    !repo ||
    owner === "." ||
    owner === ".." ||
    repo === "." ||
    repo === ".."
  ) {
    return null;
  }
  return normalized;
}

export function isSafeHttpsUrl(input: unknown): input is string {
  if (typeof input !== "string") {
    return false;
  }
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 2048) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "https:" && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

export function extractIssueKeyCandidates(
  texts: readonly (string | null | undefined)[],
  options?: { readonly allowedPrefixes?: ReadonlySet<string> },
): Array<{ prefix: string; number: number; raw: string }> {
  const allowedPrefixes = options?.allowedPrefixes;
  const seen = new Set<string>();
  const results: Array<{ prefix: string; number: number; raw: string }> = [];
  for (const text of texts) {
    if (typeof text !== "string" || text.length === 0) {
      continue;
    }
    GLOBAL_ISSUE_KEY_PATTERN.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = GLOBAL_ISSUE_KEY_PATTERN.exec(text)) !== null) {
      const prefix = match[1]!.toUpperCase();
      if (allowedPrefixes && !allowedPrefixes.has(prefix)) {
        continue;
      }
      const num = Number(match[2]);
      if (!Number.isSafeInteger(num) || num <= 0) {
        continue;
      }
      const key = `${prefix}-${num}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      results.push({ prefix, number: num, raw: key });
      if (results.length >= MAX_GITHUB_WEBHOOK_MATCHED_TASKS) {
        return results;
      }
    }
  }
  return results;
}

export function buildGithubSecretHint(secret: string): string {
  const tail = secret.slice(-4);
  return `...${tail}`;
}

function constantTimeBytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a[i]! ^ b[i]!;
  }
  return diff === 0;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

function hexToBytes(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i += 1) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

export async function verifyGithubWebhookSignature(
  secret: string,
  rawBody: Uint8Array,
  signatureHeader: string | undefined,
): Promise<boolean> {
  if (typeof signatureHeader !== "string") {
    return false;
  }
  const trimmed = signatureHeader.trim();
  if (!trimmed.startsWith("sha256=")) {
    return false;
  }
  const providedBytes = hexToBytes(trimmed.slice("sha256=".length));
  if (!providedBytes || providedBytes.length !== 32) {
    return false;
  }
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuffer = await globalThis.crypto.subtle.sign(
    "HMAC",
    key,
    toArrayBuffer(rawBody),
  );
  return constantTimeBytesEqual(new Uint8Array(sigBuffer), providedBytes);
}

export async function computeSha256Hex(rawBody: Uint8Array): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    toArrayBuffer(rawBody),
  );
  return bytesToHex(new Uint8Array(digest));
}
