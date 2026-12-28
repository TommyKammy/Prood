import { isValidEntityId, type TaskPublicId } from "./id.js";

export * from "./access.js";
export * from "./ai.js";
export * from "./attachment.js";
export * from "./automation-visual.js";
export * from "./bulk-tasks.js";
export * from "./business-date.js";
export * from "./collaboration.js";
export * from "./cron.js";
export * from "./csv.js";
export * from "./custom-field-automation.js";
export * from "./custom-fields-analytics.js";
export * from "./custom-fields.js";
export * from "./dev-flow.js";
export * from "./note.js";
export * from "./request-description.js";
export * from "./portfolio-insights.js";
export * from "./investments.js";
export * from "./portfolios.js";
export * from "./dev-projects.js";
export * from "./events.js";
export * from "./fractional-index.js";
export * from "./id.js";
export * from "./idempotency.js";
export * from "./identity.js";
export * from "./locale.js";
export * from "./notifications.js";
export * from "./profile.js";
export * from "./project-lifecycle.js";
export * from "./project-overview.js";
export * from "./project-reuse.js";
export * from "./project-sections.js";
export * from "./recurrence.js";
export * from "./schedule.js";
export * from "./search.js";
export * from "./task-filter.js";
export * from "./task-kind.js";
export * from "./task-start.js";
export * from "./telemetry.js";
export * from "./templates.js";
export * from "./timezone.js";
export * from "./ui-preferences.js";
export * from "./work-log.js";
export * from "./workflow-approval.js";

export type ProjectKind = "general" | "development";

const ISSUE_KEY_REGEX = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]*$/;

/**
 * Validates that a string matches the canonical task public ID format:
 * `tsk_` followed by 26 lowercase Crockford Base32 characters.
 */
export function isValidTaskPublicIdFormat(value: string): value is TaskPublicId {
  return isValidEntityId("tsk", value);
}

/**
 * Validates that a string matches a development project issue key
 * such as `PRD-42`. Mutually exclusive with `tsk_...` public IDs.
 */
export function isValidIssueKeyFormat(value: string): boolean {
  return ISSUE_KEY_REGEX.test(value);
}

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
