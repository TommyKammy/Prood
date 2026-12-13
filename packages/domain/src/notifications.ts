import {
  getZonedDateTimeParts,
  zonedWallTimeToUtc,
} from "./cron.js";
import { dayNumberToIsoDate, isoDateToDayNumber, parseIsoDateParts } from "./schedule.js";
import { DEFAULT_WORKSPACE_TIMEZONE, isValidIanaTimezone } from "./timezone.js";

/**
 * Pure, zero-dependency email notification domain rules, deduplication keys,
 * digest schedule calculation, and minimal-secret-exposure email rendering
 * (Stage 4 PR 25).
 */

export const EMAIL_NOTIFICATION_KINDS = [
  "task_assigned",
  "mention",
  "comment",
  "due_reminder",
  "approval_requested",
  "approval_decided",
] as const;

export type EmailNotificationKind = (typeof EMAIL_NOTIFICATION_KINDS)[number];

export type EmailDeliveryMode = "immediate" | "digest" | "off";

/**
 * Controls how much task/project metadata may appear in outbound email bodies:
 * - `minimal` (default): never embeds task titles, descriptions, comment bodies,
 *   or private project names — only action category, opaque reference/link, and workspace.
 * - `standard`: may include a sanitized, secret-redacted task title (never raw
 *   task descriptions, comment text, or secret/credential values).
 */
export type EmailContentPolicy = "minimal" | "standard";

export type EmailDeliveryStatus =
  | "pending"
  | "leased"
  | "digest_pending"
  | "sent"
  | "suppressed"
  | "failed"
  | "bounced";

export type EmailSuppressionReason =
  | "unauthorized"
  | "project_hidden"
  | "user_disabled"
  | "member_removed"
  | "preference_off"
  | "bounced"
  | "stopped"
  | "task_deleted"
  | "missing_recipient";

export type EmailNotificationKindsConfig = Readonly<
  Record<EmailNotificationKind, boolean>
>;

export const DEFAULT_EMAIL_NOTIFICATION_KINDS: EmailNotificationKindsConfig = {
  task_assigned: true,
  mention: true,
  comment: true,
  due_reminder: true,
  approval_requested: true,
  approval_decided: true,
};

export const DEFAULT_EMAIL_DELIVERY_MODE: EmailDeliveryMode = "immediate";
export const DEFAULT_EMAIL_DIGEST_HOUR = 9;
export const DEFAULT_EMAIL_CONTENT_POLICY: EmailContentPolicy = "minimal";
export const DEFAULT_MAX_SOFT_BOUNCES = 3;

const VALID_KINDS = new Set<string>(EMAIL_NOTIFICATION_KINDS);
const VALID_DELIVERY_MODES = new Set<string>(["immediate", "digest", "off"]);
const VALID_CONTENT_POLICIES = new Set<string>(["minimal", "standard"]);

export function isValidEmailNotificationKind(
  value: unknown,
): value is EmailNotificationKind {
  return typeof value === "string" && VALID_KINDS.has(value);
}

export function isValidEmailDeliveryMode(
  value: unknown,
): value is EmailDeliveryMode {
  return typeof value === "string" && VALID_DELIVERY_MODES.has(value);
}

export function isValidEmailContentPolicy(
  value: unknown,
): value is EmailContentPolicy {
  return typeof value === "string" && VALID_CONTENT_POLICIES.has(value);
}

export function isValidDigestHour(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= 0 &&
    value <= 23
  );
}

