import {
  OUTBOX_SCHEMA_VERSION, evaluateReplayWindow, canonicalizeIdempotencyPayload, normalizeIdempotencyKey, parseTaskSource, type TaskSource,
  type BusinessAppId, type ProjectId, type TaskPublicId, type WorkspaceId,
} from "@prood/domain";
import { checkBusinessAppAccess, digest } from "./business-app-auth.js";
import type { TransactionRepositories, UnitOfWork } from "./persistence.js";
import type { IdGenerator } from "./id.js";

const retentionMs = 30 * 24 * 60 * 60_000;
export interface BusinessAppRequest {
  workspaceId?: WorkspaceId;
  projectId: ProjectId;
  operation: "task.create" | "task.source-state";
  idempotencyKey: string;
  // Untrusted external reference. Never passed to the authorization layer or handler.
  reportedRequesterId?: string;
  // The caller supplies the complete, validated operation payload, including any target ID.
  input: Record<string, unknown>;
}

export interface BusinessAppResult {
  id: TaskPublicId;
  version: number;
  state: string;
  result: string;
}
export type BusinessAppHandler = (repos: TransactionRepositories,
  principal: { appId: BusinessAppId; workspaceId: WorkspaceId }) => Promise<BusinessAppResult>;

// A late expiry must roll back the handler, including its success audit.
// Carry only the denial event into a separate transaction.
type AuditEvent = Parameters<TransactionRepositories["outbox"]["append"]>[0];
class ExpiredWrite extends Error {
  constructor(readonly denial: AuditEvent) { super("REPLAY_EXPIRED"); }
}

export async function businessWriteTransaction<T>(
  uow: UnitOfWork, write: (repos: TransactionRepositories) => Promise<T>,
) {
  try {
    return await uow.run(write);
  } catch (error) {
    if (!(error instanceof ExpiredWrite)) throw error;
    await uow.run(r => r.outbox.append(error.denial));
    return { status: 409, code: "REPLAY_EXPIRED" } as const;
  }
}

