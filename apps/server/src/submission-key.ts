import { normalizeIdempotencyKey } from "@prood/domain";

// Old clients may omit a key. Do not infer one from content: identical
// comments or tasks can be intentional, independent submissions.
export function readSubmissionKey(body: { idempotencyKey?: string }, header?: string): boolean {
  const value = body.idempotencyKey;
  if (value === undefined && header === undefined) return true;
  if (value !== undefined && typeof value !== "string") return false;
  const key = normalizeIdempotencyKey(header ?? value!);
  if (!key || (value !== undefined && normalizeIdempotencyKey(value) !== key)) return false;
  body.idempotencyKey = key;
  return true;
}