export function normalizeEmailNotificationKinds(
  raw: unknown,
): EmailNotificationKindsConfig {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ...DEFAULT_EMAIL_NOTIFICATION_KINDS };
  }
  const obj = raw as Record<string, unknown>;
  return {
    task_assigned:
      typeof obj.task_assigned === "boolean"
        ? obj.task_assigned
        : DEFAULT_EMAIL_NOTIFICATION_KINDS.task_assigned,
    mention:
      typeof obj.mention === "boolean"
        ? obj.mention
        : DEFAULT_EMAIL_NOTIFICATION_KINDS.mention,
    comment:
      typeof obj.comment === "boolean"
        ? obj.comment
        : DEFAULT_EMAIL_NOTIFICATION_KINDS.comment,
    due_reminder:
      typeof obj.due_reminder === "boolean"
        ? obj.due_reminder
        : DEFAULT_EMAIL_NOTIFICATION_KINDS.due_reminder,
    approval_requested:
      typeof obj.approval_requested === "boolean"
        ? obj.approval_requested
        : DEFAULT_EMAIL_NOTIFICATION_KINDS.approval_requested,
    approval_decided:
      typeof obj.approval_decided === "boolean"
        ? obj.approval_decided
        : DEFAULT_EMAIL_NOTIFICATION_KINDS.approval_decided,
  };
}

/**
 * Computes the next UTC instant at which a user's daily digest (`digestHour:00`
 * in the workspace's IANA timezone) should be dispatched.
 */
export function computeNextDigestAt(
  now: Date,
  digestHour: number,
  timeZone: string = DEFAULT_WORKSPACE_TIMEZONE,
): Date {
  const tz = isValidIanaTimezone(timeZone)
    ? timeZone
    : DEFAULT_WORKSPACE_TIMEZONE;
  const hour = isValidDigestHour(digestHour)
    ? digestHour
    : DEFAULT_EMAIL_DIGEST_HOUR;
  const parts = getZonedDateTimeParts(now, tz);
  const todayCandidate = zonedWallTimeToUtc(
    {
      year: parts.year,
      month: parts.month,
      day: parts.day,
      hour,
      minute: 0,
      second: 0,
    },
    tz,
  );
  if (todayCandidate.getTime() > now.getTime()) {
    return todayCandidate;
  }
  const tomorrowIso = dayNumberToIsoDate(isoDateToDayNumber(parts.isoDate) + 1);
  const tomorrow = parseIsoDateParts(tomorrowIso)!;
  return zonedWallTimeToUtc(
    {
      year: tomorrow.year,
      month: tomorrow.month,
      day: tomorrow.day,
      hour,
      minute: 0,
      second: 0,
    },
    tz,
  );
}

/**
 * Builds a deterministic per-workspace deduplication key so event replay or
 * concurrent workers can never send duplicate notification emails.
 */
export function buildEmailDedupeKey(input: {
  kind: EmailNotificationKind;
  recipientUserId: string;
  sourceEventId?: string | null;
  taskId?: string | null;
  taskVersion?: number | null;
  commentId?: string | null;
  approvalId?: string | null;
  slotKey?: string | null;
}): string {
  switch (input.kind) {
    case "task_assigned":
      if (input.taskId && input.taskVersion !== undefined && input.taskVersion !== null) {
        return `assign:${input.taskId}:v${input.taskVersion}:${input.recipientUserId}`;
      }
      return `assign:${input.sourceEventId ?? input.taskId ?? "unknown"}:${input.recipientUserId}`;
    case "mention":
      return `mention:${input.commentId ?? input.sourceEventId ?? "unknown"}:${input.recipientUserId}`;
    case "comment":
      return `comment:${input.commentId ?? input.sourceEventId ?? "unknown"}:${input.recipientUserId}`;
    case "due_reminder":
      return `due:${input.slotKey ?? input.sourceEventId ?? "unknown"}:${input.recipientUserId}`;
    case "approval_requested":
      return `approval_req:${input.approvalId ?? input.sourceEventId ?? "unknown"}:${input.recipientUserId}`;
    case "approval_decided":
      return `approval_dec:${input.approvalId ?? input.sourceEventId ?? "unknown"}:${input.recipientUserId}`;
  }
}

const HEADER_CONTROL_CHARS = /[\r\n\u0000-\u001f\u007f]+/g;
const AUTH_SCHEME_PATTERN =
  /\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]+/gi;
const SECRET_KV_PATTERN =
  /(authorization|password|passwd|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|token)\s*[:=]\s*[^\s,;]+/gi;