// The handler runs on the same transaction as the receipt. Throwing rolls both back.
export async function runBusinessAppWrite(
  repos: TransactionRepositories, ids: IdGenerator, now: Date, token: string,
  request: BusinessAppRequest, execute: BusinessAppHandler,
  policy?: import("@prood/domain").SourceUrlPolicy,
) {
  const { operation, projectId, input, reportedRequesterId } = request;
  const decision = await checkBusinessAppAccess(repos, token, now, { operation, projectId, ...(request.workspaceId ? { workspaceId: request.workspaceId } : {}) }, ids);
  if (decision.status !== 200) return decision;
  const { principal } = decision;
  const key = typeof request.idempotencyKey === "string" && normalizeIdempotencyKey(request.idempotencyKey);
  const { appId, workspaceId } = principal;
  function event(status: number, taskId?: TaskPublicId, replayed = false, reason?: string): AuditEvent {
    return {
      id: ids.next("out"), eventId: ids.next("evt"), schemaVersion: OUTBOX_SCHEMA_VERSION,
      workspaceId, projectId, actorUserId: null, actorType: "system", channel: "api",
      eventType: status === 200 ? "business_app.operation.succeeded" : "business_app.operation.denied",
      action: operation, outcome: status === 200 ? "succeeded" : "denied",
      targetType: taskId ? "task" : "project", targetId: taskId ?? projectId,
      reasonCode: reason ?? (status === 200 ? null : status === 409 ? "IDEMPOTENCY_CONFLICT"
        : status === 404 ? "NOT_FOUND" : "VALIDATION_ERROR"),
      payload: { actorAppId: appId, replayed }, occurredAt: now.toISOString(),
    };
  }
  const audit = (...args: Parameters<typeof event>) => repos.outbox.append(event(...args));
  if (!key || (reportedRequesterId !== undefined && (typeof reportedRequesterId !== "string" ||
    !/^[a-zA-Z0-9_.:-]{1,128}$/.test(reportedRequesterId)))) {
    await audit(400);
    return { status: 400 as const };
  }
  const versioned = /^p1\./i.test(key);
  const window = await repos.idempotency.replayWindow?.();
  const cutoff = window?.integrationCutoverMs;
  const scheduled = !versioned && cutoff != null;
  const clockMs = window && (versioned || scheduled)
    ? Math.max(window.dbNowMs, window.collectedThroughMs) : now.getTime();
  let expiresAt = clockMs + retentionMs;
  const expired = async () => {
    await audit(409, undefined, false, "REPLAY_EXPIRED");
    return { status: 409, code: "REPLAY_EXPIRED" } as const;
  };
  if (versioned) {
    if (!window) throw new Error("Missing integration replay policy");
    const verdict = evaluateReplayWindow(key, window, null);
    if (verdict.action === "reject") {
      if (verdict.code !== "INVALID_INPUT") return expired();
      await audit(400);
      return { status: 400 as const, field: "Idempotency-Key", code: "INVALID_FIELD" };
    }
    expiresAt = verdict.expiresAtMs;
  } else if (scheduled && clockMs >= cutoff + retentionMs) return expired();
  const verifyDeadline = async (end: number) => {
    if (!versioned && !scheduled) return;
    const current = await repos.idempotency.replayWindow?.();
    if (!current) throw new Error("Missing integration replay policy");
    if (Math.max(current.dbNowMs, current.collectedThroughMs) >= end ||
        (versioned && evaluateReplayWindow(key, current, null).action === "reject"))
      throw new ExpiredWrite(event(409, undefined, false, "REPLAY_EXPIRED"));
  };
  const requesterDigest = reportedRequesterId === undefined ? null : await digest(appId + ":" + reportedRequesterId);
  const keyDigest = await digest(key);
  const fingerprint = await digest(canonicalizeIdempotencyPayload({ projectId, input, requesterDigest }));
  const previous = await repos.businessApps.findReceipt(appId, operation, keyDigest,
    versioned || scheduled ? undefined : now.toISOString());
  if (!previous && scheduled && (clockMs >= cutoff ||
      await repos.businessApps.hasLegacyGuard(appId, operation, keyDigest))) return expired();
  if (previous) {
    const end = Date.parse(previous.expiresAt);
    if (!Number.isFinite(end) || clockMs >= end) return expired();
    if (previous.fingerprint !== fingerprint) {
      await audit(409);
      return { status: 409 as const };
    }
    const task = previous.taskId && await repos.tasks.findById(previous.taskId);
    if (!task || task.deletedAt || task.projectId !== projectId || task.workspaceId !== principal.workspaceId) {
      await audit(404);
      return { status: 404 as const };
    }
    await audit(200, task.id, true);
    await verifyDeadline(end);
    return { status: 200 as const, replayed: true, data: {
      id: task.id, version: previous.version, state: previous.state, result: previous.result,
    } };
  }
  let source: TaskSource | null = null;
  let existing: BusinessAppResult | undefined;
  if (operation === "task.create") {
    // The app lock acquired by checkBusinessAppAccess spans lookup, creation and receipt.
    const [registration] = await repos.businessApps.list(workspaceId, appId);
    source = registration ? parseTaskSource(input.source, registration, policy) : null;
    if (!source) {
      await audit(400);
      return { status: 400 as const };
    }
    const owner = await repos.businessApps.findOpenSource(source);
    if (owner) {
      const current = await repos.tasks.findById(owner, true);
      if (!current || current.deletedAt || current.projectId !== projectId || current.workspaceId !== workspaceId) {
        await audit(404);
        return { status: 404 as const };
      }
      existing = {
        id: current.id, version: current.version, result: "existing",
        state: current.triageState === "pending" || current.triageState === "snoozed" ? "triage" : "open",
      };
    }
  }
  const { id, version, state, result } = existing ?? await execute(repos, principal);
  const task = await repos.tasks.findById(id, true);
  if (!task || task.deletedAt || task.projectId !== projectId || task.workspaceId !== principal.workspaceId)
    throw new Error("Business app result is outside the authorized project");
  if (task.version !== version) throw new Error("Business app result version does not match the persisted task");
  if (source && !existing) await repos.businessApps.attachSource(task.id, source);
  await repos.businessApps.recordReceipt({
    appId, operation, keyDigest, fingerprint, requesterDigest, taskId: id, version, state, result,
    format: versioned ? "p1" : "legacy", acceptedAt: new Date(clockMs).toISOString(),
    ...(scheduled && { guardUntil: new Date(cutoff).toISOString() }),
    expiresAt: new Date(expiresAt).toISOString(),
  });
  await audit(200, id);
  await verifyDeadline(scheduled ? cutoff : expiresAt);
  return { status: 200 as const, replayed: false, data: { id, version, state, result } };
}
