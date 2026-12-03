export const DEFAULT_NOTE_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB (ADR-0004 §4.3)
export const HARD_NOTE_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB hard ceiling
export const MAX_NOTE_TITLE_LENGTH = 200;
export const MAX_NOTE_ICON_LENGTH = 16;

/**
 * Fixed non-leaking placeholder substituted for restricted, deleted, or
 * nonexistent page/task link titles during read-time sanitization (ADR-0004 §5.1).
 */
export const RESTRICTED_PAGE_PLACEHOLDER = "Restricted";

function truncateCodePoints(input: string, maxCodePoints: number): string {
  const out: string[] = [];
  for (const ch of input) {
    if (out.length >= maxCodePoints) break;
    const code = ch.charCodeAt(0);
    if (ch.length === 1 && code >= 0xd800 && code <= 0xdfff) {
      continue;
    }
    out.push(ch);
  }
  return out.join("");
}

export function normalizeNoteTitle(
  raw: string | null | undefined,
  fallback = "Untitled",
): string {
  if (typeof raw !== "string") {
    return fallback;
  }
  // Strip control characters and collapse newlines/tabs into single spaces
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) {
    return fallback;
  }
  return truncateCodePoints(cleaned, MAX_NOTE_TITLE_LENGTH);
}

export function normalizeNoteIcon(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const cleaned = raw.replace(/[\x00-\x1f\x7f]/g, "").trim();
  if (!cleaned) {
    return null;
  }
  return truncateCodePoints(cleaned, MAX_NOTE_ICON_LENGTH);
}

/**
 * Extracts a short plain-text snippet centered around the first match of `query`.
 */
export function buildNoteSearchSnippet(
  searchText: string,
  query: string,
  maxLength = 160,
): string {
  const normalizedText = searchText.replace(/\s+/g, " ").trim();
  if (!normalizedText) return "";
  const trimmedQuery = query.trim();
  if (!trimmedQuery) {
    return truncateCodePoints(normalizedText, maxLength);
  }
  const needleLower = trimmedQuery.toLowerCase();
  let source = normalizedText;
  let idx = source.toLowerCase().indexOf(needleLower);
  if (idx < 0) {
    const foldedText = normalizedText.normalize("NFKC");
    const foldedNeedle = trimmedQuery.normalize("NFKC").toLowerCase();
    const foldedIdx = foldedText.toLowerCase().indexOf(foldedNeedle);
    if (foldedIdx >= 0) {
      source = foldedText;
      idx = foldedIdx;
    }
  }
  if (idx < 0) {
    return truncateCodePoints(normalizedText, maxLength);
  }
  const start = Math.max(0, idx - 40);
  const end = Math.min(source.length, start + maxLength);
  const slice = source.slice(start, end).trim();
  return `${start > 0 ? "…" : ""}${slice}${end < source.length ? "…" : ""}`;
}
