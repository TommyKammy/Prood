/** Capture what the user saw, including sort-only moves that preserve the content version. */
export function taskReorderPreconditions(
  source: { version: number; updatedAt: string },
  before?: TaskOrderAnchor | null,
  after?: TaskOrderAnchor | null,
) {
  const snapshot = ({ version, updatedAt, sortOrder }: TaskOrderAnchor) => ({ version, updatedAt, sortOrder });
  return {
    expectedVersion: source.version,
    expectedUpdatedAt: source.updatedAt,
    ...(before ? { expectedBefore: snapshot(before) } : {}),
    ...(after ? { expectedAfter: snapshot(after) } : {}),
  };
}

export interface TaskOrderAnchor {
  version: number;
  updatedAt: string;
  sortOrder: string;
}
