import {
  CONTRACT_VERSION,
  type ApiErrorCode,
  type DbDriverKind,
  type RealtimeChangeEventDto,
  type RealtimeChangeKind,
} from "@prood/contracts";
import {
  canReadProject,
  isValidEntityId,
  OUTBOX_SCHEMA_VERSION,
  type AuditActorContext,
  type InboxItemId,
  type NoteId,
  type ProjectId,
  type ProjectMessageId,
  type ProjectMessageReplyId,
  type TaskApprovalId,
  type TaskCommentId,
  type TaskDependencyId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { AuthorizationEvaluatorPort } from "./authz-port.js";
import type { IdGenerator } from "./id.js";
import type { Clock } from "./index.js";
import type {
  ProjectRecord,
  RealtimeSnapshotState,
  TransactionRepositories,
  UnitOfWork,
} from "./persistence.js";
import {
  advanceRealtimeCursor,
  buildInitialCursor,
  encodeRealtimeCursor,
  isCursorExpired,
  MAX_PENDING_XIPS,
  parseRealtimeCursor,
  stepRealtimeCursorForEvent,
  type ParsedRealtimeCursor,
} from "./realtime-cursor.js";
import {
  evaluateProjectAuthzInTx,
  hydrateTasksCustomFieldsInTx,
  resolveActorProjectRole,
  resolveAssigneeDisplayNames,
  resolveTaskEffectiveProject,
  toTaskDto,
} from "./work-helpers.js";

const DEFAULT_POLL_LIMIT = 100;

export const REALTIME_EVENT_TYPES = new Set<string>([
  "task.created",
  "task.updated",
  "task.started",
  "task.moved",
  "task.deleted",
  "task.bulk_updated",
  "task.bulk_deleted",
  "project.created",
  "project.updated",
  "project.archived",
  "project.restored",
  "project.deleted",
  "project.dev_enabled",
  "project.dev_settings.updated",
  "project.status.created",
  "project.status.updated",
  "project.status.deleted",
  "project.member.updated",
  "project.view_tab.created",
  "project.view_tab.updated",
  "project.view_tab.reordered",
  "project.view_tab.deleted",
  "project.placements.changed",
  "project.section.created",
  "project.section.updated",
  "project.section.reordered",
  "project.section.deleted",
  "project.custom_field.created",
  "project.custom_field.updated",
  "project.custom_field.reordered",
  "project.custom_field.deleted",
  "project.custom_field.restored",
  "task.custom_fields.updated",
  "workspace.member.updated",
  "workspace.settings.updated",
  "ai.settings.updated",
  "note.created",
  "note.updated",
  "note.deleted",
  "task.dependency.created",
  "task.dependency.deleted",
  "task.comment.created",
  "task.comment.updated",
  "task.comment.deleted",
  "task.approval.requested",
  "task.approval.decided",
  "task.approval.cancelled",
  "task.followers.updated",
  "task.reaction.updated",
  "task.comment.reaction.updated",
  "inbox.created",
  "inbox.updated",
  "task.restored",
  "task.purged",
  "note.restored",
  "note.purged",
  "task_recurrence.upserted",
  "task_recurrence.deleted",
  "task_recurrence.triggered",
  "task.csv_imported",
  "task_template.created",
  "task_template.updated",
  "task_template.deleted",
  "project_template.created",
  "project_template.updated",
  "project_template.deleted",
  "portfolio.created",
  "portfolio.updated",
  "portfolio.deleted",
  "portfolio.projects.updated",
  "user_capacity.updated",
  "project.cycle.created",
  "project.cycle.updated",
  "project.cycle.completed",
  "project.cycle.deleted",
  "task.triage.decided",
  "project.github_webhook.updated",
  "project.github_webhook.deleted",
  "github.webhook.processed",
  "project.message.created",
  "project.message.updated",
  "project.message.deleted",
  "project.message.reply.created",
  "project.message.reply.updated",
  "project.message.reply.deleted",
  "project.message.reaction.added",
  "project.message.reaction.removed",
]);

/**
 * In-process post-commit notification hub to wake SSE subscribers cleanly.
 */
export interface RealtimeHub {
  subscribe(workspaceId: WorkspaceId, listener: () => void): () => void;
  notify(workspaceId: WorkspaceId): void;
}

/**
 * Creates a pure-JS post-commit notification hub with zero Node builtins.
 */
export function createRealtimeHub(): RealtimeHub {
  const listenersByWorkspace = new Map<WorkspaceId, Set<() => void>>();

  return {
    subscribe(workspaceId: WorkspaceId, listener: () => void): () => void {
      let set = listenersByWorkspace.get(workspaceId);
      if (!set) {
        set = new Set();
        listenersByWorkspace.set(workspaceId, set);
      }
      set.add(listener);
      return () => {
        const current = listenersByWorkspace.get(workspaceId);
        if (!current) {
          return;
        }
        current.delete(listener);
        if (current.size === 0) {
          listenersByWorkspace.delete(workspaceId);
        }
      };
    },

    notify(workspaceId: WorkspaceId): void {
      const set = listenersByWorkspace.get(workspaceId);
      if (!set) {
        return;
      }
      for (const listener of Array.from(set)) {
        try {
          listener();
        } catch {
          // Listener cleanup should never disrupt other subscribers
        }
      }
    },
  };
}

export interface RealtimeUseCaseDeps {
  uow: UnitOfWork;
  clock: Clock;
  idGenerator: IdGenerator;
  retentionMs?: number;
  maxEvents?: number;
  authzEvaluator?: AuthorizationEvaluatorPort;
}

export type OpenSubscriptionResult =
  | {
      ok: false;
      status: 403 | 404;
      code: ApiErrorCode;
      messageKey: string;
    }
  | {
      ok: true;
      mode: "ready" | "resume";
      cursor: string;
      parsedCursor: ParsedRealtimeCursor;
    }
  | {
      ok: true;
      mode: "resync";
      reason: "cursor_expired" | "cursor_invalid";
      cursor: string;
      parsedCursor: ParsedRealtimeCursor;
    };

export type PollSubscriptionResult =
  | { status: "revoked" }
  | {
      status: "resync";
      reason: "cursor_expired";
      cursor: string;
      parsedCursor: ParsedRealtimeCursor;
    }
  | {
      status: "ok";
      items: RealtimeChangeEventDto[];
      itemCursors: ParsedRealtimeCursor[];
      nextCursor: ParsedRealtimeCursor;
      nextCursorEncoded: string;
      hasMore: boolean;
    };

export interface FinalizeRealtimeRestoreResult {
  driver: DbDriverKind;
  epoch: string;
  prunedThroughSeq: number;
  finalizedAt: string;
}

export type PostgresTxidGuardMode = "refuse" | "auto-finalize";

export interface PostgresTxidGuardResult {
  ok: boolean;
  driver: DbDriverKind;
  maxTxid: string;
  xmax: string;
  action: "none" | "refused" | "finalized";
  epoch?: string;
}

/**
 * Application use cases for authorized cursor-based SSE subscriptions, commit-order
 * safe polling, live re-authorization, and retention pruning.
 */
export function createRealtimeUseCases(deps: RealtimeUseCaseDeps) {
  function buildPruneInput() {
    const now = deps.clock.now();
    const beforeCreatedAt =
      deps.retentionMs !== undefined && Number.isFinite(deps.retentionMs) && deps.retentionMs > 0
        ? new Date(now.getTime() - deps.retentionMs).toISOString()
        : undefined;
    const keepLast =
      deps.maxEvents !== undefined && Number.isFinite(deps.maxEvents) && deps.maxEvents >= 0
        ? Math.trunc(deps.maxEvents)
        : undefined;
    return {
      beforeCreatedAt,
      keepLast,
      nowIso: now.toISOString(),
    };
  }

  function hasInlinePrune(): boolean {
    return deps.retentionMs !== undefined || deps.maxEvents !== undefined;
  }

  function runReadOrWrite<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    if (hasInlinePrune()) {
      return deps.uow.run(fn);
    }
    if (deps.uow.runReadOnly) {
      return deps.uow.runReadOnly(fn);
    }
    return deps.uow.run(fn);
  }

  async function recordSubscribeDenial(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId | null,
    projectId: ProjectId | null,
    actor: AuditActorContext,
    targetType: "workspace" | "project",
    targetId: string,
    reasonCode: "FORBIDDEN" | "ACCESSKIT_DUAL_DENY",
  ): Promise<void> {
    const nowIso = deps.clock.now().toISOString();
    await repos.outbox.append({
      id: deps.idGenerator.next("out"),
      eventId: deps.idGenerator.next("evt"),
      schemaVersion: OUTBOX_SCHEMA_VERSION,
      workspaceId,
      projectId,
      eventType: "realtime.subscribe.denied",
      action: "realtime.subscribe",
      outcome: "denied",
      actorUserId: actor.userId,
      actorType: actor.actorType,
      channel: actor.channel,
      targetType,
      targetId,
      reasonCode,
      payload: {
        schemaVersion: OUTBOX_SCHEMA_VERSION,
        ...(workspaceId ? { workspaceId } : {}),
        ...(projectId ? { projectId } : {}),
        ...(actor.userId ? { actorUserId: actor.userId } : {}),
      },
      occurredAt: nowIso,
    });
  }

  async function finalizeRestoreInternal(): Promise<FinalizeRealtimeRestoreResult> {
    const nowIso = deps.clock.now().toISOString();
    const epoch = deps.idGenerator.next("epc");
    let driver: DbDriverKind = "sqlite";
    await deps.uow.run(async (repos) => {
      driver = repos.driver ?? "sqlite";
      if (repos.realtimeEvents.finalizeRestore) {
        await repos.realtimeEvents.finalizeRestore(epoch, nowIso);
      } else {
        await repos.realtimeEvents.rotateEpoch(epoch, nowIso);
      }
    });
    return {
      driver,
      epoch,
      prunedThroughSeq: 0,
      finalizedAt: nowIso,
    };
  }

  return {
    async openSubscription(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      options: { projectId?: ProjectId | null; cursor?: string | null } = {},
    ): Promise<OpenSubscriptionResult> {
      const requestedProjectId = options.projectId ?? null;
      const inlinePrune = hasInlinePrune();
      const runRead = <T>(
        fn: (repos: TransactionRepositories) => Promise<T>,
      ): Promise<T> =>
        deps.uow.runReadOnly ? deps.uow.runReadOnly(fn) : deps.uow.run(fn);

      type DenialRecord = {
        workspaceId: WorkspaceId | null;
        projectId: ProjectId | null;
        targetType: "workspace" | "project";
        targetId: string;
        reasonCode?: "FORBIDDEN" | "ACCESSKIT_DUAL_DENY";
      };
      const inspected = await runRead(
        async (
          repos,
        ): Promise<
          | {
              kind: "denied";
              status: 403 | 404;
              code: ApiErrorCode;
              messageKey: string;
              denial: DenialRecord | null;
            }
          | { kind: "ok" }
        > => {
          if (actor.userId) {
            const actorUser = await repos.users.findById(actor.userId);
            if (!actorUser || actorUser.disabledAt != null) {
              return {
                kind: "denied",
                status: 403,
                code: "FORBIDDEN",
                messageKey: "error.forbidden",
                denial: {
                  workspaceId: null,
                  projectId: null,
                  targetType: "workspace",
                  targetId: workspaceId,
                },
              };
            }
          }
          const wsMembership = actor.userId
            ? await repos.memberships.findByWorkspaceAndUser(
                workspaceId,
                actor.userId,
              )
            : null;
          if (!wsMembership) {
            return {
              kind: "denied",
              status: 403,
              code: "FORBIDDEN",
              messageKey: "error.forbidden",
              denial: {
                workspaceId: null,
                projectId: null,
                targetType: "workspace",
                targetId: workspaceId,
              },
            };
          }

          if (requestedProjectId) {
            const project = await repos.projects.findById(requestedProjectId);
            if (!project || project.workspaceId !== workspaceId) {
              return {
                kind: "denied",
                status: 404,
                code: "NOT_FOUND",
                messageKey: "error.notFound",
                denial: null,
              };
            }
            const role = await resolveActorProjectRole(
              repos,
              actor.userId,
              project,
            );
            const readAuthz = await evaluateProjectAuthzInTx({
              evaluator: deps.authzEvaluator,
              repos,
              actor,
              project,
              resourceType: "project",
              resourceId: project.id,
              resourceVersion: project.version,
              action: "read",
              legacyAllowed: canReadProject(role),
              entryPoint: "sse",
            });
            if (!readAuthz.allowed) {
              return {
                kind: "denied",
                status: 404,
                code: "NOT_FOUND",
                messageKey: "error.notFound",
                denial: {
                  workspaceId,
                  projectId: project.id,
                  targetType: "project",
                  targetId: project.id,
                  reasonCode: readAuthz.deniedByDualEnforcement
                    ? ("ACCESSKIT_DUAL_DENY" as const)
                    : ("FORBIDDEN" as const),
                },
              };
            }
          }
          return { kind: "ok" };
        },
      );

      if (inspected.kind === "denied") {
        if (inspected.denial) {
          const denial = inspected.denial;
          await deps.uow.run((repos) =>
            recordSubscribeDenial(
              repos,
              denial.workspaceId,
              denial.projectId,
              actor,
              denial.targetType,
              denial.targetId,
              denial.reasonCode ?? "FORBIDDEN",
            ),
          );
        }
        return {
          ok: false,
          status: inspected.status,
          code: inspected.code,
          messageKey: inspected.messageKey,
        };
      }

      const readSnapshot = async (repos: TransactionRepositories) => {
        if (inlinePrune) {
          const pruneInput = buildPruneInput();
          if (
            pruneInput.beforeCreatedAt !== undefined ||
            pruneInput.keepLast !== undefined
          ) {
            await repos.realtimeEvents.prune(pruneInput);
          }
        }
        return repos.realtimeEvents.readSnapshotState(workspaceId);
      };
      const snapshot = inlinePrune
        ? await deps.uow.run(readSnapshot)
        : await runRead(readSnapshot);
      const freshCursor = buildInitialCursor(workspaceId, snapshot);
      const freshEncoded = encodeRealtimeCursor(freshCursor);

      if (!options.cursor || options.cursor.trim() === "") {
        return {
          ok: true,
          mode: "ready",
          cursor: freshEncoded,
          parsedCursor: freshCursor,
        };
      }

      const parsed = parseRealtimeCursor(options.cursor, snapshot.driver, workspaceId);
      if (!parsed) {
        return {
          ok: true,
          mode: "resync",
          reason: "cursor_invalid",
          cursor: freshEncoded,
          parsedCursor: freshCursor,
        };
      }

      if (isCursorExpired(parsed, snapshot)) {
        return {
          ok: true,
          mode: "resync",
          reason: "cursor_expired",
          cursor: freshEncoded,
          parsedCursor: freshCursor,
        };
      }

      return {
        ok: true,
        mode: "resume",
        cursor: encodeRealtimeCursor(parsed),
        parsedCursor: parsed,
      };
    },

    async pollSubscription(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      parsedCursor: ParsedRealtimeCursor,
      options: { projectId?: ProjectId | null; limit?: number } = {},
    ): Promise<PollSubscriptionResult> {
      const requestedProjectId = options.projectId ?? null;
      const limit = Math.max(1, Math.min(200, Math.trunc(options.limit ?? DEFAULT_POLL_LIMIT)));

      return runReadOrWrite(async (repos) => {
        if (actor.userId) {
          const actorUser = await repos.users.findById(actor.userId);
          if (!actorUser || actorUser.disabledAt != null) {
            return { status: "revoked" };
          }
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(workspaceId, actor.userId)
          : null;
        if (!wsMembership) {
          return { status: "revoked" };
        }

        const projectAccessCache = new Map<
          ProjectId,
          { project: ProjectRecord | null; readable: boolean }
        >();
        async function getProjectAccess(
          projectId: ProjectId | null,
        ): Promise<{ project: ProjectRecord | null; readable: boolean }> {
          if (!projectId) {
            return { project: null, readable: false };
          }
          const cached = projectAccessCache.get(projectId);
          if (cached) {
            return cached;
          }
          const project = await repos.projects.findById(projectId);
          if (!project || project.workspaceId !== workspaceId) {
            const miss = { project: null, readable: false };
            projectAccessCache.set(projectId, miss);
            return miss;
          }
          const role = await resolveActorProjectRole(repos, actor.userId, project);
          const authz = await evaluateProjectAuthzInTx({
            evaluator: deps.authzEvaluator,
            repos,
            actor,
            project,
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "read",
            legacyAllowed: canReadProject(role),
            entryPoint: "sse",
          });
          const entry = { project, readable: authz.allowed };
          projectAccessCache.set(projectId, entry);
          return entry;
        }

        async function canReadTaskInProject(
          project: ProjectRecord,
          task: { id: TaskPublicId; version: number },
          legacyAllowed: boolean,
        ): Promise<boolean> {
          const taskAuthz = await evaluateProjectAuthzInTx({
            evaluator: deps.authzEvaluator,
            repos,
            actor,
            project,
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed,
            entryPoint: "sse",
          });
          return taskAuthz.allowed;
        }

        if (requestedProjectId) {
          const scopedAccess = await getProjectAccess(requestedProjectId);
          if (!scopedAccess.readable) {
            return { status: "revoked" };
          }
        }

        if (hasInlinePrune()) {
          const pruneInput = buildPruneInput();
          if (
            pruneInput.beforeCreatedAt !== undefined ||
            pruneInput.keepLast !== undefined
          ) {
            await repos.realtimeEvents.prune(pruneInput);
          }
        }

        const resyncFromSnapshot = (snapshot: RealtimeSnapshotState) => {
          const fresh = buildInitialCursor(workspaceId, snapshot);
          return {
            status: "resync" as const,
            reason: "cursor_expired" as const,
            cursor: encodeRealtimeCursor(fresh),
            parsedCursor: fresh,
          };
        };

        const head =
          parsedCursor.driver === "sqlite" && repos.realtimeEvents.readHeadState
            ? await repos.realtimeEvents.readHeadState(workspaceId)
            : null;

        if (head && head.driver === "sqlite") {
          const horizonSeq = Math.max(
            head.maxSeq,
            head.retention.prunedThroughSeq,
          );
          const epochMismatch =
            !parsedCursor.epoch ||
            parsedCursor.epoch !== head.retention.epoch;
          const seqRewound = parsedCursor.watermarkSeq > horizonSeq || horizonSeq < 0;
          const pruned =
            head.retention.prunedThroughSeq > 0 &&
            parsedCursor.watermarkSeq < head.retention.prunedThroughSeq;
          if (epochMismatch || seqRewound || pruned) {
            return resyncFromSnapshot({
              driver: "sqlite",
              xmin: "0",
              xmax: "0",
              maxSeq: horizonSeq,
              activeXips: [],
              retention: head.retention,
            });
          }
          if (parsedCursor.watermarkSeq === head.maxSeq) {
            // The MAX(seq) head probe proves there is nothing new to read.
            return {
              status: "ok",
              items: [],
              itemCursors: [],
              nextCursor: parsedCursor,
              nextCursorEncoded: encodeRealtimeCursor(parsedCursor),
              hasMore: false,
            };
          }
        }

        const { snapshot, events } = await repos.realtimeEvents.listAfterPosition({
          workspaceId,
          watermarkTxid: parsedCursor.watermarkTxid.toString(),
          watermarkSeq: parsedCursor.watermarkSeq,
          pendingTxids: parsedCursor.pending.map((entry) => ({
            txid: entry.txid.toString(),
            afterSeq: entry.afterSeq,
          })),
          limit,
        });

        if (
          snapshot.driver === "postgres" &&
          snapshot.pgMaxTxid !== undefined &&
          snapshot.pgMaxTxid !== "0" &&
          BigInt(snapshot.pgMaxTxid) >= BigInt(snapshot.xmax)
        ) {
          // The single listAfterPosition CTE observed MAX(txid) at or beyond the
          // snapshot xmax. An unrestored/downgraded txid horizon would silently
          // skip commits, so force a safe full resync instead of trusting the
          // cursor. No separate head probe is needed on PostgreSQL.
          return resyncFromSnapshot(snapshot);
        }

        if (isCursorExpired(parsedCursor, snapshot)) {
          return resyncFromSnapshot(snapshot);
        }

        const items: RealtimeChangeEventDto[] = [];
        const itemCursors: ParsedRealtimeCursor[] = [];
        const emitItem = (
          item: RealtimeChangeEventDto,
          cursorState: ParsedRealtimeCursor,
        ) => {
          items.push(item);
          itemCursors.push(cursorState);
        };
        let runningCursor = parsedCursor;

        for (const ev of events) {
          const prevCursor = runningCursor;
          runningCursor = stepRealtimeCursorForEvent(runningCursor, ev, snapshot);
          if (runningCursor.pending.length > MAX_PENDING_XIPS) {
            const fresh = buildInitialCursor(workspaceId, snapshot);
            return {
              status: "resync",
              reason: "cursor_expired",
              cursor: encodeRealtimeCursor(fresh),
              parsedCursor: fresh,
            };
          }
          const itemCursor = encodeRealtimeCursor(runningCursor);

          if (
            ev.eventType === "workspace.settings.updated" ||
            ev.eventType === "ai.settings.updated" ||
            ev.eventType === "workspace.member.updated" ||
            ev.eventType === "portfolio.created" ||
            ev.eventType === "portfolio.updated" ||
            ev.eventType === "portfolio.deleted" ||
            ev.eventType === "portfolio.projects.updated" ||
            ev.eventType === "user_capacity.updated"
          ) {
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: null,
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (
            ev.eventType === "project.created" ||
            ev.eventType === "project.updated" ||
            ev.eventType === "project.archived" ||
            ev.eventType === "project.restored" ||
            ev.eventType === "project.deleted" ||
            ev.eventType === "project.dev_enabled" ||
            ev.eventType === "project.dev_settings.updated" ||
            ev.eventType === "project.status.created" ||
            ev.eventType === "project.status.updated" ||
            ev.eventType === "project.status.deleted" ||
            ev.eventType === "project.member.updated" ||
            ev.eventType === "project.view_tab.created" ||
            ev.eventType === "project.view_tab.updated" ||
            ev.eventType === "project.view_tab.reordered" ||
            ev.eventType === "project.view_tab.deleted" ||
            ev.eventType === "project.placements.changed" ||
            ev.eventType === "project.section.created" ||
            ev.eventType === "project.section.updated" ||
            ev.eventType === "project.section.reordered" ||
            ev.eventType === "project.section.deleted" ||
            ev.eventType === "project.custom_field.created" ||
            ev.eventType === "project.custom_field.updated" ||
            ev.eventType === "project.custom_field.reordered" ||
            ev.eventType === "project.custom_field.deleted" ||
            ev.eventType === "project.custom_field.restored" ||
            ev.eventType === "project.cycle.created" ||
            ev.eventType === "project.cycle.updated" ||
            ev.eventType === "project.cycle.completed" ||
            ev.eventType === "project.cycle.deleted" ||
            ev.eventType === "project.github_webhook.updated" ||
            ev.eventType === "project.github_webhook.deleted"
          ) {
            const isLifecycleEvent =
              ev.eventType === "project.updated" ||
              ev.eventType === "project.archived" ||
              ev.eventType === "project.restored" ||
              ev.eventType === "project.deleted";
            let access = await getProjectAccess(ev.projectId);
            if (!access.readable && isLifecycleEvent && ev.projectId) {
              const lifecycleProject = await repos.projects.findByIdIncludingLifecycle(
                ev.projectId,
              );
              if (lifecycleProject && lifecycleProject.workspaceId === workspaceId) {
                const role = await resolveActorProjectRole(
                  repos,
                  actor.userId,
                  lifecycleProject,
                );
                access = {
                  project: lifecycleProject,
                  readable: canReadProject(role),
                };
              }
            }
            const isVisibilityRevocation =
              ev.eventType === "project.updated" &&
              !requestedProjectId &&
              actor.userId !== null &&
              ev.payload.visibility === "private" &&
              Array.isArray(ev.payload.changes) &&
              ev.payload.changes.includes("visibility");
            const isMemberRevocation =
              ev.eventType === "project.member.updated" &&
              !requestedProjectId &&
              actor.userId !== null &&
              ev.targetType === "user" &&
              ev.targetId === actor.userId;
            if (!access.readable || !access.project) {
              if (isMemberRevocation || isVisibilityRevocation) {
                emitItem(
                  {
                    contractVersion: CONTRACT_VERSION,
                    type: "change",
                    eventId: ev.eventId,
                    eventType: ev.eventType as RealtimeChangeKind,
                    workspaceId,
                    projectId: null,
                    occurredAt: ev.occurredAt,
                    cursor: itemCursor,
                  },
                  runningCursor,
                );
              }
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            const tabVersion =
              typeof ev.payload.tabVersion === "number"
                ? ev.payload.tabVersion
                : typeof ev.payload.sectionVersion === "number"
                  ? ev.payload.sectionVersion
                  : undefined;
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: access.project.id,
                ...(tabVersion !== undefined ? { version: tabVersion } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (
            ev.eventType === "note.created" ||
            ev.eventType === "note.updated" ||
            ev.eventType === "note.deleted"
          ) {
            let authorizedProjectId: ProjectId | null = null;
            if (ev.projectId !== null) {
              const access = await getProjectAccess(ev.projectId);
              if (!access.readable || !access.project) {
                continue;
              }
              if (requestedProjectId && access.project.id !== requestedProjectId) {
                continue;
              }
              authorizedProjectId = access.project.id;
            } else if (requestedProjectId) {
              continue;
            }

            const noteId =
              ev.targetId && isValidEntityId("not", ev.targetId)
                ? (ev.targetId as NoteId)
                : undefined;
            const noteVersion =
              typeof ev.payload.version === "number"
                ? ev.payload.version
                : undefined;
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: authorizedProjectId,
                ...(noteId ? { noteId } : {}),
                ...(noteVersion !== undefined ? { version: noteVersion } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (
            ev.eventType === "task.comment.created" ||
            ev.eventType === "task.comment.updated" ||
            ev.eventType === "task.comment.deleted" ||
            ev.eventType === "task.approval.requested" ||
            ev.eventType === "task.approval.decided" ||
            ev.eventType === "task.approval.cancelled" ||
            ev.eventType === "task.followers.updated" ||
            ev.eventType === "task.reaction.updated" ||
            ev.eventType === "task.comment.reaction.updated"
          ) {
            const access = await getProjectAccess(ev.projectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            const taskId =
              typeof ev.payload.taskId === "string" &&
              isValidEntityId("tsk", ev.payload.taskId)
                ? (ev.payload.taskId as TaskPublicId)
                : undefined;
            let authorizedProjectId = access.project.id;
            if (
              (ev.eventType === "task.followers.updated" ||
                ev.eventType === "task.reaction.updated" ||
                ev.eventType === "task.comment.reaction.updated") &&
              taskId
            ) {
              const liveTask = await repos.tasks.findById(taskId);
              if (!liveTask || liveTask.workspaceId !== workspaceId || liveTask.deletedAt !== null) {
                continue;
              }
              const effective = await resolveTaskEffectiveProject(repos, liveTask);
              if (!effective || effective.project.workspaceId !== workspaceId) {
                continue;
              }
              const liveAccess = await getProjectAccess(effective.project.id);
              const taskReadable =
                liveAccess.readable &&
                (await canReadTaskInProject(
                  effective.project,
                  liveTask,
                  liveAccess.readable,
                ));
              if (!taskReadable || !liveAccess.project) {
                continue;
              }
              if (requestedProjectId && liveAccess.project.id !== requestedProjectId) {
                continue;
              }
              authorizedProjectId = liveAccess.project.id;
            }
            const isComment = ev.eventType.startsWith("task.comment.");
            const rawCommentId =
              typeof ev.payload.commentId === "string"
                ? ev.payload.commentId
                : ev.targetType === "comment"
                  ? ev.targetId
                  : null;
            const commentId =
              isComment &&
              rawCommentId !== null &&
              isValidEntityId("cmt", rawCommentId)
                ? (rawCommentId as TaskCommentId)
                : undefined;
            const rawApprovalId =
              typeof ev.payload.approvalId === "string"
                ? ev.payload.approvalId
                : ev.targetType === "approval"
                  ? ev.targetId
                  : null;
            const approvalId =
              !isComment &&
              rawApprovalId !== null &&
              isValidEntityId("apr", rawApprovalId)
                ? (rawApprovalId as TaskApprovalId)
                : undefined;
            const version =
              typeof ev.payload.commentVersion === "number"
                ? ev.payload.commentVersion
                : typeof ev.payload.approvalVersion === "number"
                  ? ev.payload.approvalVersion
                  : undefined;
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: authorizedProjectId,
                ...(taskId ? { taskId } : {}),
                ...(commentId ? { commentId } : {}),
                ...(approvalId ? { approvalId } : {}),
                ...(version !== undefined ? { version } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (
            ev.eventType === "task_recurrence.upserted" ||
            ev.eventType === "task_recurrence.deleted" ||
            ev.eventType === "task_recurrence.triggered"
          ) {
            const rawTaskId =
              ev.eventType === "task_recurrence.triggered"
                ? ev.payload.sourceTaskId
                : typeof ev.payload.taskId === "string"
                  ? ev.payload.taskId
                  : ev.targetType === "task"
                    ? ev.targetId
                    : null;
            const taskId =
              typeof rawTaskId === "string" && isValidEntityId("tsk", rawTaskId)
                ? (rawTaskId as TaskPublicId)
                : undefined;

            let targetProjectId: ProjectId | null = ev.projectId;
            if (taskId) {
              const task =
                (await repos.tasks.findById(taskId)) ??
                (await repos.tasks.findByIdIncludingDeleted(taskId));
              if (!task || task.workspaceId !== workspaceId) {
                continue;
              }
              const effective = await resolveTaskEffectiveProject(repos, task);
              if (!effective) {
                continue;
              }
              targetProjectId = effective.project.id;
            }
            const access = await getProjectAccess(targetProjectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: access.project.id,
                ...(taskId ? { taskId } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (
            ev.eventType === "project_template.created" ||
            ev.eventType === "project_template.updated" ||
            ev.eventType === "project_template.deleted"
          ) {
            if (!requestedProjectId) {
              emitItem(
                {
                  contractVersion: CONTRACT_VERSION,
                  type: "change",
                  eventId: ev.eventId,
                  eventType: ev.eventType as RealtimeChangeKind,
                  workspaceId,
                  projectId: null,
                  occurredAt: ev.occurredAt,
                  cursor: itemCursor,
                },
                runningCursor,
              );
            }
            continue;
          }

          if (
            ev.eventType === "task_template.created" ||
            ev.eventType === "task_template.updated" ||
            ev.eventType === "task_template.deleted"
          ) {
            let authorizedProjectId: ProjectId | null = null;
            if (ev.projectId !== null) {
              const access = await getProjectAccess(ev.projectId);
              if (!access.readable || !access.project) {
                continue;
              }
              if (
                requestedProjectId &&
                access.project.id !== requestedProjectId
              ) {
                continue;
              }
              authorizedProjectId = access.project.id;
            }
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: authorizedProjectId,
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (ev.eventType === "task.csv_imported") {
            const access = await getProjectAccess(ev.projectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: "task.csv_imported",
                workspaceId,
                projectId: access.project.id,
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (ev.eventType === "github.webhook.processed") {
            const access = await getProjectAccess(ev.projectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: "github.webhook.processed",
                workspaceId,
                projectId: access.project.id,
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (ev.eventType === "task.triage.decided") {
            if (!ev.targetId || !isValidEntityId("tsk", ev.targetId)) {
              continue;
            }
            const taskId = ev.targetId as TaskPublicId;
            const task = await repos.tasks.findById(taskId);
            if (!task || task.workspaceId !== workspaceId) {
              continue;
            }
            const effective = await resolveTaskEffectiveProject(repos, task);
            if (!effective || effective.project.workspaceId !== workspaceId) {
              continue;
            }
            const access = await getProjectAccess(effective.project.id);
            const taskReadable =
              access.readable &&
              (await canReadTaskInProject(
                effective.project,
                task,
                access.readable,
              ));
            if (!taskReadable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: "task.triage.decided",
                workspaceId,
                projectId: access.project.id,
                taskId: task.id,
                version: task.version,
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (
            ev.eventType === "project.message.created" ||
            ev.eventType === "project.message.updated" ||
            ev.eventType === "project.message.deleted" ||
            ev.eventType === "project.message.reply.created" ||
            ev.eventType === "project.message.reply.updated" ||
            ev.eventType === "project.message.reply.deleted" ||
            ev.eventType === "project.message.reaction.added" ||
            ev.eventType === "project.message.reaction.removed"
          ) {
            const access = await getProjectAccess(ev.projectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            const rawMessageId =
              typeof ev.payload.messageId === "string"
                ? ev.payload.messageId
                : ev.targetType === "project_message"
                  ? ev.targetId
                  : null;
            const messageId =
              rawMessageId !== null && isValidEntityId("msg", rawMessageId)
                ? (rawMessageId as ProjectMessageId)
                : undefined;
            const rawReplyId =
              typeof ev.payload.replyId === "string"
                ? ev.payload.replyId
                : null;
            const replyId =
              rawReplyId !== null && isValidEntityId("mry", rawReplyId)
                ? (rawReplyId as ProjectMessageReplyId)
                : undefined;
            const version =
              typeof ev.payload.version === "number" ? ev.payload.version : undefined;
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: access.project.id,
                ...(messageId ? { messageId } : {}),
                ...(replyId ? { replyId } : {}),
                ...(version !== undefined ? { version } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (
            ev.eventType === "inbox.created" ||
            ev.eventType === "inbox.updated"
          ) {
            const recipientUserId = ev.payload.recipientUserId;
            // Inbox events are private to their recipient. Never emit them to
            // another user, even if the event belongs to a readable project.
            if (
              typeof recipientUserId !== "string" ||
              actor.userId === null ||
              recipientUserId !== actor.userId
            ) {
              continue;
            }
            const inboxItemId =
              ev.targetId && isValidEntityId("ibx", ev.targetId)
                ? (ev.targetId as InboxItemId)
                : undefined;
            const taskId =
              typeof ev.payload.taskId === "string" &&
              isValidEntityId("tsk", ev.payload.taskId)
                ? (ev.payload.taskId as TaskPublicId)
                : undefined;
            // A replayed notification may refer to a task that has since
            // moved to a private project or been deleted.
            let authorizedProjectId = ev.projectId;
            if (taskId) {
              const task = await repos.tasks.findById(taskId);
              if (!task || task.workspaceId !== workspaceId) continue;
              const effective = await resolveTaskEffectiveProject(repos, task);
              if (!effective || effective.project.workspaceId !== workspaceId) continue;
              const access = await getProjectAccess(effective.project.id);
              if (!access.readable || !(await canReadTaskInProject(effective.project, task, access.readable))) {
                continue;
              }
              authorizedProjectId = effective.project.id;
            } else if (ev.projectId !== null && !(await getProjectAccess(ev.projectId)).readable) {
              continue;
            }
            if (requestedProjectId && authorizedProjectId !== requestedProjectId) continue;
            const commentId =
              typeof ev.payload.commentId === "string" &&
              isValidEntityId("cmt", ev.payload.commentId)
                ? (ev.payload.commentId as TaskCommentId)
                : undefined;
            const approvalId =
              typeof ev.payload.approvalId === "string" &&
              isValidEntityId("apr", ev.payload.approvalId)
                ? (ev.payload.approvalId as TaskApprovalId)
                : undefined;
            const messageId =
              typeof ev.payload.messageId === "string" &&
              isValidEntityId("msg", ev.payload.messageId)
                ? (ev.payload.messageId as ProjectMessageId)
                : undefined;
            const replyId =
              typeof ev.payload.replyId === "string" &&
              isValidEntityId("mry", ev.payload.replyId)
                ? (ev.payload.replyId as ProjectMessageReplyId)
                : undefined;
            if (messageId) {
              const liveMessage = await repos.projectMessages.findById(messageId);
              if (
                !liveMessage ||
                liveMessage.deletedAt !== null ||
                liveMessage.workspaceId !== workspaceId
              ) {
                continue;
              }
            }
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: authorizedProjectId,
                ...(inboxItemId ? { inboxItemId } : {}),
                recipientUserId: recipientUserId as UserId,
                ...(taskId ? { taskId } : {}),
                ...(commentId ? { commentId } : {}),
                ...(approvalId ? { approvalId } : {}),
                ...(messageId ? { messageId } : {}),
                ...(replyId ? { replyId } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (ev.eventType === "task.restored" || ev.eventType === "task.purged") {
            const taskId =
              ev.targetId && isValidEntityId("tsk", ev.targetId)
                ? (ev.targetId as TaskPublicId)
                : undefined;
            const access = await getProjectAccess(ev.projectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            const taskVersion =
              typeof ev.payload.taskVersion === "number"
                ? ev.payload.taskVersion
                : undefined;
            const payloadProjectId =
              typeof ev.payload.projectId === "string" &&
              isValidEntityId("prj", ev.payload.projectId)
                ? (ev.payload.projectId as ProjectId)
                : null;
            if (
              payloadProjectId !== null &&
              payloadProjectId !== access.project.id
            ) {
              const payloadAccess = await getProjectAccess(payloadProjectId);
              if (!payloadAccess.readable) {
                continue;
              }
            }
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: access.project.id,
                ...(taskId ? { taskId } : {}),
                ...(taskVersion !== undefined ? { version: taskVersion } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (ev.eventType === "note.restored" || ev.eventType === "note.purged") {
            let authorizedProjectId: ProjectId | null = null;
            if (ev.projectId !== null) {
              const access = await getProjectAccess(ev.projectId);
              if (!access.readable || !access.project) {
                continue;
              }
              if (
                requestedProjectId &&
                access.project.id !== requestedProjectId
              ) {
                continue;
              }
              authorizedProjectId = access.project.id;
            } else if (requestedProjectId) {
              continue;
            }
            const noteId =
              ev.targetId && isValidEntityId("not", ev.targetId)
                ? (ev.targetId as NoteId)
                : typeof ev.payload.noteId === "string" &&
                    isValidEntityId("not", ev.payload.noteId)
                  ? (ev.payload.noteId as NoteId)
                  : undefined;
            const noteVersion =
              typeof ev.payload.noteVersion === "number"
                ? ev.payload.noteVersion
                : undefined;
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: authorizedProjectId,
                ...(noteId ? { noteId } : {}),
                ...(noteVersion !== undefined ? { version: noteVersion } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (
            ev.eventType === "task.dependency.created" ||
            ev.eventType === "task.dependency.deleted"
          ) {
            const anchorAccess = await getProjectAccess(ev.projectId);
            const rawTargetProjectId =
              typeof ev.payload.targetProjectId === "string" &&
              isValidEntityId("prj", ev.payload.targetProjectId)
                ? (ev.payload.targetProjectId as ProjectId)
                : null;
            const targetAccess = rawTargetProjectId
              ? await getProjectAccess(rawTargetProjectId)
              : { project: null, readable: false };
            // Require readability of BOTH endpoints' projects (or the single project
            // when same-project) so cross-project private links never leak over SSE.
            const otherChecked =
              rawTargetProjectId === null || targetAccess.readable;
            if (!anchorAccess.readable || !anchorAccess.project || !otherChecked) {
              continue;
            }
            const matchesRequestedProject =
              !requestedProjectId ||
              anchorAccess.project.id === requestedProjectId ||
              (targetAccess.readable &&
                targetAccess.project?.id === requestedProjectId);
            if (!matchesRequestedProject) {
              continue;
            }
            const dependencyId =
              ev.targetId && isValidEntityId("dep", ev.targetId)
                ? (ev.targetId as TaskDependencyId)
                : undefined;
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: anchorAccess.project.id,
                ...(dependencyId ? { dependencyId } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (ev.eventType === "task.deleted") {
            const taskId =
              ev.targetId && isValidEntityId("tsk", ev.targetId)
                ? (ev.targetId as TaskPublicId)
                : undefined;
            const access = await getProjectAccess(ev.projectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            const taskVersion =
              typeof ev.payload.taskVersion === "number"
                ? ev.payload.taskVersion
                : undefined;
            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: "task.deleted",
                workspaceId,
                projectId: access.project.id,
                ...(taskId ? { taskId } : {}),
                ...(taskVersion !== undefined ? { version: taskVersion } : {}),
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
            continue;
          }

          if (ev.eventType === "task.bulk_deleted") {
            const access = await getProjectAccess(ev.projectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            const rawDeletedTasks = Array.isArray(ev.payload.deletedTasks)
              ? ev.payload.deletedTasks
              : [];
            const deletedEntries: Array<{
              taskId: TaskPublicId;
              taskVersion?: number;
            }> = [];
            for (const entry of rawDeletedTasks) {
              if (!entry || typeof entry !== "object") continue;
              const obj = entry as { taskId?: unknown; taskVersion?: unknown };
              if (
                typeof obj.taskId === "string" &&
                isValidEntityId("tsk", obj.taskId)
              ) {
                deletedEntries.push({
                  taskId: obj.taskId as TaskPublicId,
                  ...(typeof obj.taskVersion === "number"
                    ? { taskVersion: obj.taskVersion }
                    : {}),
                });
              }
            }
            const prevCursorEncoded = encodeRealtimeCursor(prevCursor);
            for (let idx = 0; idx < deletedEntries.length; idx += 1) {
              const entry = deletedEntries[idx]!;
              const isLast = idx === deletedEntries.length - 1;
              emitItem(
                {
                  contractVersion: CONTRACT_VERSION,
                  type: "change",
                  eventId: ev.eventId,
                  eventType: "task.deleted",
                  workspaceId,
                  projectId: access.project.id,
                  taskId: entry.taskId,
                  ...(entry.taskVersion !== undefined
                    ? { version: entry.taskVersion }
                    : {}),
                  occurredAt: ev.occurredAt,
                  cursor: isLast ? itemCursor : prevCursorEncoded,
                },
                isLast ? runningCursor : prevCursor,
              );
            }
            continue;
          }

          if (ev.eventType === "task.bulk_updated") {
            const access = await getProjectAccess(ev.projectId);
            if (!access.readable || !access.project) {
              continue;
            }
            if (requestedProjectId && access.project.id !== requestedProjectId) {
              continue;
            }
            // Bulk edits record the full selection in taskIds, including unchanged
            // tasks. An empty write list is meaningful. Older events and cycle
            // operations may only have taskIds.
            const candidateIds: string[] = Array.isArray(ev.payload.updatedTasks)
              ? ev.payload.updatedTasks.flatMap((entry) =>
                entry &&
                typeof entry === "object" &&
                typeof (entry as { taskId?: unknown }).taskId === "string"
                  ? [(entry as { taskId: string }).taskId]
                  : [],
              )
              : Array.isArray(ev.payload.taskIds)
                ? ev.payload.taskIds.filter((entry): entry is string => typeof entry === "string")
                : [];
            const validIds: TaskPublicId[] = [];
            const seenIds = new Set<string>();
            for (const entry of candidateIds) {
              if (isValidEntityId("tsk", entry) && !seenIds.has(entry)) {
                seenIds.add(entry);
                validIds.push(entry as TaskPublicId);
              }
            }
            if (validIds.length === 0) {
              continue;
            }

            const rows = await repos.tasks.findByIds(validIds);
            const rowById = new Map(rows.map((r) => [r.id, r]));
            const visibleRows: typeof rows = [];
            for (const id of validIds) {
              const task = rowById.get(id);
              if (!task || task.workspaceId !== workspaceId) continue;
              const effective = await resolveTaskEffectiveProject(repos, task);
              if (!effective || effective.project.id !== access.project.id) {
                continue;
              }
              if (
                !(await canReadTaskInProject(
                  access.project,
                  task,
                  access.readable,
                ))
              ) {
                continue;
              }
              visibleRows.push(task);
            }
            if (visibleRows.length === 0) {
              continue;
            }

            const visibleIds = visibleRows.map((r) => r.id);
            const [
              issueKeys,
              activeNamespace,
              assigneeNames,
              approvalStatuses,
              customFieldsByTaskId,
            ] = await Promise.all([
              repos.issueKeys.findByTaskIds(visibleIds),
              repos.issueKeys.findNamespaceByProjectId(access.project.id),
              resolveAssigneeDisplayNames(repos, visibleRows),
              repos.taskApprovals.latestStatusByTaskIds(workspaceId, visibleIds),
              hydrateTasksCustomFieldsInTx(
                repos,
                visibleRows.map((r) => ({
                  id: r.id,
                  effectiveProjectId: access.project!.id,
                })),
              ),
            ]);
            const prevCursorEncoded = encodeRealtimeCursor(prevCursor);
            for (let idx = 0; idx < visibleRows.length; idx += 1) {
              const task = visibleRows[idx]!;
              const taskDto = toTaskDto(
                task,
                access.project.id,
                issueKeys.get(task.id) ?? null,
                activeNamespace !== null,
                task.assigneeId
                  ? (assigneeNames.get(task.assigneeId) ?? null)
                  : null,
                approvalStatuses.get(task.id),
                customFieldsByTaskId.get(task.id),
              );
              const isLast = idx === visibleRows.length - 1;
              emitItem(
                {
                  contractVersion: CONTRACT_VERSION,
                  type: "change",
                  eventId: ev.eventId,
                  eventType: "task.updated",
                  workspaceId,
                  projectId: access.project.id,
                  taskId: task.id,
                  version: taskDto.version,
                  task: taskDto,
                  occurredAt: ev.occurredAt,
                  cursor: isLast ? itemCursor : prevCursorEncoded,
                },
                isLast ? runningCursor : prevCursor,
              );
            }
            continue;
          }

          if (
            ev.eventType === "task.created" ||
            ev.eventType === "task.updated" ||
            ev.eventType === "task.custom_fields.updated" ||
            ev.eventType === "task.started" ||
            ev.eventType === "task.moved"
          ) {
            if (!ev.targetId || !isValidEntityId("tsk", ev.targetId)) {
              continue;
            }
            const taskId = ev.targetId as TaskPublicId;
            const task = await repos.tasks.findById(taskId);
            const rawFromProjectId =
              ev.eventType === "task.moved" &&
              typeof ev.payload.fromProjectId === "string" &&
              isValidEntityId("prj", ev.payload.fromProjectId)
                ? (ev.payload.fromProjectId as ProjectId)
                : null;

            if (!task || task.workspaceId !== workspaceId) {
              // If a moved task was subsequently deleted before streaming, authorize
              // against its `fromProjectId` so readable source projects still remove it
              // without disclosing anything about an inaccessible target project.
              if (ev.eventType === "task.moved" && rawFromProjectId) {
                const fromAccess = await getProjectAccess(rawFromProjectId);
                if (
                  fromAccess.readable &&
                  fromAccess.project &&
                  (!requestedProjectId || fromAccess.project.id === requestedProjectId)
                ) {
                  emitItem(
                    {
                      contractVersion: CONTRACT_VERSION,
                      type: "change",
                      eventId: ev.eventId,
                      eventType: "task.removed",
                      workspaceId,
                      projectId: fromAccess.project.id,
                      taskId,
                      occurredAt: ev.occurredAt,
                      cursor: itemCursor,
                    },
                    runningCursor,
                  );
                }
              }
              continue;
            }

            const effective = await resolveTaskEffectiveProject(repos, task);
            if (!effective || effective.project.workspaceId !== workspaceId) {
              continue;
            }
            const targetAccess = await getProjectAccess(effective.project.id);
            const fromAccess =
              ev.eventType === "task.moved" && rawFromProjectId
                ? await getProjectAccess(rawFromProjectId)
                : { project: null, readable: false };
            const targetTaskReadable =
              targetAccess.readable &&
              (await canReadTaskInProject(
                effective.project,
                task,
                targetAccess.readable,
              ));

            if (!targetTaskReadable) {
              // Task moved (or lives) in an unreadable private project or task read is denied by policy:
              // never leak target project details. If subscriber could read `fromProjectId`,
              // emit a sanitized removal for that source project only.
              if (
                ev.eventType === "task.moved" &&
                fromAccess.readable &&
                fromAccess.project &&
                (!requestedProjectId || fromAccess.project.id === requestedProjectId)
              ) {
                emitItem(
                  {
                    contractVersion: CONTRACT_VERSION,
                    type: "change",
                    eventId: ev.eventId,
                    eventType: "task.removed",
                    workspaceId,
                    projectId: fromAccess.project.id,
                    taskId: task.id,
                    occurredAt: ev.occurredAt,
                    cursor: itemCursor,
                  },
                  runningCursor,
                );
              }
              continue;
            }

            const matchesRequestedProject =
              !requestedProjectId ||
              effective.project.id === requestedProjectId ||
              (fromAccess.readable && rawFromProjectId === requestedProjectId);
            if (!matchesRequestedProject) {
              continue;
            }

            const [
              issueKey,
              activeNamespace,
              assigneeNames,
              approvalStatuses,
              customFieldsByTaskId,
            ] = await Promise.all([
              repos.issueKeys.findByTaskId(task.id),
              repos.issueKeys.findNamespaceByProjectId(effective.project.id),
              resolveAssigneeDisplayNames(repos, [task]),
              repos.taskApprovals.latestStatusByTaskIds(workspaceId, [task.id]),
              hydrateTasksCustomFieldsInTx(repos, [
                { id: task.id, effectiveProjectId: effective.project.id },
              ]),
            ]);
            const taskDto = toTaskDto(
              task,
              effective.project.id,
              issueKey,
              activeNamespace !== null,
              task.assigneeId ? (assigneeNames.get(task.assigneeId) ?? null) : null,
              approvalStatuses.get(task.id),
              customFieldsByTaskId.get(task.id),
            );

            emitItem(
              {
                contractVersion: CONTRACT_VERSION,
                type: "change",
                eventId: ev.eventId,
                eventType: ev.eventType as RealtimeChangeKind,
                workspaceId,
                projectId: effective.project.id,
                ...(ev.eventType === "task.moved" && fromAccess.readable && rawFromProjectId
                  ? { fromProjectId: rawFromProjectId }
                  : {}),
                taskId: task.id,
                version: taskDto.version,
                ...(ev.payload.rebalanced === true ? { rebalanced: true } : {}),
                task: taskDto,
                occurredAt: ev.occurredAt,
                cursor: itemCursor,
              },
              runningCursor,
            );
          }
        }

        const advanced = advanceRealtimeCursor(parsedCursor, events, snapshot, limit);
        if (advanced.overflow) {
          const fresh = buildInitialCursor(workspaceId, snapshot);
          return {
            status: "resync",
            reason: "cursor_expired",
            cursor: encodeRealtimeCursor(fresh),
            parsedCursor: fresh,
          };
        }
        return {
          status: "ok",
          items,
          itemCursors,
          nextCursor: advanced.cursor,
          nextCursorEncoded: encodeRealtimeCursor(advanced.cursor),
          hasMore: events.length === limit,
        };
      });
    },

    async filterAuthorizedExpansionItems(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      items: readonly RealtimeChangeEventDto[],
      options: { projectId?: ProjectId | null } = {},
    ): Promise<
      | { status: "revoked" }
      | { status: "ok"; items: RealtimeChangeEventDto[] }
    > {
      const requestedProjectId = options.projectId ?? null;
      return runReadOrWrite(async (repos) => {
        if (actor.userId) {
          const actorUser = await repos.users.findById(actor.userId);
          if (!actorUser || actorUser.disabledAt != null) {
            return { status: "revoked" };
          }
        }
        const wsMembership = actor.userId
          ? await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              actor.userId,
            )
          : null;
        if (!wsMembership) {
          return { status: "revoked" };
        }

        const projectAccessCache = new Map<ProjectId, boolean>();
        const canReadScopedProject = async (
          pid: ProjectId | null,
        ): Promise<boolean> => {
          if (!pid) return false;
          if (requestedProjectId && pid !== requestedProjectId) return false;
          const cached = projectAccessCache.get(pid);
          if (cached !== undefined) return cached;
          const project = await repos.projects.findById(pid);
          if (!project || project.workspaceId !== workspaceId) {
            projectAccessCache.set(pid, false);
            return false;
          }
          const role = await resolveActorProjectRole(
            repos,
            actor.userId,
            project,
          );
          const authz = await evaluateProjectAuthzInTx({
            evaluator: deps.authzEvaluator,
            repos,
            actor,
            project,
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "read",
            legacyAllowed: canReadProject(role),
            entryPoint: "sse",
          });
          const readable = authz.allowed;
          projectAccessCache.set(pid, readable);
          return readable;
        };

        if (
          requestedProjectId &&
          !(await canReadScopedProject(requestedProjectId))
        ) {
          return { status: "revoked" };
        }

        const visible: RealtimeChangeEventDto[] = [];
        for (const item of items) {
          if (!(await canReadScopedProject(item.projectId))) {
            continue;
          }
          if (
            item.taskId &&
            (item.eventType === "task.created" ||
              item.eventType === "task.updated" ||
              item.eventType === "task.started" ||
              item.eventType === "task.moved" ||
              item.task !== undefined)
          ) {
            const task = await repos.tasks.findById(item.taskId);
            if (!task || task.workspaceId !== workspaceId) continue;
            const effective = await resolveTaskEffectiveProject(repos, task);
            if (!effective || effective.project.id !== item.projectId) {
              continue;
            }
            const effectiveRole = await resolveActorProjectRole(
              repos,
              actor.userId,
              effective.project,
            );
            const taskAuthz = await evaluateProjectAuthzInTx({
              evaluator: deps.authzEvaluator,
              repos,
              actor,
              project: effective.project,
              resourceType: "task",
              resourceId: task.id,
              resourceVersion: task.version,
              action: "read",
              legacyAllowed: canReadProject(effectiveRole),
              entryPoint: "sse",
            });
            if (!taskAuthz.allowed) {
              continue;
            }
          }
          visible.push(item);
        }

        return { status: "ok", items: visible };
      });
    },

    async pruneRealtimeEvents(input: {
      beforeCreatedAt?: string;
      keepLast?: number;
    }): Promise<{
      deletedCount: number;
      prunedThroughTxid: string;
      prunedThroughSeq: number;
    }> {
      return deps.uow.run((repos) =>
        repos.realtimeEvents.prune({
          ...input,
          nowIso: deps.clock.now().toISOString(),
        }),
      );
    },

    finalizeRestore(): Promise<FinalizeRealtimeRestoreResult> {
      return finalizeRestoreInternal();
    },

    async checkPostgresTxidGuard(input: {
      mode: PostgresTxidGuardMode;
    }): Promise<PostgresTxidGuardResult> {
      const probe = async (
        repos: TransactionRepositories,
      ): Promise<{ ok: boolean; driver: DbDriverKind; maxTxid: string; xmax: string }> => {
        if (!repos.realtimeEvents.checkPostgresTxidHealth) {
          return {
            ok: true,
            driver: repos.driver ?? "sqlite",
            maxTxid: "0",
            xmax: "0",
          };
        }
        return repos.realtimeEvents.checkPostgresTxidHealth();
      };

      const health = deps.uow.runReadOnly
        ? await deps.uow.runReadOnly(probe)
        : await deps.uow.run(probe);

      if (health.ok) {
        return {
          ok: true,
          driver: health.driver,
          maxTxid: health.maxTxid,
          xmax: health.xmax,
          action: "none",
        };
      }
      if (input.mode === "refuse") {
        return {
          ok: false,
          driver: health.driver,
          maxTxid: health.maxTxid,
          xmax: health.xmax,
          action: "refused",
        };
      }
      const finalized = await finalizeRestoreInternal();
      return {
        ok: true,
        driver: finalized.driver,
        maxTxid: health.maxTxid,
        xmax: health.xmax,
        action: "finalized",
        epoch: finalized.epoch,
      };
    },
  };
}
