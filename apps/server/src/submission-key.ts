import { normalizeIdempotencyKey } from "@prood/domain";

// Only legacy-compatible routes allow omission. Do not infer a key from content: identical
// comments or tasks can be intentional, independent submissions.
export function readSubmissionKey(body: { idempotencyKey?: string }, header?: string, policy: "optional" | "required" = "optional"): boolean {
  const value = body.idempotencyKey;
  if (value === undefined && header === undefined) return policy === "optional";
  if (value !== undefined && typeof value !== "string") return false;
  const key = normalizeIdempotencyKey(header ?? value!);
  if (!key || (value !== undefined && normalizeIdempotencyKey(value) !== key)) return false;
  body.idempotencyKey = key;
  return true;
}
