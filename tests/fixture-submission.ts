import { randomUUID } from "node:crypto";

// One helper call represents a fresh fixture operation. Replay and validation
// tests use explicit keys or call the HTTP transport directly.
export function fixtureWrite(path: string, init: RequestInit): RequestInit {
  if (init.method !== "POST") return init;
  const route = new URL(path, "http://prood.test").pathname;
  if (!/^\/api\/v1\/(?:projects\/[^/]+\/(?:tasks|sections|task-templates\/[^/]+\/apply)|tasks\/[^/]+\/(?:comments|approvals)|workspaces\/[^/]+\/notes|attachments|approval-delegations)$/.test(route)) return init;
  const headers = new Headers(init.headers);
  if (headers.has("Idempotency-Key")) return init;
  if (typeof init.body === "string") {
    try {
      const data = JSON.parse(init.body);
      if (data && typeof data === "object" && ("idempotencyKey" in data || "requestKey" in data)) return init;
    } catch { return init; }
  }
  headers.set("Idempotency-Key", randomUUID());
  return { ...init, headers };
}
