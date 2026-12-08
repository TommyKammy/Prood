import { isValidIsoTimestamp } from "./task-filter.js";
import { isValidIanaTimezone } from "./timezone.js";

export const AVATAR_COLORS = [
  "slate",
  "blue",
  "emerald",
  "amber",
  "rose",
  "violet",
  "teal",
  "indigo",
] as const;

export type AvatarColor = (typeof AVATAR_COLORS)[number];

export const MAX_USER_DISPLAY_NAME_LENGTH = 120;
export const MAX_USER_TITLE_LENGTH = 120;
export const MAX_USER_DEPARTMENT_LENGTH = 120;
export const MAX_USER_BIO_LENGTH = 500;
export const MAX_OOO_MESSAGE_LENGTH = 280;
export const MAX_OOO_DURATION_MS = 365 * 24 * 60 * 60 * 1000;

export type OutOfOfficeStatus = "off" | "scheduled" | "active" | "expired";

const AVATAR_COLOR_SET = new Set<string>(AVATAR_COLORS);

// Control characters (excluding common whitespace like tab/newline where allowed)
// and CR/LF for single-line profile fields.
const CONTROL_CHAR_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
const MULTILINE_CONTROL_PATTERN = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;

export function isValidAvatarColor(value: string): value is AvatarColor {
  return AVATAR_COLOR_SET.has(value);
}

/**
 * Validates and normalizes a user's display name (1..120 chars, single-line).
 */
export function validateUserDisplayName(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.replace(/\s+/g, " ").trim();
  if (
    normalized.length === 0 ||
    normalized.length > MAX_USER_DISPLAY_NAME_LENGTH ||
    CONTROL_CHAR_PATTERN.test(normalized)
  ) {
    return null;
  }
  return normalized;
}

/**
 * Validates optional profile text fields (title, department, bio, oooMessage).
 * Blank or whitespace-only values normalize to `null`.
 */
export function validateOptionalProfileText(
  raw: unknown,
  maxLength: number,
  options?: { allowNewlines?: boolean },
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return { ok: false };
  }
  const normalized = options?.allowNewlines
    ? raw.replace(/\r\n?/g, "\n").trim()
    : raw.replace(/[\r\n]+/g, " ").trim();
  if (normalized.length === 0) {
    return { ok: true, value: null };
  }
  if (
    normalized.length > maxLength ||
    MULTILINE_CONTROL_PATTERN.test(normalized)
  ) {
    return { ok: false };
  }
  return { ok: true, value: normalized };
}

/**
 * Validates an optional user IANA timezone string. Blank or `null` clears it.
 */
export function validateUserTimezone(
  raw: unknown,
): { ok: true; value: string | null } | { ok: false } {
  if (raw === null || raw === undefined) {
    return { ok: true, value: null };
  }
  if (typeof raw !== "string") {
    return { ok: false };
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return { ok: true, value: null };
  }
  if (!isValidIanaTimezone(trimmed)) {
    return { ok: false };
  }
  return { ok: true, value: trimmed };
}

/**
 * Validates an optional Out-of-Office ISO-8601 UTC window.
 * When `startsAt` and `endsAt` are provided, `startsAt` must precede `endsAt`
 * and the span must not exceed `MAX_OOO_DURATION_MS` (365 days).
 */
export function validateOutOfOfficeWindow(
  startsAtRaw: unknown,
  endsAtRaw: unknown,
  options?: { required?: boolean },
):
  | {
      ok: true;
      startsAt: string | null;
      endsAt: string | null;
      startsAtMs: number | null;
      endsAtMs: number | null;
    }
  | { ok: false } {
  const hasStart = startsAtRaw !== undefined && startsAtRaw !== null && startsAtRaw !== "";
  const hasEnd = endsAtRaw !== undefined && endsAtRaw !== null && endsAtRaw !== "";

  if (!hasStart && !hasEnd) {
    if (options?.required) {
      return { ok: false };
    }
    return {
      ok: true,
      startsAt: null,
      endsAt: null,
      startsAtMs: null,
      endsAtMs: null,
    };
  }

  if (!hasStart || !hasEnd) {
    return { ok: false };
  }
  if (
    typeof startsAtRaw !== "string" ||
    typeof endsAtRaw !== "string" ||
    !isValidIsoTimestamp(startsAtRaw) ||
    !isValidIsoTimestamp(endsAtRaw)
  ) {
    return { ok: false };
  }
  const startsMs = Date.parse(startsAtRaw);
  const endsMs = Date.parse(endsAtRaw);
  if (
    !Number.isFinite(startsMs) ||
    !Number.isFinite(endsMs) ||
    startsMs >= endsMs ||
    endsMs - startsMs > MAX_OOO_DURATION_MS
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    startsAt: new Date(startsMs).toISOString(),
    endsAt: new Date(endsMs).toISOString(),
    startsAtMs: startsMs,
    endsAtMs: endsMs,
  };
}

/**
 * Derives the current lifecycle status for a user's Out-of-Office state.
 */
export function deriveOutOfOfficeStatus(
  enabled: boolean,
  startsAt: string | null,
  endsAt: string | null,
  nowMs: number,
): OutOfOfficeStatus {
  if (!enabled) {
    return "off";
  }
  if (startsAt !== null) {
    const startsMs = Date.parse(startsAt);
    if (Number.isFinite(startsMs) && nowMs < startsMs) {
      return "scheduled";
    }
  }
  if (endsAt !== null) {
    const endsMs = Date.parse(endsAt);
    if (Number.isFinite(endsMs) && nowMs >= endsMs) {
      return "expired";
    }
  }
  return "active";
}

export function isOutOfOfficeActive(
  enabled: boolean,
  startsAt: string | null,
  endsAt: string | null,
  nowMs: number,
): boolean {
  return deriveOutOfOfficeStatus(enabled, startsAt, endsAt, nowMs) === "active";
}
