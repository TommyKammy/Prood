const day = 86_400_000;

export function retentionCutoffs(now: Date) {
  const at = now.toISOString();
  const ago = (days: number) => new Date(now.getTime() - days * day).toISOString();
  const earlier = new Date(now);
  earlier.setUTCFullYear(now.getUTCFullYear() - 5);
  // A leap day in the current year has no counterpart five years ago.
  if (earlier.getUTCMonth() !== now.getUTCMonth()) earlier.setUTCHours(0, 0, 0, -1);
  // On Feb 28, both Feb 28 and Feb 29 origins expire at their own UTC time.
  const extra = new Date(earlier.getTime() + day);
  const leap = extra.getUTCMonth() === 1 && extra.getUTCDate() === 29;
  return {
    at, month: ago(30), overdueMonth: ago(31), overdueUnread: ago(91), unread: ago(90), warn: ago(1), escalate: ago(7),
    fiveYears: earlier.toISOString(),
    leapStart: leap ? extra.toISOString().slice(0, 10) + "T00:00:00.000Z" : null,
    leapEnd: leap ? extra.toISOString() : null,
  };
}

export type RetentionCutoffs = ReturnType<typeof retentionCutoffs>;
export type RetentionPreview = Record<
  "projects" | "tasks" | "notes" | "portfolios" | "trashTasks" | "trashNotes" |
  "inbox" | "recent" | "cursors" | "responses" | "disabledUsers" |
  "unknownDay" | "unknownWeek" | "overdueTransient", number>;

export interface RetentionProgress {
  lastSuccess: string;
  lastPreview: string;
  counts: RetentionPreview;
}

export interface RetentionRepository {
  collectReplayReceipts(): Promise<void>;
  progress(): Promise<RetentionProgress | null>;
  checkpoint(c: RetentionCutoffs): Promise<void>;
  // Only called by isolated acceptance tests until F3 verifies cross-store deletion.
  collectTransient(c: RetentionCutoffs, introducedAt: string): Promise<void>;
  preview(cutoffs: RetentionCutoffs): Promise<RetentionPreview>;
}
