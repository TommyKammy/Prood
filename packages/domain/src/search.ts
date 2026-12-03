/**
 * Deterministic full-text search normalization shared by SQLite, PostgreSQL,
 * the application ranking layer, and browser fallbacks.
 *
 * NFKC folds full-width/half-width and compatibility characters, then
 * lowercase provides locale-independent case folding for ASCII and kana.
 * Both persisted `search_*_norm` columns and query strings MUST use this
 * function so SQLite FTS5 trigram and PostgreSQL pg_trgm indexes match the
 * exact same result set.
 */
export function normalizeSearchText(value: string): string {
  return value.normalize("NFKC").toLowerCase();
}
