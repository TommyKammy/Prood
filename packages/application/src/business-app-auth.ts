import { OUTBOX_SCHEMA_VERSION, isValidEntityId, permitsBusinessApp, type BusinessAppOperation, type ProjectId, type WorkspaceId } from "@prood/domain";
import type { IdGenerator } from "./id.js";
import type { OutboxEventRecord, TransactionRepositories } from "./persistence.js";

const audience = "urn:prood:integrations:v1";
const tokenLifetimeMs = 5 * 60_000;
const overlapMs = 24 * 60 * 60_000;

function hex(bytes: Uint8Array): string {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, "0")).join("");
}

function randomValue(prefix: "pas_" | "pat_"): string {
  return prefix + hex(crypto.getRandomValues(new Uint8Array(32)));
}

export async function digest(value: string): Promise<string> {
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

// Only verified service events carry an app identity. A failed client authentication
// names the attempted target, never an authenticated actor.
export function businessAppAuditActorId(event: OutboxEventRecord) {
  if (event.actorType !== "system" || event.actorUserId !== null || event.channel !== "api") return null;
  const id = event.eventType === "business_app.token.issued" && event.outcome === "succeeded"
    && event.targetType === "business_app" ? event.targetId
    : event.eventType === "business_app.access.allowed" || event.eventType === "business_app.access.denied"
      || event.eventType === "business_app.operation.succeeded" || event.eventType === "business_app.operation.denied"
      || event.eventType === "task.created" || event.eventType === "task.source.resolved"
      || event.eventType === "task.source.deleted"
      ? event.payload.actorAppId : null;
  return typeof id === "string" && isValidEntityId("app", id) ? id : null;
}

async function resolveCaller(repos: TransactionRepositories, token: string, now: Date) {
  const app = /^pat_[0-9a-f]{64}$/.test(token)
    ? await repos.businessApps.resolveToken(await digest(token), audience, now.toISOString()) : null;
  const counter = app && await repos.businessApps.countAppRequest(app.id, now.toISOString().slice(0, 16), "operation");
  return { app, limited: !!counter && counter.attempts > 60 };
}

// Task and record lookups apply project grants in the query, before pagination.
export async function integrationCaller(repos: TransactionRepositories, token: string, now: Date,
  ids: IdGenerator, operation: "task.read" | "task.source-state") {
  const { app, limited } = await resolveCaller(repos, token, now);
  const permitted = app && !limited && app.operations.includes(operation);
  const audit = async (allowed: boolean, reason?: string) => repos.outbox.append({
    id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: OUTBOX_SCHEMA_VERSION,
    workspaceId: app?.workspaceId ?? null, projectId: null,
    eventType: allowed ? "business_app.access.allowed" : "business_app.access.denied",
    action: operation, outcome: allowed ? "succeeded" : "denied",
    actorUserId: null, actorType: app ? "system" : "anonymous", channel: "api",
    targetType: "business_app", targetId: app?.id ?? null,
    reasonCode: allowed ? null : reason ?? (limited ? "RATE_LIMITED" : app ? "FORBIDDEN" : "INVALID_TOKEN"),
    payload: app ? { actorAppId: app.id } : {}, occurredAt: now.toISOString(),
  });
  if (!permitted) await audit(false);
  if (!app) return { status: 401 as const };
  if (limited) return { status: 429 as const, headers: { "Retry-After": String(60 - now.getUTCSeconds()) } };
  if (!permitted) return { status: 403 as const };
  return { status: 200 as const, app, audit };
}

// Call inside the business transaction. Commit denials without invoking the operation.
// This audit records the authorization decision, not completion of the task operation.
export async function checkBusinessAppAccess(
  repos: TransactionRepositories, token: string, now: Date,
  target: { workspaceId?: WorkspaceId; projectId: ProjectId; operation: BusinessAppOperation },
  ids: IdGenerator,
) {
  const { app, limited } = await resolveCaller(repos, token, now);
  const granted = !limited && app && permitsBusinessApp(app, { workspaceId: app.workspaceId, ...target, appId: app.id });
  // Check the write lock before authorizing a create. An archive can race with an unlocked read.
  const accessible = granted && (target.operation !== "task.create"
    || await repos.projects.lockForTaskWrite(target.projectId));
  const project = accessible ? await repos.projects.findById(target.projectId) : null;
  const allowed = !!app && !!project && project.workspaceId === app.workspaceId && !project.deletedAt;
  await repos.outbox.append({
    id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: OUTBOX_SCHEMA_VERSION,
    workspaceId: app?.workspaceId ?? null, projectId: allowed ? target.projectId : null,
    eventType: allowed ? "business_app.access.allowed" : "business_app.access.denied",
    action: target.operation, outcome: allowed ? "succeeded" : "denied",
    actorUserId: null, actorType: app ? "system" : "anonymous", channel: "api",
    targetType: "project", targetId: app && isValidEntityId("prj", target.projectId) ? target.projectId : null,
    reasonCode: allowed ? null : limited ? "RATE_LIMITED" : app ? "FORBIDDEN" : "INVALID_TOKEN",
    payload: app ? { actorAppId: app.id } : {}, occurredAt: now.toISOString(),
  });
  if (!app) return { status: 401 as const };
  if (limited) return { status: 429 as const, headers: { "Retry-After": String(60 - now.getUTCSeconds()) } };
  if (!app.operations.includes(target.operation)) return { status: 403 as const };
  if (!allowed) return { status: 404 as const };
  return { status: 200 as const, principal: { appId: app.id, workspaceId: app.workspaceId } };
}

export async function authorizeBusinessApp(...args: Parameters<typeof checkBusinessAppAccess>) {
  const decision = await checkBusinessAppAccess(...args);
  return decision.status === 200 ? decision.principal : null;
}
