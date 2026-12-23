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
  | "task_assigned"
  | "due_changed"
  | "task_completed"
  | "status_changed"
  | "due_soon"
  | "project_message";

export const INBOX_ITEM_KINDS: readonly InboxItemKind[] = [
  "mention",
  "comment",
  "approval_requested",
  "approval_decided",
  "task_assigned",
  "due_changed",
  "task_completed",
  "status_changed",
  "due_soon",
  "project_message",
];

const INBOX_ITEM_KIND_SET = /*#__PURE__*/ new Set<string>(INBOX_ITEM_KINDS);

export function isValidInboxItemKind(value: unknown): value is InboxItemKind {
  return typeof value === "string" && INBOX_ITEM_KIND_SET.has(value);
}

export type InboxNotificationCategory = "directed" | "following";

export type InboxCategoryFilter = "all" | "directed" | "following";

export const DIRECTED_INBOX_KINDS: readonly InboxItemKind[] = [
  "mention",
  "task_assigned",
  "approval_requested",
  "approval_decided",
];

export const FOLLOWING_INBOX_KINDS: readonly InboxItemKind[] = [
  "comment",
  "due_changed",
  "task_completed",
  "status_changed",
  "due_soon",
  "project_message",
];

const DIRECTED_INBOX_KIND_SET = /*#__PURE__*/ new Set<string>(
  DIRECTED_INBOX_KINDS,
);

export function isValidInboxCategoryFilter(
  value: unknown,
): value is InboxCategoryFilter {
  return value === "all" || value === "directed" || value === "following";
}

export function getInboxItemCategory(
  kind: InboxItemKind,
): InboxNotificationCategory {
  return DIRECTED_INBOX_KIND_SET.has(kind) ? "directed" : "following";
}

export type InAppNotificationKindsConfig = Record<InboxItemKind, boolean>;

export const DEFAULT_IN_APP_NOTIFICATION_KINDS: Readonly<InAppNotificationKindsConfig> = {
  mention: true,
  comment: true,
  approval_requested: true,
  approval_decided: true,
  task_assigned: true,
  due_changed: true,
  task_completed: true,
  status_changed: true,
  due_soon: true,
  project_message: true,
};

export function normalizeInAppNotificationKinds(
  raw: unknown,
): InAppNotificationKindsConfig {
  const result: InAppNotificationKindsConfig = {
    ...DEFAULT_IN_APP_NOTIFICATION_KINDS,
  };
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const record = raw as Record<string, unknown>;
    for (const kind of INBOX_ITEM_KINDS) {
      if (typeof record[kind] === "boolean") {
        result[kind] = record[kind];
      }
    }
  }
  return result;
}

export type TaskFollowerSource =
  | "creator"
  | "assignee"
  | "mention"
  | "approval"
  | "manual";

