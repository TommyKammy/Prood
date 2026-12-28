/** Advance the persisted revision even under a fixed clock or same-ms writes. */
export function nextTimestamp(now: string, previous?: string | null): string {
  return previous && Date.parse(previous) >= Date.parse(now)
    ? new Date(Date.parse(previous) + 1).toISOString()
    : now;
}

export function membershipVersion(member: { id: string; updatedAt: string }): string {
  return member.id + "@" + member.updatedAt;
}

export function checkOrder(expected: unknown, actual: readonly string[]) {
  if (!Array.isArray(expected) || expected.some(id => typeof id !== "string" || !id)
      || new Set(expected).size !== expected.length) return "invalid";
  return expected.length === actual.length && actual.every((id, i) => expected[i] === id)
    ? "match" : "conflict";
}

export function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function isMembershipVersion(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const [id, timestamp, ...extra] = value.split("@");
  return !!id && isTimestamp(timestamp) && extra.length === 0;
}
