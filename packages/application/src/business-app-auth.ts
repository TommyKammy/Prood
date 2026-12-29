import { isValidEntityId, permitsBusinessApp, type BusinessAppOperation, type ProjectId, type WorkspaceId } from "@prood/domain";
import type { TransactionRepositories } from "./persistence.js";

const audience = "urn:prood:integrations:v1";
const tokenLifetimeMs = 5 * 60_000;
const overlapMs = 24 * 60 * 60_000;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function randomValue(prefix: "pas_" | "pat_"): string {
  return prefix + hex(crypto.getRandomValues(new Uint8Array(32)));
}

async function digest(value: string): Promise<string> {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}

// Internal to the admin use case. Return the plaintext only after the UoW commits.
export async function newBusinessAppSecret(now: Date) {
  const secret = randomValue("pas_");
  return { secret, hash: await digest(secret), previousUntil: new Date(now.getTime() + overlapMs).toISOString() };
}

export async function exchangeBusinessAppSecret(
  repos: TransactionRepositories, clientId: string, secret: string, now: Date,
) {
  if (!isValidEntityId("app", clientId) || !/^pas_[0-9a-f]{64}$/.test(secret)) return null;
  const accessToken = randomValue("pat_");
  const end = await repos.businessApps.exchange(clientId, await digest(secret), await digest(accessToken),
    audience, now.toISOString(), new Date(now.getTime() + tokenLifetimeMs).toISOString());
  if (!end) return null;
  return { accessToken, tokenType: "Bearer" as const, expiresIn: Math.floor((Date.parse(end) - now.getTime()) / 1000) };
}

// Call inside the same transaction as the protected operation. No user or MCP fallback.
export async function authorizeBusinessApp(
  repos: TransactionRepositories, token: string, now: Date,
  target: { workspaceId: WorkspaceId; projectId: ProjectId; operation: BusinessAppOperation },
) {
  if (!/^pat_[0-9a-f]{64}$/.test(token)) return null;
  const app = await repos.businessApps.resolveToken(await digest(token), audience, now.toISOString());
  if (!app || !permitsBusinessApp(app, { ...target, appId: app.id })) return null;
  return { appId: app.id, workspaceId: app.workspaceId };
}
