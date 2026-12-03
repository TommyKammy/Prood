/**
 * Collaboration domain primitives (task comments, normal-task approvals, inbox
 * notifications, and trash classification).
 *
 * This module intentionally has zero external dependencies so it remains
 * portable to edge/browser bundles.
 */

export type TaskApprovalStatus =
  | "pending"
  | "approved"
  | "rejected"
  | "cancelled"
  | "expired";

export type ApprovalDecision = "approved" | "rejected";

export type InboxItemKind =
  | "mention"
  | "comment"
  | "approval_requested"
  | "approval_decided"
  | "task_assigned";

export type TrashItemType = "task" | "note";

const APPROVAL_STATUS_SET = /*#__PURE__*/ new Set<string>([
  "pending",
  "approved",
  "rejected",
  "cancelled",
  "expired",
]);

const APPROVAL_DECISION_SET = /*#__PURE__*/ new Set<string>([
  "approved",
  "rejected",
]);

const EMAIL_LOCAL_CHARS = /*#__PURE__*/ new Set<string>(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.!#$%&'*+/=?^_`{|}~-",
);
const EMAIL_DOMAIN_CHARS = /*#__PURE__*/ new Set<string>(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789.-",
);
const HANDLE_CHARS = /*#__PURE__*/ new Set<string>(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-",
);
const HANDLE_ALNUM = /*#__PURE__*/ new Set<string>(
  "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
);

const MAX_EMAIL_LOCAL_LENGTH = 64;
const MAX_EMAIL_DOMAIN_LENGTH = 253;
const MAX_HANDLE_LENGTH = 64;

function isEmailDomain(value: string): boolean {
  if (value.length === 0 || value.length > MAX_EMAIL_DOMAIN_LENGTH) {
    return false;
  }
  if (value.startsWith(".") || value.endsWith(".")) {
    return false;
  }
  const labels = value.split(".");
  if (labels.length < 2) {
    return false;
  }
  for (const label of labels) {
    if (
      label.length === 0 ||
      label.length > 63 ||
      label.startsWith("-") ||
      label.endsWith("-")
    ) {
      return false;
    }
    for (const ch of label) {
      if (!EMAIL_DOMAIN_CHARS.has(ch)) {
        return false;
      }
    }
  }
  return true;
}

function isEmailLocalPart(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= MAX_EMAIL_LOCAL_LENGTH &&
    !value.startsWith(".") &&
    !value.endsWith(".") &&
    !value.includes("..")
  );
}

/**
 * Extracts lowercase, de-duplicated `@email` or `@handle` mention identifiers
 * from a comment body.
 *
 * The scanner is a single forward pass with hard length caps and never uses
 * nested/repeated regex quantifiers, so hostile inputs cannot trigger
 * catastrophic backtracking.
 */
export function extractMentionIdentifiers(body: string): string[] {
  if (typeof body !== "string" || body.length === 0) {
    return [];
  }

  const found = new Set<string>();
  let index = 0;

  while (index < body.length) {
    const at = body.indexOf("@", index);
    if (at === -1) {
      break;
    }
    index = at + 1;

    // A mention must start a token: skip bare email addresses such as
    // `alice@example.com` where `@` is preceded by local-part characters.
    if (at > 0 && EMAIL_LOCAL_CHARS.has(body[at - 1]!)) {
      continue;
    }

    const tokenStart = at + 1;
    let cursor = tokenStart;
    while (
      cursor < body.length &&
      cursor - tokenStart < MAX_EMAIL_LOCAL_LENGTH &&
      EMAIL_LOCAL_CHARS.has(body[cursor]!)
    ) {
      cursor += 1;
    }

    if (
      cursor > tokenStart &&
      cursor < body.length &&
      body[cursor] === "@"
    ) {
      const localPart = body.slice(tokenStart, cursor);
      const domainStart = cursor + 1;
      let domainEnd = domainStart;
      while (
        domainEnd < body.length &&
        domainEnd - domainStart < MAX_EMAIL_DOMAIN_LENGTH &&
        EMAIL_DOMAIN_CHARS.has(body[domainEnd]!)
      ) {
        domainEnd += 1;
      }
      let trimmedDomainEnd = domainEnd;
      while (
        trimmedDomainEnd > domainStart &&
        body[trimmedDomainEnd - 1] === "."
      ) {
        trimmedDomainEnd -= 1;
      }
      const domain = body.slice(domainStart, trimmedDomainEnd);
      if (isEmailLocalPart(localPart) && isEmailDomain(domain)) {
        found.add(`${localPart}@${domain}`.toLowerCase());
        index = trimmedDomainEnd;
        continue;
      }
    }

    let handleEnd = tokenStart;
    while (
      handleEnd < body.length &&
      handleEnd - tokenStart < MAX_HANDLE_LENGTH &&
      HANDLE_CHARS.has(body[handleEnd]!)
    ) {
      handleEnd += 1;
    }

    let handle = body.slice(tokenStart, handleEnd);
    while (handle.length > 0 && !HANDLE_ALNUM.has(handle[handle.length - 1]!)) {
      handle = handle.slice(0, -1);
    }
    if (handle.length > 0 && HANDLE_ALNUM.has(handle[0]!)) {
      found.add(handle.toLowerCase());
    }
  }

  return Array.from(found);
}

/**
 * Returns true when a task approval is still actionable. Only `pending`
 * approvals may transition to a decided/cancelled state.
 */
export function canDecideTaskApproval(status: TaskApprovalStatus): boolean {
  return status === "pending";
}

/**
 * Validates a requested approval decision value.
 */
export function isValidApprovalDecision(
  value: unknown,
): value is ApprovalDecision {
  return typeof value === "string" && APPROVAL_DECISION_SET.has(value);
}

/**
 * Validates a persisted task approval status value.
 */
export function isValidTaskApprovalStatus(
  value: unknown,
): value is TaskApprovalStatus {
  return typeof value === "string" && APPROVAL_STATUS_SET.has(value);
}

/**
 * Returns true when an approval status is terminal (no further decisions).
 */
export function isTerminalTaskApprovalStatus(
  status: TaskApprovalStatus,
): boolean {
  return status !== "pending";
}
