import { normalizeIdempotencyKey } from "./idempotency.js";

export const REPLAY_WINDOW_MS = 30 * 86_400_000;
export const REPLAY_CLOCK_SKEW_MS = 300_000;
const generationPattern = /^[0-9a-f]{32}$/;
const keyPattern = /^p1\.([0-9a-f]{32})\.([1-9][0-9]{12})\.[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Pass the published generation and a fresh crypto.randomUUID() once per operation.
export function createReplayKey(generation: string, issuedAtMs: number, uuid: string): string {
  const key = `p1.${generation}.${issuedAtMs}.${uuid}`;
  if (!keyPattern.test(key)) throw new RangeError("Invalid replay key components");
  return key;
}

export interface ReplayWindow {
  // Dedicated APIs have independent schedules. Zero denotes revocation on restore.
  integrationCutoverMs?: number | null;
  workerCutoverMs?: number | null;
  generation: string;
  generationStartMs: number;
  // null after restore: no legacy request, including a replay, may run.
  legacyCutoverMs: number | null;
  dbNowMs: number;
  collectedThroughMs: number;
}

// Only supply a receipt from the same actor, operation and normalized key.
// Missing historical timestamps must never be interpreted as a missing row.
export interface ReplayReceipt {
  createdAtMs: number | null;
  invalidated: boolean;
}

export type ReplayDecision =
  | { action: "reject"; code: "INVALID_INPUT" | "REPLAY_EXPIRED" | "REPLAY_INVALIDATED" }
  | { action: "create" | "compare"; expiresAtMs: number; retainUntilMs: number };

const expired = { action: "reject", code: "REPLAY_EXPIRED" } as const;
const invalid = { action: "reject", code: "INVALID_INPUT" } as const;

function validTime(ms: number): boolean {
  return Number.isSafeInteger(ms) && ms >= 0 && ms <= Number.MAX_SAFE_INTEGER - REPLAY_WINDOW_MS;
}

// Run inside the operation transaction after lock acquisition. "compare" still
// requires authorization and fingerprint matching before returning any result.
export function evaluateReplayWindow(
  rawKey: string,
  window: ReplayWindow,
  receipt: ReplayReceipt | null,
  // A shorter operation contract must never extend the format's absolute limit.
  lifetimeMs = REPLAY_WINDOW_MS,
): ReplayDecision {
  const { generation, generationStartMs, legacyCutoverMs, dbNowMs, collectedThroughMs } = window;
  if (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 1 || lifetimeMs > REPLAY_WINDOW_MS ||
      !generationPattern.test(generation) ||
      ![generationStartMs, dbNowMs, collectedThroughMs].every(validTime) ||
      (legacyCutoverMs !== null && !validTime(legacyCutoverMs))) {
    throw new RangeError("Invalid replay window configuration");
  }
  const key = normalizeIdempotencyKey(rawKey);
  if (!key) return invalid;
  const now = Math.max(dbNowMs, collectedThroughMs);
  let expiresAtMs: number;
  let retainUntilMs: number;
  if (/^p1\./i.test(key)) {
    const match = keyPattern.exec(key);
    if (!match) return invalid;
    const issued = Number(match[2]);
    if (match[1] !== generation || issued < generationStartMs) return expired;
    if (issued > now + REPLAY_CLOCK_SKEW_MS) return invalid;
    expiresAtMs = issued + lifetimeMs;
    retainUntilMs = expiresAtMs;
  } else {
    if (legacyCutoverMs === null || now >= legacyCutoverMs + REPLAY_WINDOW_MS) return expired;
    if (!receipt && now >= legacyCutoverMs) return expired;
    const created = receipt ? receipt.createdAtMs : now;
    if (created === null || !validTime(created) || created >= legacyCutoverMs || created > now) return expired;
    expiresAtMs = created + lifetimeMs;
    // Before cutover, dropping the last trace would allow an old key to create again.
    retainUntilMs = Math.max(expiresAtMs, legacyCutoverMs);
  }
  if (now >= expiresAtMs) return expired;
  if (receipt?.invalidated) return { action: "reject", code: "REPLAY_INVALIDATED" };
  return { action: receipt ? "compare" : "create", expiresAtMs, retainUntilMs };
}

// Throw across the unit-of-work boundary so a deadline crossed during a write
// cannot commit the mutation without its receipt.
export class ReplayRejected extends Error {
  constructor(readonly code: "INVALID_INPUT" | "REPLAY_EXPIRED" | "REPLAY_INVALIDATED") {
    super(code);
  }
  get status(): 400 | 409 { return this.code === "INVALID_INPUT" ? 400 : 409; }
}
