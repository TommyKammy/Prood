import {
  createAuditBackpressureGuard,
  type AuditBackpressureGuard, type RealtimeHub, type TransactionRepositories, type UnitOfWork,
} from "@prood/application";
import {
  OUTBOX_SCHEMA_VERSION, PUBLIC_ENTITY_PREFIXES, isValidEntityId,
  type AuditActorContext, type UserId, type WorkspaceId,
} from "@prood/domain";
import { McpToolExecutionError, type McpToolMetadata, type ProodMcpServerDeps } from "./types.js";

interface Scope {
  uow: UnitOfWork;
  realtimeHub: RealtimeHub;
  auditBackpressure?: AuditBackpressureGuard;
}

function auditUnavailable(): never {
  throw new McpToolExecutionError(503, "SERVICE_UNAVAILABLE", "error.mcpAuditUnavailable", {
    details: { message: "監査記録を確定できないため、結果を返せません。" },
  });
}

// Only inspect typed envelope identifiers. Never traverse rich text, custom values,
// search terms, or arbitrary caller-controlled documents.
function summarize(data: Record<string, unknown>, args: unknown) {
  const ids = new Set<string>();
  let resultCount = 0;
  const capture = (key: string, value: unknown) => {
    if ((key === "id" || key.endsWith("Id") || key === "taskRef" || key === "projectRef") && typeof value === "string"
        && PUBLIC_ENTITY_PREFIXES.some(prefix => isValidEntityId(prefix, value))) ids.add(value);
  };
  for (const [key, value] of Object.entries(data)) {
    if (Array.isArray(value)) {
      resultCount += value.length;
      // Include short lists of primary IDs for aliases, reorders and scoped reads.
      if (value.length <= 50) {
        for (const item of value) {
          if (item && typeof item === "object") capture("id", item.id);
          else if (key.endsWith("Ids")) capture("id", item);
        }
      }
    } else if (value && typeof value === "object") {
      for (const [field, id] of Object.entries(value)) capture(field, id);
    } else capture(key, value);
  }
  for (const [key, value] of Object.entries(args ?? {})) capture(key, value);
  const filters = ["workspaceId", "projectId", "projectRef", "taskRef", "query", "q", "status",
    "assigneeId", "includeArchived", "kind", "limit", "cursor", "filters", "userId"]
    .filter(key => args && Object.hasOwn(args, key));
  return { targetIds: [...ids], resultCount, filters };
}

export async function releaseToolResult(
  deps: ProodMcpServerDeps, meta: McpToolMetadata, actor: AuditActorContext, clientId: string,
  args: unknown, execute: (scope?: Scope) => Promise<string>,
): Promise<string> {
  async function record(repos: TransactionRepositories, text: string) {
    const data = JSON.parse(text);
    const userId = actor.userId ?? (meta.name === "whoami" ? data.userId as UserId : null);
    if (!userId) auditUnavailable();
    const summary = summarize(data, args);
    await repos.outbox.append({
      id: deps.idGenerator.next("out"), eventId: deps.idGenerator.next("evt"),
      schemaVersion: OUTBOX_SCHEMA_VERSION, workspaceId: null, projectId: null,
      eventType: "mcp.disclosure.authorized", action: meta.name, outcome: "succeeded",
      actorUserId: userId, actorType: "agent", channel: "mcp", targetType: meta.resource,
      targetId: summary.targetIds[0] ?? null, reasonCode: null,
      payload: { clientId, ...summary }, occurredAt: deps.clock.now().toISOString(),
    });
  }

  if (meta.riskLevel === "read") {
    const text = await execute();
    try {
      await deps.uow.run(repos => record(repos, text));
    } catch { auditUnavailable(); }
    return text;
  }

  // Bind each use case to this transaction only. Realtime notifications must
  // survive neither rollback nor a discarded retry attempt.
  let committing = false;
  const result = await deps.uow.run(async repos => {
    committing = false;
    const pending = new Set<WorkspaceId>();
    let aborted = false;
    const uow: UnitOfWork = {
      async run(fn) {
        // A caught idempotency race must discard that attempt's writes before
        // retrying, without discarding the final disclosure or its transaction.
        if (repos.withSavepoint) return repos.withSavepoint(() => fn(repos));
        try { return await fn(repos); }
        catch (error) { aborted = true; throw error; }
      },
      runReadOnly: fn => fn(repos),
    };
    const realtimeHub: RealtimeHub = {
      notify: id => { pending.add(id); },
      subscribe: () => { throw new Error("Cannot subscribe in a mutation"); },
    };
    const auditBackpressure = deps.auditBackpressure && createAuditBackpressureGuard({
      uow, clock: deps.clock, policy: deps.auditBackpressure.policy,
    });
    let text: string;
    try {
      text = await execute({ uow, realtimeHub, auditBackpressure });
    } catch (error) {
      // Preserve business denial audits. Thrown repository errors and explicit
      // rollback signals must always unwind the enclosing transaction.
      if (!aborted && error instanceof McpToolExecutionError) return { error };
      throw error;
    }
    if (aborted) auditUnavailable();
    try { await record(repos, text); } catch { auditUnavailable(); }
    committing = true;
    return { text, pending };
  }).catch(error => {
    if (committing) auditUnavailable();
    throw error;
  });
  if (result.error) throw result.error;
  for (const id of result.pending) deps.realtimeHub?.notify(id);
  return result.text;
}
