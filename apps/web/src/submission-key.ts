import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";

// Only unconfirmed operations are retained. Never put the submitted content in storage.
const lifetime = 15 * 60_000;
const prefix = "prood:pending-submission:";
type Pending = { key: string; expires: number };
const pending = new Map<string, Pending>();

let activeUser: string | null = null;

export function setSubmissionUser(userId: string | null) {
  activeUser = userId;
}

// Callers that share the generic HTTP client do not carry a viewer in the body.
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
      if (typeof parsed?.key === "string" && /^[\w-]{1,128}$/.test(parsed.key) &&
          Number.isSafeInteger(parsed.expires) && parsed.expires > now && parsed.expires <= now + lifetime) {
        entry = parsed;
      }
    }
  } catch { /* Ignore malformed or inaccessible storage. */ }
  const key = entry?.key ?? initialKey ?? globalThis.crypto?.randomUUID?.() ??
    `web_${now}_${Math.random().toString(36).slice(2)}`;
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
