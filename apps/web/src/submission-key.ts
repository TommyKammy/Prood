import { createReplayKey } from "@prood/domain";
import type { MeResponse } from "@prood/contracts";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Only unconfirmed operations are retained. Never put the submitted content in storage.
const lifetime = 15 * 60_000;
const prefix = "prood:pending-submission:";
type Pending = { key: string; expires: number };
const pending = new Map<string, Pending>();

let activeUser: string | null = null;

let policy: MeResponse["replayPolicy"];
let offsetMs = 0;
let revision = 0;
let refreshing: Promise<void> | undefined;

export async function refreshReplayPolicy(code: unknown) {
  if (code !== "REPLAY_EXPIRED" && code !== "REPLAY_INVALIDATED") return;
  if (refreshing) return refreshing;
  const expected = revision;
  const request = (async () => {
    try {
      const response = await fetch("/api/v1/replay-policy", {
        cache: "no-store", credentials: "same-origin", signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return;
      const next = await response.json() as NonNullable<MeResponse["replayPolicy"]>;
      if (expected !== revision || next.format !== "p1" || !/^[a-f0-9]{32}$/.test(next.generation) ||
          !Number.isSafeInteger(next.serverTimeMs) || String(next.serverTimeMs).length !== 13) return;
      policy = next;
      offsetMs = next.serverTimeMs - Date.now();
    } catch {
      // Preserve the original refusal. Never replay the mutation on refresh.
    }
  })();
  refreshing = request;
  try { await request; } finally { if (refreshing === request) refreshing = undefined; }
}

export function setSubmissionUser(userId: string | null, config?: MeResponse["replayPolicy"]) {
  revision++;
  refreshing = undefined;
  activeUser = userId;
  policy = userId && config?.format === "p1" ? config : undefined;
  offsetMs = policy ? policy.serverTimeMs - Date.now() : 0;
}

// Callers that share the generic HTTP client do not carry a viewer in the body.
export function newOperationKey(): string {
  const uuid = globalThis.crypto?.randomUUID?.();
  // HTTP intranet deployments may only expose getRandomValues.
  if (policy && !uuid) {
    const bytes = globalThis.crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6]! & 0x0f) | 0x40;
    bytes[8] = (bytes[8]! & 0x3f) | 0x80;
    const hex = bytesToHex(bytes);
    return createReplayKey(policy.generation, Date.now() + offsetMs,
      [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join("-"));
  }
  if (policy && uuid) return createReplayKey(policy.generation, Date.now() + offsetMs, uuid);
  return uuid ?? `web_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

export function httpSubmissionKey(url: string, body: unknown, initialKey?: string) {
  return submissionKey("http", [activeUser, url, body], initialKey);
}

export function submissionKey(scope: string, input: unknown, initialKey?: string) {
  // Derive the slot synchronously so authority cannot change between the
  // user's action and dispatch. The request key itself is random.
  const slot = prefix + bytesToHex(sha256(new TextEncoder().encode(JSON.stringify([scope, input]))));
  let storage: Storage | undefined;
  try {
    storage = globalThis.sessionStorage;
    if (storage) {
      for (let index = storage.length - 1; index >= 0; index--) {
        const id = storage.key(index);
        if (!id?.startsWith(prefix)) continue;
        try {
          if (!(JSON.parse(storage.getItem(id) ?? "null")?.expires > Date.now())) storage.removeItem(id);
        } catch { storage.removeItem(id); }
      }
    }
  } catch { /* In-memory retries when browser storage is unavailable. */ }
  const now = Date.now();
  for (const [id, value] of pending) if (value.expires <= now) pending.delete(id);
  let entry = pending.get(slot);
  try {
    const saved = storage?.getItem(slot);
    if (!entry && saved) {
      const parsed = JSON.parse(saved) as Pending;
      if (typeof parsed?.key === "string" && /^[\w.-]{1,128}$/.test(parsed.key) &&
          Number.isSafeInteger(parsed.expires) && parsed.expires > now && parsed.expires <= now + lifetime) {
        entry = parsed;
      }
    }
  } catch { /* Ignore malformed or inaccessible storage. */ }
  const key = entry?.key ?? initialKey ?? newOperationKey();
  entry ??= { key, expires: now + lifetime };
  pending.set(slot, entry);
  try { storage?.setItem(slot, JSON.stringify(entry)); } catch { /* quota */ }
  return {
    key,
    settle(result: { ok: boolean; status?: number }) {
      const { status } = result;
      // A 2xx response with an unreadable body may already have committed the operation.
      if (!result.ok && (!status || (status >= 200 && status < 300) || status === 408 || status >= 500)) return;
      if (pending.get(slot)?.key === key) pending.delete(slot);
      try {
        const saved = storage?.getItem(slot);
        if (saved && JSON.parse(saved).key === key) storage?.removeItem(slot);
      } catch { /* storage disabled */ }
    },
  };
}

export function needsSubmissionKey(url: string): boolean {
  const path = url.split("?")[0]!;
  return /^\/api\/v1\/(?:projects\/[^/]+\/(?:tasks(?:\/bulk)?|sections|views|task-templates\/[^/]+\/apply|messages\/[^/]+\/convert-to-task)|tasks\/[^/]+\/(?:comments|approvals|due-change-requests))$/.test(path);
}