export type TaskFollowerState = "following" | "unfollowed";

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
function stripMarkdownCodeRegions(body: string): string {
  const text = normalizeMarkdownNewlines(body);
  if (!text.includes("`") && !text.includes("~~~")) {
    return text;
  }
  const lines = text.split("\n");
  const out: string[] = [];
  let fence: { char: "`" | "~"; len: number; quoteDepth: number } | null = null;

  for (const line of lines) {
    const bq = stripBlockquotePrefix(line, 0);
    if (fence) {
      if (bq.depth < fence.quoteDepth) {
        fence = null;
      } else {
        if (
          bq.depth === fence.quoteDepth &&
          isFenceClosingLine(line, bq.contentStart, fence.char, fence.len) !== -1
        ) {
          fence = null;
        }
        out.push(" ");
        continue;
      }
    }
    const open = isFenceOpeningLine(line, bq.contentStart);
    if (open) {
      fence = { char: open.char, len: open.len, quoteDepth: bq.depth };
      out.push(" ");
      continue;
    }
    if (!line.includes("`")) {
      out.push(line);
      continue;
    }
    let cleaned = "";
    let i = 0;
    const unmatchedTicks = new Set<number>();
    while (i < line.length) {
      const ch = line[i]!;
      if (ch === "\\" && i + 1 < line.length) {
        cleaned += ch + line[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === "`") {
        let tickLen = 0;
        while (i + tickLen < line.length && line[i + tickLen] === "`") {
          tickLen += 1;
        }
        if (!unmatchedTicks.has(tickLen)) {
          const codeEnd = findInlineCodeEndOnLine(line, i, line.length);
          if (codeEnd !== -1) {
            cleaned += " ";
            i = codeEnd;
            continue;
          }
          unmatchedTicks.add(tickLen);
        }
        cleaned += line.slice(i, i + tickLen);
        i += tickLen;
        continue;
      }
      cleaned += ch;
      i += 1;
    }
    out.push(cleaned);
  }
  return out.join("\n");
}

export function extractMentionIdentifiers(body: string): string[] {
  if (typeof body !== "string" || !body.includes("@")) {
    return [];
  }
  const found = new Set<string>();
  for (const span of findMentionSpans(stripMarkdownCodeRegions(body))) {
    found.add(span.identifier);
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

// ---------------------------------------------------------------------------
// Task & comment reactions (UX-205)
// ---------------------------------------------------------------------------

export const REACTION_EMOJIS = [
  "thumbs_up",
  "heart",
  "celebrate",
  "eyes",
  "rocket",
  "laugh",
  "check",
  "thinking",
] as const;

export type ReactionEmoji = (typeof REACTION_EMOJIS)[number];

const REACTION_EMOJI_SET = /*#__PURE__*/ new Set<string>(REACTION_EMOJIS);

export function isValidReactionEmoji(value: unknown): value is ReactionEmoji {
  return typeof value === "string" && REACTION_EMOJI_SET.has(value);
}

// ---------------------------------------------------------------------------
// Pure linear-time Markdown helpers (UX-203 / UX-204, zero dependencies)
// ---------------------------------------------------------------------------

const CONTROL_CHARS_PRESENT = /[\u0000-\u001F\u007F]/;
const HTTP_HOST_PATTERN = /^https?:\/\/[^\s/]+/i;
const MENTION_PREFIX_DELIMITERS = /*#__PURE__*/ new Set<string>([
  "*",
  "_",
  "~",
  "(",
  "[",
  "{",
  ">",
  ":",
  ";",
  ",",
  ".",
  "!",
  "?",
  '"',
  "'",
]);

function normalizeMarkdownNewlines(text: string): string {
  let out = text.includes("\r") ? text.replace(/\r\n?/g, "\n") : text;
  if (out.includes("\u2028") || out.includes("\u2029")) {
    out = out.replace(/[\u2028\u2029]/g, "\n");
  }
  return out;
}

export interface MentionSpan {
  start: number;
  end: number;
  identifier: string;
}

/**
 * Single-pass boundary-aware scanner returning `@email` / `@handle` mention
 * spans inside `text`. Bare email addresses (`bob@alice.com`) are skipped.
 */
export function findMentionSpans(body: string): MentionSpan[] {
  if (typeof body !== "string" || body.length === 0) {
    return [];
  }
  const spans: MentionSpan[] = [];
  let index = 0;

  while (index < body.length) {
    const at = body.indexOf("@", index);
    if (at === -1) {
      break;
    }
    index = at + 1;

    // A mention must start a token: allow start-of-string, whitespace, or
    // non-email-local chars / Markdown emphasis delimiters.
    if (
      at > 0 &&
      EMAIL_LOCAL_CHARS.has(body[at - 1]!) &&
      !MENTION_PREFIX_DELIMITERS.has(body[at - 1]!)
    ) {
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
        spans.push({
          start: at,
          end: trimmedDomainEnd,
          identifier: `${localPart}@${domain}`.toLowerCase(),
        });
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
      spans.push({
        start: at,
        end: tokenStart + handle.length,
        identifier: handle.toLowerCase(),
      });
    }
  }

  return spans;
}

function isFenceOpeningLine(
  text: string,
  lineStart: number,
): { char: "`" | "~"; len: number; lineEnd: number } | null {
  let i = lineStart;
  let spaces = 0;
  while (i < text.length && text[i] === " " && spaces < 4) {
    i += 1;
    spaces += 1;
  }
  if (spaces >= 4 || i >= text.length) {
    return null;
  }
  const ch = text[i];
  if (ch !== "`" && ch !== "~") {
    return null;
  }
  let len = 0;
  while (i + len < text.length && text[i + len] === ch) {
    len += 1;
  }
  if (len < 3) {
    return null;
  }
  let lineEnd = text.indexOf("\n", i + len);
  if (lineEnd === -1) {
    lineEnd = text.length;
  }
  // CommonMark: backtick info string cannot contain backticks.
  if (ch === "`") {
    const nextTick = text.indexOf("`", i + len);
    if (nextTick !== -1 && nextTick < lineEnd) {
      return null;
    }
  }
  return { char: ch, len, lineEnd };
}

function isFenceClosingLine(
  text: string,
  lineStart: number,
  fenceChar: "`" | "~",
  fenceLen: number,
): number {
  let i = lineStart;
  let spaces = 0;
  while (i < text.length && text[i] === " " && spaces < 4) {
    i += 1;
    spaces += 1;
  }
  let lineEnd = text.indexOf("\n", lineStart);
  if (lineEnd === -1) {
    lineEnd = text.length;
  }
  if (spaces >= 4) {
    return -1;
  }
  let count = 0;
  while (i + count < lineEnd && text[i + count] === fenceChar) {
    count += 1;
  }
  if (count < fenceLen) {
    return -1;
  }
  for (let j = i + count; j < lineEnd; j += 1) {
    const c = text[j];
    if (c !== " " && c !== "\t") {
      return -1;
    }
  }
  return lineEnd;
}

/**
 * Finds the end index of an inline code span starting at `start`, capped at
 * the current line (`\n`) so line-oriented renderers and validator agree.
 */
function findInlineCodeEndOnLine(
  text: string,
  start: number,
  lineLimit: number,
): number {
  let tickLen = 0;
  while (start + tickLen < lineLimit && text[start + tickLen] === "`") {
    tickLen += 1;
  }
  let cursor = start + tickLen;
  while (cursor < lineLimit) {
    const next = text.indexOf("`", cursor);
    if (next === -1 || next >= lineLimit) {
      return -1;
    }
    let runLen = 0;
    while (next + runLen < lineLimit && text[next + runLen] === "`") {
      runLen += 1;
    }
    if (runLen === tickLen) {
      return next + runLen;
    }
    cursor = next + runLen;
  }
  return -1;
}

export class MarkdownImageScanLimitError extends Error {
  constructor(message = "Markdown image syntax exceeded complexity limit") {
    super(message);
    this.name = "MarkdownImageScanLimitError";
  }
}

interface MarkdownScanBudget {
  steps: number;
  readonly limit: number;
}

function consumeScanStep(budget: MarkdownScanBudget, delta = 1): void {
  budget.steps += delta;
  if (budget.steps > budget.limit) {
    throw new MarkdownImageScanLimitError();
  }
}

function parseImageDestination(
  text: string,
  openParenIndex: number,
  budget: MarkdownScanBudget,
): { url: string; closeParenIndex: number } | null {
  let i = openParenIndex + 1;
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) {
    consumeScanStep(budget);
    i += 1;
  }
  if (i >= text.length) {
    return null;
  }

  let url = "";
  if (text[i] === "<") {
    i += 1;
    while (i < text.length && text[i] !== ">") {
      consumeScanStep(budget);
      if (text[i] === "\n") {
        return null;
      }
      if (text[i] === "\\" && i + 1 < text.length) {
        url += text[i + 1]!;
        i += 2;
        continue;
      }
      url += text[i]!;
      i += 1;
    }
    if (i >= text.length || text[i] !== ">") {
      return null;
    }
    i += 1;
  } else {
    let parenDepth = 0;
    while (i < text.length) {
      consumeScanStep(budget);
      const ch = text[i]!;
      if (ch === "\\" && i + 1 < text.length) {
        url += text[i + 1]!;
        i += 2;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n") {
        break;
      }
      if (ch === "(") {
        parenDepth += 1;
        url += ch;
        i += 1;
        continue;
      }
      if (ch === ")") {
        if (parenDepth === 0) {
          break;
        }
        parenDepth -= 1;
        url += ch;
        i += 1;
        continue;
      }
      url += ch;
      i += 1;
    }
  }

  // Skip optional whitespace and optional title ("...", '...', or (...)).
  while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) {
    consumeScanStep(budget);
    i += 1;
  }
  if (i < text.length && (text[i] === '"' || text[i] === "'" || text[i] === "(")) {
    const open = text[i]!;
    const close = open === "(" ? ")" : open;
    i += 1;
    while (i < text.length && text[i] !== close) {
      consumeScanStep(budget);
      if (text[i] === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      i += 1;
    }
    if (i < text.length) {
      i += 1;
      while (i < text.length && (text[i] === " " || text[i] === "\t" || text[i] === "\n")) {
        consumeScanStep(budget);
        i += 1;
      }
    }
  }

  // Fail-closed: if there are unquoted trailing tokens inside balanced parens,
  // still scan to the closing ')' and return the first URL token (matches
  // lenient split(/\s+/)[0] renderers).
  if (i < text.length && text[i] !== ")") {
    let depth = 1;
    while (i < text.length && depth > 0) {
      consumeScanStep(budget);
      const c = text[i]!;
      if (c === "\\" && i + 1 < text.length) {
        i += 2;
        continue;
      }
      if (c === "(") depth += 1;
      else if (c === ")") depth -= 1;
      if (depth > 0) i += 1;
    }
  }

  if (i >= text.length || text[i] !== ")") {
    return null;
  }
  return { url: url.trim(), closeParenIndex: i };
}

function collectReferenceDefinitions(markdown: string): Map<string, string> {
  const defs = new Map<string, string>();
  const lines = markdown.split("\n");
  let fence: { char: "`" | "~"; len: number } | null = null;
  for (const line of lines) {
    if (fence) {
      const closeMatch = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(line);
      if (closeMatch && closeMatch[1]![0] === fence.char && closeMatch[1]!.length >= fence.len) {
        fence = null;
      }
      continue;
    }
    const openMatch = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (openMatch) {
      fence = { char: openMatch[1]![0] as "`" | "~", len: openMatch[1]!.length };
      continue;
    }
    const defMatch = /^ {0,3}\[([^\]]+)\]:[ \t]*(?:<([^>\n]+)>|(\S+))/.exec(line);
    if (defMatch) {
      const key = defMatch[1]!.trim().replace(/\s+/g, " ").toLowerCase();
      const dest = (defMatch[2] ?? defMatch[3] ?? "").trim();
      if (key && dest && !defs.has(key)) {
        defs.set(key, dest);
      }
    }
  }
  return defs;
}

/**
 * Extracts image URLs from inline Markdown image syntax `![alt](dest)` and
 * reference-style images `![alt][id]` / `![id][]` / `![id]` outside fenced
 * code blocks and inline code spans in linear O(N) time.
 */
function stripBlockquotePrefix(
  text: string,
  lineStart: number,
): { depth: number; contentStart: number } {
  let i = lineStart;
  let depth = 0;
  while (i < text.length && depth < 16) {
    let spaces = 0;
    let j = i;
    while (j < text.length && text[j] === " " && spaces < 3) {
      j += 1;
      spaces += 1;
    }
    if (j < text.length && text[j] === ">") {
      depth += 1;
      j += 1;
      if (j < text.length && (text[j] === " " || text[j] === "\t")) {
        j += 1;
      }
      i = j;
    } else {
      break;
    }
  }
  return { depth, contentStart: i };
}

function buildMatchingBracketTable(text: string): Int32Array {
  const closeTable = new Int32Array(text.length);
  closeTable.fill(-1);
  const stack: number[] = [];
  const unmatchedTicksByLine = new Set<number>();
  let lineStartCache = -1;
  let lineEndCache = -1;

  const getLineLimit = (pos: number): number => {
    if (pos >= lineStartCache && pos <= lineEndCache) {
      return lineEndCache;
    }
    lineStartCache = pos;
    const nl = text.indexOf("\n", pos);
    lineEndCache = nl === -1 ? text.length : nl;
    unmatchedTicksByLine.clear();
    return lineEndCache;
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "\n") {
      lineStartCache = i + 1;
      const nl = text.indexOf("\n", i + 1);
      lineEndCache = nl === -1 ? text.length : nl;
      unmatchedTicksByLine.clear();
      i += 1;
      continue;
    }
    if (ch === "\\" && i + 1 < text.length && text[i + 1] !== "\n") {
      i += 2;
      continue;
    }
    if (ch === "`") {
      const limit = getLineLimit(i);
      let tickLen = 0;
      while (i + tickLen < limit && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      if (!unmatchedTicksByLine.has(tickLen)) {
        const codeEnd = findInlineCodeEndOnLine(text, i, limit);
        if (codeEnd !== -1) {
          i = codeEnd;
          continue;
        }
        unmatchedTicksByLine.add(tickLen);
      }
      i += tickLen;
      continue;
    }
    if (ch === "[") {
      stack.push(i);
    } else if (ch === "]" && stack.length > 0) {
      const openIdx = stack.pop()!;
      closeTable[openIdx] = i;
    }
    i += 1;
  }
  return closeTable;
}

export function extractMarkdownImageUrls(markdown: string): string[] {
  if (typeof markdown !== "string" || markdown.length === 0) {
    return [];
  }
  const text = normalizeMarkdownNewlines(markdown);
  if (!text.includes("![")) {
    return [];
  }
  const lastCloseParen = text.lastIndexOf(")");
  const refDefs = text.includes("]:") ? collectReferenceDefinitions(text) : null;
  const bracketClose = buildMatchingBracketTable(text);
  const destCache = new Map<number, { url: string; closeParenIndex: number } | null>();
  const budget: MarkdownScanBudget = {
    steps: 0,
    limit: Math.max(32_768, text.length * 16),
  };
  const parseDestMemo = (openParenIndex: number) => {
    if (openParenIndex > lastCloseParen) {
      return null;
    }
    if (destCache.has(openParenIndex)) {
      return destCache.get(openParenIndex)!;
    }
    const parsed = parseImageDestination(text, openParenIndex, budget);
    destCache.set(openParenIndex, parsed);
    return parsed;
  };

  const urls: string[] = [];
  let i = 0;
  let atLineStart = true;
  let fence: { char: "`" | "~"; len: number; quoteDepth: number } | null = null;
  let escapedScanCursor = 0;
  let lineEndCache = -1;
  let lineStartCache = -1;
  const unmatchedTicksByLine = new Set<number>();

  const getLineLimit = (pos: number): number => {
    if (pos >= lineStartCache && pos <= lineEndCache) {
      return lineEndCache;
    }
    lineStartCache = pos;
    const nl = text.indexOf("\n", pos);
    lineEndCache = nl === -1 ? text.length : nl;
    unmatchedTicksByLine.clear();
    return lineEndCache;
  };

  while (i < text.length) {
    if (atLineStart) {
      const bq = stripBlockquotePrefix(text, i);
      if (fence) {
        if (bq.depth < fence.quoteDepth) {
          // Blockquote container ended: close the fence and scan this line normally.
          fence = null;
        } else {
          if (
            bq.depth === fence.quoteDepth &&
            isFenceClosingLine(text, bq.contentStart, fence.char, fence.len) !== -1
          ) {
            fence = null;
          }
          const nextNl = text.indexOf("\n", i);
          if (nextNl === -1) {
            break;
          }
          i = nextNl + 1;
          atLineStart = true;
          continue;
        }
      }
      const openFence = isFenceOpeningLine(text, bq.contentStart);
      if (openFence) {
        fence = { char: openFence.char, len: openFence.len, quoteDepth: bq.depth };
        if (openFence.lineEnd >= text.length) {
          break;
        }
        i = openFence.lineEnd + 1;
        atLineStart = true;
        continue;
      }
    }

    const ch = text[i]!;
    if (ch === "\n") {
      atLineStart = true;
      i += 1;
      continue;
    }
    atLineStart = false;

    if (ch === "\\" && i + 1 < text.length && text[i + 1] !== "\n") {
      i += 2;
      continue;
    }

    if (ch === "`") {
      const limit = getLineLimit(i);
      let tickLen = 0;
      while (i + tickLen < limit && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      if (!unmatchedTicksByLine.has(tickLen)) {
        const codeEnd = findInlineCodeEndOnLine(text, i, limit);
        if (codeEnd !== -1) {
          i = codeEnd;
          continue;
        }
        unmatchedTicksByLine.add(tickLen);
      }
      i += tickLen;
      continue;
    }

    if (ch === "!" && i + 1 < text.length && text[i + 1] === "[") {
      const closeBracket = bracketClose[i + 1]!;
      // Fail-closed against lenient renderers that treat `\]` as closing `]`:
      // advance a monotonic cursor so every index is scanned at most once globally.
      // Limit unclosed `![` scanning to the current line so later code blocks
      // containing `\](...)` are not falsely flagged.
      const escapedScanEnd = closeBracket === -1 ? getLineLimit(i) : closeBracket;
      let k = Math.max(i + 2, escapedScanCursor);
      while (k < escapedScanEnd) {
        consumeScanStep(budget);
        if (
          text[k] === "\\" &&
          k + 2 < text.length &&
          text[k + 1] === "]" &&
          text[k + 2] === "("
        ) {
          const lenientParsed = parseDestMemo(k + 2);
          if (lenientParsed?.url) {
            urls.push(lenientParsed.url);
          }
          k += 3;
          continue;
        }
        k += 1;
      }
      if (escapedScanEnd > escapedScanCursor) {
        escapedScanCursor = escapedScanEnd;
      }
      if (closeBracket === -1) {
        i += 2;
        continue;
      }

      const j = closeBracket + 1;
      const altText = text.slice(i + 2, closeBracket);
      if (j < text.length && text[j] === "(") {
        const parsed = parseDestMemo(j);
        if (parsed) {
          if (parsed.url.length > 0) {
            urls.push(parsed.url);
          }
          const nestedImg = text.indexOf("![", i + 2);
          if (nestedImg !== -1 && nestedImg < parsed.closeParenIndex) {
            i = nestedImg;
          } else {
            i = parsed.closeParenIndex + 1;
          }
          continue;
        }
      } else if (refDefs && refDefs.size > 0) {
        let refKey: string | null = null;
        let nextIndex = j;
        if (j < text.length && text[j] === "[") {
          const closeRef = bracketClose[j]!;
          const nextNl = text.indexOf("\n", j + 1);
          if (closeRef !== -1 && (nextNl === -1 || closeRef < nextNl)) {
            const label = text.slice(j + 1, closeRef).trim().replace(/\s+/g, " ").toLowerCase();
            refKey = label || altText.trim().replace(/\s+/g, " ").toLowerCase();
            nextIndex = closeRef + 1;
          }
        } else {
          refKey = altText.trim().replace(/\s+/g, " ").toLowerCase();
        }
        if (refKey && refDefs.has(refKey)) {
          urls.push(refDefs.get(refKey)!);
          const nestedImg = text.indexOf("![", i + 2);
          if (nestedImg !== -1 && nestedImg < closeBracket) {
            i = nestedImg;
          } else {
            i = nextIndex;
          }
          continue;
        }
      }
    }

    i += 1;
  }

  return urls;
}

/**
 * Validates that a Markdown link href uses a safe scheme (`http:`, `https:`,
 * `mailto:`) or is a safe single-slash relative path (`/path`). Rejects
 * protocol-relative URLs (`//...`), `javascript:`, `data:`, `vbscript:`,
 * empty-host `http(s)://`, internal whitespace, and control characters.
 */
export function isSafeMarkdownHref(url: string): boolean {
  if (typeof url !== "string") {
    return false;
  }
  const trimmed = url.trim();
  if (trimmed.length === 0 || CONTROL_CHARS_PRESENT.test(trimmed)) {
    return false;
  }
  if (trimmed.startsWith("/")) {
    return !trimmed.startsWith("//") && !trimmed.startsWith("/\\");
  }
  if (trimmed.startsWith("#")) {
    return true;
  }
  const colonIdx = trimmed.indexOf(":");
  if (colonIdx === -1) {
    return false;
  }
  const scheme = trimmed.slice(0, colonIdx).toLowerCase();
  if (scheme === "http" || scheme === "https") {
    return HTTP_HOST_PATTERN.test(trimmed) && !/\s/.test(trimmed);
  }
  if (scheme === "mailto") {
    return trimmed.length > colonIdx + 1 && !/\s/.test(trimmed);
  }
  return false;
}

/**
 * Unescapes `\_` sequences inside `@identifier` mention tokens (produced by
 * Nobita's `escapeInline()` serializer) outside fenced code blocks and inline
 * code spans so mentions like `@alice_bob@example.com` and
 * `**@alice_bob@example.com**` round-trip cleanly.
 */
export function unescapeMentionMarkdown(markdown: string): string {
  if (typeof markdown !== "string" || !markdown.includes("\\_")) {
    return typeof markdown === "string" ? markdown : "";
  }
  const text = normalizeMarkdownNewlines(markdown);
  let out = "";
  let i = 0;
  let atLineStart = true;
  let fence: { char: "`" | "~"; len: number } | null = null;
  let lineEndCache = -1;
  let lineStartCache = -1;

  const getLineLimit = (pos: number): number => {
    if (pos >= lineStartCache && pos <= lineEndCache) {
      return lineEndCache;
    }
    lineStartCache = pos;
    const nl = text.indexOf("\n", pos);
    lineEndCache = nl === -1 ? text.length : nl;
    return lineEndCache;
  };

  while (i < text.length) {
    if (atLineStart) {
      if (fence) {
        const closeEnd = isFenceClosingLine(text, i, fence.char, fence.len);
        if (closeEnd !== -1) {
          fence = null;
        }
        const nextNl = text.indexOf("\n", i);
        if (nextNl === -1) {
          out += text.slice(i);
          break;
        }
        out += text.slice(i, nextNl + 1);
        i = nextNl + 1;
        atLineStart = true;
        continue;
      }
      const openFence = isFenceOpeningLine(text, i);
      if (openFence) {
        fence = { char: openFence.char, len: openFence.len };
        if (openFence.lineEnd >= text.length) {
          out += text.slice(i);
          break;
        }
        out += text.slice(i, openFence.lineEnd + 1);
        i = openFence.lineEnd + 1;
        atLineStart = true;
        continue;
      }
    }

    const ch = text[i]!;
    if (ch === "\n") {
      out += ch;
      atLineStart = true;
      i += 1;
      continue;
    }
    atLineStart = false;

    if (ch === "`") {
      const limit = getLineLimit(i);
      let tickLen = 0;
      while (i + tickLen < limit && text[i + tickLen] === "`") {
        tickLen += 1;
      }
      const codeEnd = findInlineCodeEndOnLine(text, i, limit);
      if (codeEnd !== -1) {
        out += text.slice(i, codeEnd);
        i = codeEnd;
        continue;
      }
      out += text.slice(i, i + tickLen);
      i += tickLen;
      continue;
    }

    if (
      ch === "@" &&
      (i === 0 ||
        !EMAIL_LOCAL_CHARS.has(text[i - 1]!) ||
        MENTION_PREFIX_DELIMITERS.has(text[i - 1]!))
    ) {
      let j = i + 1;
      let token = "@";
      let seenSecondAt = false;
      while (j < text.length && j - i <= MAX_EMAIL_LOCAL_LENGTH + MAX_EMAIL_DOMAIN_LENGTH + 16) {
        const tc = text[j]!;
        if (tc === "\\" && j + 1 < text.length && text[j + 1] === "_") {
          token += "_";
          j += 2;
          continue;
        }
        if (!seenSecondAt && tc === "@" && j > i + 1) {
          seenSecondAt = true;
          token += tc;
          j += 1;
          continue;
        }
        if (seenSecondAt ? EMAIL_DOMAIN_CHARS.has(tc) : EMAIL_LOCAL_CHARS.has(tc)) {
          token += tc;
          j += 1;
          continue;
        }
        break;
      }
      out += token;
      i = j;
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Projects Markdown into a readable plain-text snippet for timeline summaries
 * and search excerpts in linear O(N) time while preserving snake_case
 * identifiers (`@alice_bob`, `task_id_123`).
 */
export function stripMarkdownForSnippet(markdown: string): string {
  if (typeof markdown !== "string" || markdown.length === 0) {
    return "";
  }
  const normalized = normalizeMarkdownNewlines(markdown)
    .replace(/^[ \t]*(?:`{3,}|~{3,})[^\n]*$/gm, " ")
    .replace(/^[ \t]*#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*>[ \t]?/gm, "")
    .replace(/^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+/gm, "");

  // Single-pass linear scan for images `![alt](url)` and links `[label](url)`.
  let stripped = "";
  let i = 0;
  let noCloseBracket = false;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (!noCloseBracket && (ch === "[" || (ch === "!" && normalized[i + 1] === "["))) {
      const isImg = ch === "!";
      const labelStart = isImg ? i + 2 : i + 1;
      const labelEnd = normalized.indexOf("]", labelStart);
      if (labelEnd === -1) {
        noCloseBracket = true;
      } else if (normalized[labelEnd + 1] === "(") {
        const closeParen = normalized.indexOf(")", labelEnd + 2);
        if (closeParen !== -1 && (normalized.indexOf("\n", labelEnd + 2) === -1 || closeParen < normalized.indexOf("\n", labelEnd + 2))) {
          stripped += normalized.slice(labelStart, labelEnd);
          i = closeParen + 1;
          continue;
        }
      }
    }
    stripped += ch;
    i += 1;
  }

  return stripped
    .replace(/(\*\*|\*|\~\~|`)/g, "")
    // Strip `__` / `_` emphasis delimiters only at word boundaries (preserve snake_case).
    .replace(/(^|[\s([{"'])(__|_)(?=\S)/g, "$1")
    .replace(/(\S)(__|_)(?=$|[\s)\]}"'.,!?;:])/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

export const MAX_PROJECT_MESSAGE_TITLE_LENGTH = 200;
export const MAX_PROJECT_MESSAGE_BODY_LENGTH = 20_000;
export const MAX_PROJECT_MESSAGE_REPLY_BODY_LENGTH = 10_000;

export function validateProjectMessageTitle(
  value: unknown,
): { ok: true; title: string } | { ok: false; reason: "required" | "too_long" } {
  if (typeof value !== "string") {
    return { ok: false, reason: "required" };
  }
  const title = value.trim();
  if (title.length === 0) {
    return { ok: false, reason: "required" };
  }
  if (title.length > MAX_PROJECT_MESSAGE_TITLE_LENGTH) {
    return { ok: false, reason: "too_long" };
  }
  return { ok: true, title };
}

export function validateProjectMessageBody(
  value: unknown,
): { ok: true; body: string } | { ok: false; reason: "required" | "too_long" } {
  if (typeof value !== "string") {
    return { ok: false, reason: "required" };
  }
  const body = normalizeMarkdownNewlines(value).trim();
  if (body.length === 0) {
    return { ok: false, reason: "required" };
  }
  if (body.length > MAX_PROJECT_MESSAGE_BODY_LENGTH) {
    return { ok: false, reason: "too_long" };
  }
  return { ok: true, body };
}

export function validateProjectMessageReplyBody(
  value: unknown,
): { ok: true; body: string } | { ok: false; reason: "required" | "too_long" } {
  if (typeof value !== "string") {
    return { ok: false, reason: "required" };
  }
  const body = normalizeMarkdownNewlines(value).trim();
  if (body.length === 0) {
    return { ok: false, reason: "required" };
  }
  if (body.length > MAX_PROJECT_MESSAGE_REPLY_BODY_LENGTH) {
    return { ok: false, reason: "too_long" };
  }
  return { ok: true, body };
}
