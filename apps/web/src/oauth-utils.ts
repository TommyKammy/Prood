/**
 * Tiny OAuth query helpers shared by the shell critical path and the lazily
 * loaded login/consent views.
 */

export function extractSignedOAuthQuery(search: string): string | undefined {
  const trimmed = search.replace(/^\?/, "");
  if (!trimmed) return undefined;
  const params = new URLSearchParams(trimmed);
  return params.has("sig") && params.has("client_id") ? trimmed : undefined;
}

export function isSafeRedirectUrl(url: string): boolean {
  const trimmed = url.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}