const LONG_SECRET_TOKEN_PATTERN =
  /\b(?:(?:sk|pk|ghp|gho|xox[baprs])_[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[0-9A-Z]{16})\b/g;

export function sanitizeEmailHeader(value: string, maxLength = 160): string {
  return value
    .replace(HEADER_CONTROL_CHARS, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

export function redactEmailText(value: string, maxLength = 240): string {
  return value
    .replace(AUTH_SCHEME_PATTERN, "$1 [REDACTED]")
    .replace(SECRET_KV_PATTERN, "$1=[REDACTED]")
    .replace(LONG_SECRET_TOKEN_PATTERN, "[REDACTED]")
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, "")
    .trim()
    .slice(0, maxLength);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const KIND_LABELS: Readonly<Record<EmailNotificationKind, string>> = {
  task_assigned: "Task assigned to you",
  mention: "You were mentioned in a comment",
  comment: "New comment on a task",
  due_reminder: "Task due date reminder",
  approval_requested: "Approval requested",
  approval_decided: "Approval decision recorded",
};

export interface RenderNotificationEmailInput {
  readonly kind: EmailNotificationKind;
  readonly contentPolicy: EmailContentPolicy;
  readonly workspaceName: string;
  readonly workspaceId: string;
  readonly taskId?: string | null;
  readonly taskTitle?: string | null;
  readonly issueKey?: string | null;
  readonly dueOn?: string | null;
  readonly triggerKind?: string | null;
  readonly approvalDecision?: string | null;
  readonly appBaseUrl?: string | null;
  readonly dedupeKey: string;
}

export interface RenderedEmailMessage {
  readonly subject: string;
  readonly text: string;
  readonly html: string;
  readonly headers: Readonly<Record<string, string>>;
}

function buildSafeTaskLink(
  appBaseUrl: string | null | undefined,
  workspaceId: string,
  taskId: string | null | undefined,
  kind?: EmailNotificationKind,
): string | null {
  if (!appBaseUrl) {
    return null;
  }
  const base = appBaseUrl.replace(/\/+$/, "");
  if (!/^https?:\/\//i.test(base)) {
    return null;
  }
  if (taskId) {
    return `${base}/?workspace=${encodeURIComponent(workspaceId)}&task=${encodeURIComponent(taskId)}`;
  }
  const filter = kind === "approval_requested" ? "&inboxFilter=approvals" : "";
  return `${base}/?workspace=${encodeURIComponent(workspaceId)}&view=inbox${filter}`;
}

/**
 * Renders a single outbound notification email obeying the user's
 * `contentPolicy` (`minimal` omits task titles/descriptions/comment bodies).
 */
export function renderNotificationEmail(
  input: RenderNotificationEmailInput,
): RenderedEmailMessage {
  const label = KIND_LABELS[input.kind];
  const safeWorkspace = sanitizeEmailHeader(input.workspaceName || "Prood", 80);
  const safeRef = input.issueKey
    ? sanitizeEmailHeader(input.issueKey, 32)
    : input.taskId
      ? sanitizeEmailHeader(input.taskId, 40)
      : null;

  const subjectBase = safeRef
    ? `[Prood] ${label} (${safeRef})`
    : `[Prood] ${label}`;
  const subject = sanitizeEmailHeader(subjectBase, 160);

  const lines: string[] = [
    `${label}`,
    `Workspace: ${safeWorkspace}`,
  ];
  if (safeRef) {
    lines.push(`Reference: ${safeRef}`);
  }
  if (input.kind === "due_reminder") {
    if (input.triggerKind) {
      lines.push(`Reminder: ${sanitizeEmailHeader(input.triggerKind, 32)}`);
    }
    if (input.dueOn) {
      lines.push(`Due date: ${sanitizeEmailHeader(input.dueOn, 16)}`);
    }
  }
  if (input.kind === "approval_decided" && input.approvalDecision) {
    lines.push(`Decision: ${sanitizeEmailHeader(input.approvalDecision, 32)}`);
  }
  if (input.contentPolicy === "standard" && input.taskTitle) {
    const safeTitle = redactEmailText(input.taskTitle, 140);
    if (safeTitle) {
      lines.push(`Title: ${safeTitle}`);
    }
  }
  const link = buildSafeTaskLink(input.appBaseUrl, input.workspaceId, input.taskId, input.kind);
  if (link) {
    lines.push(`Open in Prood: ${link}`);
  }
  lines.push("Sign in to Prood to view full details.");

  const text = lines.join("\n");
  const htmlItems = lines
    .map((line) => `<p>${escapeHtml(line)}</p>`)
    .join("");
  const html = `<!doctype html><html><body>${htmlItems}</body></html>`;

  return {
    subject,
    text,
    html,
    headers: {
      "Auto-Submitted": "auto-generated",
      "X-Prood-Notification-Kind": input.kind,
      "X-Prood-Content-Policy": input.contentPolicy,
      "X-Prood-Dedupe-Key": sanitizeEmailHeader(input.dedupeKey, 160),
    },
  };
}

export interface DigestEmailItem {
  readonly kind: EmailNotificationKind;
  readonly taskId?: string | null;
  readonly issueKey?: string | null;
  readonly taskTitle?: string | null;
  readonly dueOn?: string | null;
}

export function renderDigestEmail(input: {
  readonly workspaceName: string;
  readonly workspaceId: string;
  readonly dateIso: string;
  readonly contentPolicy: EmailContentPolicy;
  readonly items: readonly DigestEmailItem[];
  readonly appBaseUrl?: string | null;
  readonly dedupeKey: string;
}): RenderedEmailMessage {
  const safeWorkspace = sanitizeEmailHeader(input.workspaceName || "Prood", 80);
  const count = input.items.length;
  const subject = sanitizeEmailHeader(
    `[Prood] Daily digest (${count} notification${count === 1 ? "" : "s"}) — ${input.dateIso}`,
    160,
  );

  const lines: string[] = [
    `Prood daily digest for ${safeWorkspace} (${input.dateIso})`,
    `Items: ${count}`,
    "",
  ];
  for (const item of input.items) {
    const label = KIND_LABELS[item.kind];
    const ref = item.issueKey
      ? sanitizeEmailHeader(item.issueKey, 32)
      : item.taskId
        ? sanitizeEmailHeader(item.taskId, 40)
        : "workspace";
    const titlePart =
      input.contentPolicy === "standard" && item.taskTitle
        ? ` — ${redactEmailText(item.taskTitle, 100)}`
        : "";
    const duePart = item.dueOn ? ` (due ${sanitizeEmailHeader(item.dueOn, 16)})` : "";
    lines.push(`- [${label}] ${ref}${titlePart}${duePart}`);
  }
  const link = buildSafeTaskLink(input.appBaseUrl, input.workspaceId, null);
  if (link) {
    lines.push("", `Open inbox: ${link}`);
  }
  lines.push("", "Sign in to Prood to view full details.");

  const text = lines.join("\n");
  const htmlListItems = input.items
    .map((item) => {
      const label = KIND_LABELS[item.kind];
      const ref = item.issueKey
        ? sanitizeEmailHeader(item.issueKey, 32)
        : item.taskId
          ? sanitizeEmailHeader(item.taskId, 40)
          : "workspace";
      const titlePart =
        input.contentPolicy === "standard" && item.taskTitle
          ? ` — ${redactEmailText(item.taskTitle, 100)}`
          : "";
      const duePart = item.dueOn
        ? ` (due ${sanitizeEmailHeader(item.dueOn, 16)})`
        : "";
      return `<li>${escapeHtml(`[${label}] ${ref}${titlePart}${duePart}`)}</li>`;
    })
    .join("");
  const htmlLink = link
    ? `<p><a href="${escapeHtml(link)}">Open inbox</a></p>`
    : "";
  const html = `<!doctype html><html><body><p>${escapeHtml(lines[0]!)}</p><ul>${htmlListItems}</ul>${htmlLink}<p>Sign in to Prood to view full details.</p></body></html>`;

  return {
    subject,
    text,
    html,
    headers: {
      "Auto-Submitted": "auto-generated",
      "X-Prood-Notification-Kind": "digest",
      "X-Prood-Content-Policy": input.contentPolicy,
      "X-Prood-Dedupe-Key": sanitizeEmailHeader(input.dedupeKey, 160),
    },
  };
}
