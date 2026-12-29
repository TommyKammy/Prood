import { isValidEntityId } from "@prood/domain";

export type TokenRequest =
  | { clientId: string; secret: string }
  | { error: "invalid_request" | "invalid_client" | "unsupported_grant_type" };

// This endpoint accepts client_secret_basic only. Never read credentials from URL or form.
export async function parseTokenRequest(request: Request, target: "business" | "worker" = "business"): Promise<TokenRequest> {
  const invalid = { error: "invalid_request" } as const;
  const headers = request.headers;
  if (request.url.includes("?") || headers.has("origin") || headers.has("sec-fetch-site") ||
    headers.has("cookie") || !/^application\/x-www-form-urlencoded(?:;\s*charset=utf-8)?$/i.test(
      headers.get("content-type") ?? "") || !request.body) return invalid;
  const reader = request.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  let size = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > 512) {
      await reader.cancel();
      return invalid;
    }
    text += decoder.decode(value, { stream: true });
  }
  const form = new URLSearchParams(text + decoder.decode());
  if (form.size !== 1 || !form.has("grant_type")) return invalid;
  if (form.get("grant_type") !== "client_credentials") return { error: "unsupported_grant_type" };
  const auth = headers.get("authorization") ?? "";
  const match = /^Basic ([a-z0-9+/]{1,200}={0,2})$/i.exec(auth);
  if (match) {
    try {
      const pair = atob(match[1]!);
      const index = pair.indexOf(":");
      const clientId = pair.slice(0, index);
      if (index > 0 && (target === "worker" ? clientId === "worker" : isValidEntityId("app", clientId))) return { clientId, secret: pair.slice(index + 1) };
    } catch { /* static error below */ }
  }
  return { error: "invalid_client" };
}
