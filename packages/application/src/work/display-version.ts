/** Advance the persisted revision even under a fixed clock or same-ms writes. */
export function nextTimestamp(now: string, previous?: string | null): string {
  return previous && Date.parse(previous) >= Date.parse(now)
    ? new Date(Date.parse(previous) + 1).toISOString()
    : now;
}

export function membershipVersion(member: { id: string; updatedAt: string }): string {
  return member.id + "@" + member.updatedAt;
}
