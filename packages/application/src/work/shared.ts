import { TaskSourceConflict } from "@prood/domain";
import {
  routeTaskEvent,
  type AutomationHttpExecutorPort,
  type Delivery,
  type Subscription,
} from "../automation.js";
import {
  CONTRACT_VERSION,
  type ApiErrorCode,
  type DevProjectSettingsDto,
  type OutboxEventDto,
  type ProjectDto,
  type ProjectStatusDto,
  type TaskListResponse,
  type WorkspaceSettingsDto,
} from "@prood/contracts";
import {
  canReadProject,
  compareSortOrder,
  DEFAULT_LOCALE,
  DEFAULT_WORKSPACE_TIMEZONE,
  generateInitialSortOrders,
  isValidEntityId,
  normalizeDevPrefix,
  OUTBOX_SCHEMA_VERSION,
  parseIssueKey,
  type AuditActorContext,
  type ProjectId,
  type ProjectRole,
  type SectionId,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import type { IdGenerator } from "../id.js";
import type { Clock } from "../index.js";
import type { AiSecretCipherPort } from "../ai-ports.js";
import type {
  AuditBackpressureGuard,
  HighRiskAuditOperation,
} from "../audit-backpressure.js";
import type { AuditLogReaderPort } from "../audit.js";
import type { AuthPort } from "../auth.js";
import type {
  AuthorizationEvaluatorPort,
  AuthzAction,
  AuthzEntryPoint,
  AuthzResourceType,
} from "../authz-port.js";
import type { DraflowPublicationPort } from "../draflow-publication.js";
import type {
  IssueKeyNamespaceRecord,
  IssueKeyPrefixRecord,
  OutboxEventRecord,
  OutboxRepository,
  ProjectRecord,
  ProjectStatusRecord,
  TaskIssueKeyView,
  TaskRecord,
  TransactionRepositories,
  UnitOfWork,
  WorkspaceSettingsRecord,
} from "../persistence.js";
import { REALTIME_EVENT_TYPES, type RealtimeHub } from "../realtime.js";
import {
  evaluateProjectAuthzInTx,
  hydrateTasksCustomFieldsInTx,
  MAX_PARENT_HOPS,
  resolveActorProjectRole,
  resolveAssigneeDisplayNames,
  resolveTaskEffectiveProject,
  toTaskDto,
} from "../work-helpers.js";

export type WorkUseCaseResult<T> =
  | { ok: true; data: T }
  | {
      ok: false;
      status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 503;
      code: ApiErrorCode;
      messageKey: string;
      currentVersion?: number;
      details?: Record<string, unknown>;
    };

export interface WorkUseCaseDeps {
  sourceUrlPolicy?: import("@prood/domain").SourceUrlPolicy;
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock: Clock;
  realtimeHub?: RealtimeHub;
  auth?: AuthPort;
  auditLog?: Pick<AuditLogReaderPort, "revokeViewerSessions">;
  draflowPublication?: DraflowPublicationPort;
  automationHttpExecutor?: AutomationHttpExecutorPort;
  authzEvaluator?: AuthorizationEvaluatorPort;
  secretCipher?: AiSecretCipherPort;
  auditBackpressure?: AuditBackpressureGuard;
}

export const ISO_DATE_REGEX = /^\d{4}-\d{2}-\d{2}$/;
export const TASK_CREATE_OPERATION = "task.create" as const;
export const MAX_IDEMPOTENCY_RACE_RETRIES = 3;
export const MAX_START_LOCK_RETRIES = 3;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function fail<T>(
  status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 503,
  code: ApiErrorCode,
  messageKey: string,
  extra?: { currentVersion?: number; details?: Record<string, unknown> },
): Extract<WorkUseCaseResult<T>, { ok: false }> {
  return {
    ok: false,
    status,
    code,
    messageKey,
    ...(extra?.currentVersion !== undefined
      ? { currentVersion: extra.currentVersion }
      : {}),
    ...(extra?.details !== undefined ? { details: extra.details } : {}),
  };
}

export class RebalanceRequiredRetryError extends Error {
  constructor(
    readonly projectId: ProjectId,
    readonly parentTaskId: TaskPublicId | null,
  ) {
    super("Rebalance sibling sort_order in a dedicated FOR UPDATE transaction");
  }
}

export class RollbackWorkResultError<T> extends Error {
  constructor(readonly result: WorkUseCaseResult<T>) {
    super("Rollback work use case transaction");
  }
}

export class IdempotencyRaceRollbackError extends Error {
  constructor() {
    super("Rollback concurrent idempotent task creation to replay");
  }
}

export class StartLockOrderRetryError extends Error {
  constructor() {
    super("Retry task start to preserve project -> task lock order");
  }
}

export async function runWorkTx<T>(
  uow: UnitOfWork,
  fn: (repos: TransactionRepositories) => Promise<WorkUseCaseResult<T>>,
): Promise<WorkUseCaseResult<T>> {
  try {
    return await uow.run(fn);
  } catch (error) {
    if (error instanceof RollbackWorkResultError) {
      return error.result as WorkUseCaseResult<T>;
    }
    throw error;
  }
}

export function toStatusDto(record: ProjectStatusRecord): ProjectStatusDto {
  return {
    id: record.id,
    projectId: record.projectId,
    ...(record.color ? { color: record.color } : {}),
    ...(record.fieldVersion !== undefined ? { fieldVersion: record.fieldVersion } : {}),
    ...(record.fieldId && record.optionId ? { fieldId: record.fieldId, optionId: record.optionId } : {}),
    name: record.name,
    category: record.category,
    position: record.position,
  };
}

export function toDevProjectSettingsDto(
  namespace: IssueKeyNamespaceRecord,
  prefixes: readonly IssueKeyPrefixRecord[],
): DevProjectSettingsDto {
  return {
    namespaceId: namespace.id,
    projectId: namespace.projectId!,
    prefix: namespace.currentPrefix,
    branchPrefix: namespace.branchPrefix,
    startStatusId: namespace.startStatusId,
    oldPrefixes: prefixes
      .filter((entry) => entry.prefix !== namespace.currentPrefix)
      .map((entry) => entry.prefix),
    enabledAt: namespace.enabledAt,
    updatedAt: namespace.updatedAt,
  };
}

export function toWorkspaceSettingsDto(
  workspaceId: WorkspaceId,
  record: WorkspaceSettingsRecord | null,
  fallbackUpdatedAt: string,
): WorkspaceSettingsDto {
  return {
    workspaceId,
    defaultLocale: record?.defaultLocale ?? DEFAULT_LOCALE,
    devProjectsEnabled: record?.devProjectsEnabled ?? false,
    timezone: record?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
    updatedAt: record?.updatedAt ?? fallbackUpdatedAt,
  };
}

export function toProjectDto(
  project: ProjectRecord,
  statuses: ProjectStatusRecord[],
  devSettings: DevProjectSettingsDto | null = null,
  myRole?: ProjectRole,
): ProjectDto {
  // Project creation and cloning insert choices sequentially. The last
  // revision applies to the entire field, including the first choice.
  const fieldVersion = statuses.reduce((version, s) => Math.max(version, s.fieldVersion ?? 0), 0);
  return {
    id: project.id,
    workspaceId: project.workspaceId,
    kind: project.kind,
    visibility: project.visibility,
    name: project.name,
    description: project.description,
    color: project.color,
    icon: project.icon,
    projectStatus: project.projectStatus,
    ...(project.sourceTemplateId !== undefined
      ? { sourceTemplateId: project.sourceTemplateId }
      : {}),
    ...(project.sourceTemplateVersion !== undefined
      ? { sourceTemplateVersion: project.sourceTemplateVersion }
      : {}),
    archivedAt: project.archivedAt,
    deletedAt: project.deletedAt,
    version: project.version,
    statusFieldId: statuses[0]?.fieldId ?? null,
    statuses: statuses.map(s => toStatusDto(fieldVersion ? { ...s, fieldVersion } : s)),
    devSettings,
    ...(myRole ? { myRole } : {}),
    createdAt: project.createdAt,
    updatedAt: project.updatedAt,
  };
}

export function toOutboxEventDto(record: OutboxEventRecord): OutboxEventDto {
  return {
    id: record.id,
    eventId: record.eventId,
    schemaVersion: record.schemaVersion,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    eventType: record.eventType,
    action: record.action,
    outcome: record.outcome,
    actorUserId: record.actorUserId,
    actorType: record.actorType,
    channel: record.channel,
    targetType: record.targetType,
    targetId: record.targetId,
    reasonCode: record.reasonCode,
    payload: record.payload,
    occurredAt: record.occurredAt,
    deliveryStatus: record.deliveryStatus,
  };
}

export interface ResolvedTaskContext {
  task: TaskRecord;
  effectiveProject: ProjectRecord;
  role: ProjectRole | null;
  lockedById?: Map<TaskPublicId, TaskRecord>;
}

export function createWorkRuntime(deps: WorkUseCaseDeps) {
  const pendingRealtimeWorkspaces = new WeakMap<
    TransactionRepositories,
    Set<WorkspaceId>
  >();
  const rawUow = deps.uow;
  const trackedUow: UnitOfWork & {
    runReadOnly: NonNullable<UnitOfWork["runReadOnly"]>;
  } = {
    async run<T>(fn: (repos: TransactionRepositories) => Promise<T>): Promise<T> {
      let notifyWorkspaces: WorkspaceId[] = [];
      const result = await rawUow.run(async (repos) => {
        pendingRealtimeWorkspaces.set(repos, new Set());
        try {
          const out = await fn(repos);
          notifyWorkspaces = Array.from(pendingRealtimeWorkspaces.get(repos) ?? []);
          return out;
        } catch (error) {
          pendingRealtimeWorkspaces.delete(repos);
          if (error instanceof TaskSourceConflict) {
            throw new RollbackWorkResultError(fail(409, "CONFLICT", "error.conflict"));
          }
          throw error;
        }
      });
      if (deps.realtimeHub && notifyWorkspaces.length > 0) {
        for (const wsId of notifyWorkspaces) {
          deps.realtimeHub.notify(wsId);
        }
      }
      return result;
    },
    async runReadOnly<T>(
      fn: (repos: TransactionRepositories) => Promise<T>,
    ): Promise<T> {
      if (rawUow.runReadOnly) {
        return rawUow.runReadOnly(fn);
      }
      return rawUow.run(fn);
    },
  };

  async function appendOutbox(
    repos: TransactionRepositories,
    params: {
      workspaceId: WorkspaceId | null;
      projectId: ProjectId | null;
      eventType: string;
      action: string;
      outcome: "succeeded" | "denied";
      actor: AuditActorContext;
      targetType: string;
      targetId: string | null;
      reasonCode: string | null;
      payload: Record<string, unknown>;
    },
    manualSubscription?: Subscription,
    cause?: Delivery,
    options?: { deferRoute?: OutboxEventRecord[] },
  ): Promise<OutboxEventRecord> {
    const nowIso = deps.clock.now().toISOString();
    const event = await repos.outbox.append({
      id: deps.idGenerator.next("out"),
      eventId: deps.idGenerator.next("evt"),
      schemaVersion: OUTBOX_SCHEMA_VERSION,
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      eventType: params.eventType,
      action: params.action,
      outcome: params.outcome,
      actorUserId: params.actor.userId,
      actorType: params.actor.actorType,
      channel: params.actor.channel,
      targetType: params.targetType,
      targetId: params.targetId,
      reasonCode: params.reasonCode,
      payload: {
        schemaVersion: OUTBOX_SCHEMA_VERSION,
        ...(params.workspaceId ? { workspaceId: params.workspaceId } : {}),
        ...(params.projectId ? { projectId: params.projectId } : {}),
        ...(params.actor.userId ? { actorUserId: params.actor.userId } : {}),
        ...(params.actor.clientId ? { clientId: params.actor.clientId } : {}),
        ...params.payload,
        ...(params.actor.channel === "automation" && params.actor.parentRun
          ? { parentRun: params.actor.parentRun }
          : {}),
      },
      occurredAt: nowIso,
    });
    if (
      params.outcome === "succeeded" &&
      params.workspaceId !== null &&
      REALTIME_EVENT_TYPES.has(params.eventType)
    ) {
      await repos.realtimeEvents.append({
        workspaceId: params.workspaceId,
        projectId: params.projectId,
        eventId: event.eventId,
        eventType: params.eventType,
        targetType: params.targetType,
        targetId: params.targetId,
        payload: event.payload,
        occurredAt: event.occurredAt,
        createdAt: event.createdAt,
      });
      pendingRealtimeWorkspaces.get(repos)?.add(params.workspaceId);
    }
    if (options?.deferRoute) {
      options.deferRoute.push(event);
    } else {
      await routeTaskEvent(repos, event, manualSubscription, cause);
    }
    return event;
  }


  /**
   * Lock a task and its inherited-project ancestor chain FOR UPDATE (on PostgreSQL)
   * and re-verify the chain under those locks so concurrent project moves serialize
   * cleanly with authorization and mutation.
   */
  async function lockTaskChainInTx(
    repos: TransactionRepositories,
    taskId: TaskPublicId,
    extraLockIds?: readonly TaskPublicId[],
  ): Promise<{
    task: TaskRecord;
    project: ProjectRecord;
    depth: number;
    lockedById: Map<TaskPublicId, TaskRecord>;
  } | null> {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const discoveredIds: TaskPublicId[] = [];
      const discoverSeen = new Set<TaskPublicId>();
      let cursorId: TaskPublicId | null = taskId;

      for (let hop = 0; hop < MAX_PARENT_HOPS && cursorId; hop += 1) {
        if (discoverSeen.has(cursorId)) {
          return null;
        }
        discoverSeen.add(cursorId);
        discoveredIds.push(cursorId);
        const row = await repos.tasks.findById(cursorId);
        if (!row) {
          return null;
        }
        if (row.projectId !== null) {
          break;
        }
        cursorId = row.parentTaskId;
      }

      const combinedLockIds = extraLockIds?.length
        ? Array.from(new Set([...discoveredIds, ...extraLockIds]))
        : discoveredIds;
      const lockedRows = await repos.tasks.lockByIdsForUpdate(combinedLockIds);
      const lockedById = new Map<TaskPublicId, TaskRecord>(
        lockedRows.map((row) => [row.id, row]),
      );
      const lockedTask = lockedById.get(taskId);
      if (!lockedTask) {
        return null;
      }

      let current: TaskRecord = lockedTask;
      const walkSeen = new Set<TaskPublicId>();
      let depth = 0;
      let stable = true;

      for (let hop = 0; hop < MAX_PARENT_HOPS; hop += 1) {
        if (current.projectId) {
          depth = hop;
          break;
        }
        if (!current.parentTaskId || walkSeen.has(current.parentTaskId)) {
          return null;
        }
        walkSeen.add(current.id);
        const lockedParent = lockedById.get(current.parentTaskId);
        if (!lockedParent) {
          stable = false;
          break;
        }
        if (lockedParent.workspaceId !== lockedTask.workspaceId) {
          return null;
        }
        current = lockedParent;
        if (hop + 1 >= MAX_PARENT_HOPS) {
          return null;
        }
      }

      if (!stable) {
        if (extraLockIds && extraLockIds.length > 0) {
          throw new StartLockOrderRetryError();
        }
        continue;
      }
      if (!current.projectId) {
        return null;
      }
      const project = await repos.projects.findById(current.projectId);
      if (!project || project.workspaceId !== lockedTask.workspaceId) {
        return null;
      }
      return { task: lockedTask, project, depth, lockedById };
    }
    return null;
  }

  async function collectDescendantsInTx(
    repos: TransactionRepositories,
    initialFrontier: readonly TaskPublicId[],
    includeChild: (child: TaskRecord) => boolean,
  ): Promise<TaskRecord[]> {
    const collected = new Map<TaskPublicId, TaskRecord>();
    let frontier = Array.from(initialFrontier);
    for (
      let depth = 0;
      depth < MAX_PARENT_HOPS && frontier.length > 0;
      depth += 1
    ) {
      const children = await repos.tasks.listSubtasksByParentIds(frontier);
      const nextFrontier: TaskPublicId[] = [];
      for (const child of children) {
        if (!collected.has(child.id) && includeChild(child)) {
          collected.set(child.id, child);
          nextFrontier.push(child.id);
        }
      }
      frontier = nextFrontier;
    }
    return Array.from(collected.values());
  }

  /**
   * Traverses the entire non-deleted descendant subtree without a hop cap, using a
   * visited set so deletion cascades reach arbitrary depth safely without cycles.
   */
  async function collectAllDescendantsInTx(
    repos: TransactionRepositories,
    initialFrontier: readonly TaskPublicId[],
  ): Promise<TaskRecord[]> {
    const visited = new Set<TaskPublicId>(initialFrontier);
    const collected = new Map<TaskPublicId, TaskRecord>();
    let frontier = Array.from(visited);
    while (frontier.length > 0) {
      const children = await repos.tasks.listSubtasksByParentIds(frontier);
      const nextFrontier: TaskPublicId[] = [];
      for (const child of children) {
        if (!visited.has(child.id)) {
          visited.add(child.id);
          collected.set(child.id, child);
          nextFrontier.push(child.id);
        }
      }
      frontier = nextFrontier;
    }
    return Array.from(collected.values());
  }

  /**
   * Traverses the entire non-deleted same-project (inherited or explicit) descendant
   * subtree without a hop cap so explicit-project trees deeper than MAX_PARENT_HOPS
   * are covered completely before locking.
   */
  async function collectSameProjectDescendantsInTx(
    repos: TransactionRepositories,
    rootTaskIds: readonly TaskPublicId[],
    targetProjectId: ProjectId,
  ): Promise<TaskRecord[]> {
    const visited = new Set<TaskPublicId>(rootTaskIds);
    const collected = new Map<TaskPublicId, TaskRecord>();
    let frontier = Array.from(visited);
    while (frontier.length > 0) {
      const children = await repos.tasks.listSubtasksByParentIds(frontier);
      const nextFrontier: TaskPublicId[] = [];
      for (const child of children) {
        if (
          !visited.has(child.id) &&
          (child.projectId === null || child.projectId === targetProjectId)
        ) {
          visited.add(child.id);
          collected.set(child.id, child);
          nextFrontier.push(child.id);
        }
      }
      frontier = nextFrontier;
    }
    return Array.from(collected.values());
  }

  /**
   * Propagates a parent task's section change to all active inherited-project
   * (or explicit same-project) descendants using locks already held in canonical
   * order, retrying via StartLockOrderRetryError if new eligible descendants appeared
   * before locks were acquired and recomputing reachability through locked rows.
   */
  async function propagateSectionToLockedSameProjectDescendantsInTx(
    repos: TransactionRepositories,
    rootTaskIds: readonly TaskPublicId[],
    targetProjectId: ProjectId,
    sectionId: SectionId | null,
    nowIso: string,
    lockedById: ReadonlyMap<TaskPublicId, TaskRecord>,
    excludeTaskIds: ReadonlySet<TaskPublicId> = new Set(),
  ): Promise<Array<{ taskId: TaskPublicId; taskVersion: number }>> {
    const discovered = await collectSameProjectDescendantsInTx(
      repos,
      rootTaskIds,
      targetProjectId,
    );
    if (discovered.some((child) => !lockedById.has(child.id))) {
      throw new StartLockOrderRetryError();
    }

    const childrenByParent = new Map<TaskPublicId, TaskRecord[]>();
    for (const row of lockedById.values()) {
      if (row.parentTaskId !== null) {
        let list = childrenByParent.get(row.parentTaskId);
        if (!list) {
          list = [];
          childrenByParent.set(row.parentTaskId, list);
        }
        list.push(row);
      }
    }

    const rootSet = new Set<TaskPublicId>(rootTaskIds);
    const reachable = new Set<TaskPublicId>();
    const bfsQueue: TaskPublicId[] = [];
    for (const rootId of rootTaskIds) {
      if (lockedById.has(rootId) && !reachable.has(rootId)) {
        reachable.add(rootId);
        bfsQueue.push(rootId);
      }
    }

    const targets: TaskRecord[] = [];
    while (bfsQueue.length > 0) {
      const parentId = bfsQueue.shift()!;
      for (const child of childrenByParent.get(parentId) ?? []) {
        if (
          !reachable.has(child.id) &&
          (child.projectId === null || child.projectId === targetProjectId)
        ) {
          reachable.add(child.id);
          bfsQueue.push(child.id);
          if (
            !rootSet.has(child.id) &&
            !excludeTaskIds.has(child.id) &&
            child.sectionId !== sectionId
          ) {
            targets.push(child);
          }
        }
      }
    }

    if (targets.length === 0) {
      return [];
    }
    await repos.tasks.updateSectionForTaskIds(
      targets.map((child) => child.id),
      sectionId,
      nowIso,
    );
    return targets.map((child) => ({
      taskId: child.id,
      taskVersion: child.version + 1,
    }));
  }

  async function collectProjectTasksInTx(
    repos: TransactionRepositories,
    projectId: ProjectId,
  ): Promise<TaskRecord[]> {
    const directTasks = await repos.tasks.listByProject(projectId);
    const descendants = await collectDescendantsInTx(
      repos,
      directTasks.map((t) => t.id),
      (child) => child.projectId === null || child.projectId === projectId,
    );
    const seen = new Set(directTasks.map((t) => t.id));
    return [
      ...directTasks,
      ...descendants.filter((child) => !seen.has(child.id)),
    ].sort((a, b) => {
      const ord = compareSortOrder(a.sortOrder, b.sortOrder);
      if (ord !== 0) {
        return ord;
      }
      return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
    });
  }

  async function resolveProjectRefInTx(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    projectRef: string,
  ): Promise<ProjectRecord | null> {
    const trimmed = projectRef.trim();
    if (!trimmed) {
      return null;
    }
    if (isValidEntityId("prj", trimmed)) {
      const project = await repos.projects.findById(trimmed);
      if (!project || project.workspaceId !== workspaceId) {
        return null;
      }
      return project;
    }
    const normalizedPrefix = normalizeDevPrefix(trimmed);
    if (!normalizedPrefix) {
      return null;
    }
    const resolvedId = await repos.issueKeys.findProjectIdByWorkspacePrefix(
      workspaceId,
      normalizedPrefix,
    );
    if (!resolvedId) {
      return null;
    }
    const project = await repos.projects.findById(resolvedId);
    if (!project || project.workspaceId !== workspaceId) {
      return null;
    }
    return project;
  }

  async function evaluateProjectAuthz(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    project: ProjectRecord,
    opts: {
      resourceType: AuthzResourceType;
      resourceId: string;
      resourceVersion?: string | number;
      action: AuthzAction;
      legacyAllowed: boolean;
      entryPoint?: AuthzEntryPoint;
      expectedAccessEpoch?: string;
      preloadedContext?: {
        readonly actorActive: boolean;
        readonly workspaceRole: import("@prood/domain").WorkspaceRole | null;
        readonly projectMembershipRole: ProjectRole | null;
      };
    },
  ) {
    return evaluateProjectAuthzInTx({
      evaluator: deps.authzEvaluator,
      repos,
      actor,
      project,
      ...opts,
    });
  }

  async function resolveReadableProjectRefInTx<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    projectRef: string,
    options?: {
      workspaceId?: WorkspaceId;
      entryPoint?: AuthzEntryPoint;
      action?: AuthzAction;
      resourceType?: AuthzResourceType;
    },
  ): Promise<
    | { found: true; project: ProjectRecord; role: ProjectRole }
    | {
        found: false;
        failure: WorkUseCaseResult<T>;
        deniedProject?: ProjectRecord;
        dualDenyInfo?: { accessKitReasonCode?: string; policyRevision?: number };
      }
  > {
    if (
      options?.workspaceId !== undefined &&
      !isValidEntityId("wks", options.workspaceId)
    ) {
      return { found: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const trimmed = typeof projectRef === "string" ? projectRef.trim() : "";
    if (!trimmed) {
      return { found: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }

    const evalAction = options?.action ?? "read";
    const evalType = options?.resourceType ?? "project";

    if (isValidEntityId("prj", trimmed)) {
      const project = await repos.projects.findById(trimmed);
      if (
        !project ||
        (options?.workspaceId && project.workspaceId !== options.workspaceId)
      ) {
        return {
          found: false,
          failure: fail(404, "NOT_FOUND", "error.notFound"),
        };
      }
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const authz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: evalType,
        resourceId: project.id,
        resourceVersion: project.version,
        action: evalAction,
        legacyAllowed: canReadProject(role) && role !== null,
        entryPoint: options?.entryPoint,
      });
      if (!authz.allowed || role === null) {
        return {
          found: false,
          failure: fail(404, "NOT_FOUND", "error.notFound"),
          deniedProject: project,
          ...(authz.deniedByDualEnforcement
            ? {
                dualDenyInfo: {
                  accessKitReasonCode: authz.reasonCode,
                  policyRevision: authz.policyRevision,
                },
              }
            : {}),
        };
      }
      return { found: true, project, role };
    }

    const normalizedPrefix = normalizeDevPrefix(trimmed);
    if (!normalizedPrefix) {
      return { found: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }

    if (options?.workspaceId) {
      const projectId = await repos.issueKeys.findProjectIdByWorkspacePrefix(
        options.workspaceId,
        normalizedPrefix,
      );
      if (!projectId) {
        return {
          found: false,
          failure: fail(404, "NOT_FOUND", "error.notFound"),
        };
      }
      const project = await repos.projects.findById(projectId);
      if (!project || project.workspaceId !== options.workspaceId) {
        return {
          found: false,
          failure: fail(404, "NOT_FOUND", "error.notFound"),
        };
      }
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const authz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: evalType,
        resourceId: project.id,
        resourceVersion: project.version,
        action: evalAction,
        legacyAllowed: canReadProject(role) && role !== null,
        entryPoint: options?.entryPoint,
      });
      if (!authz.allowed || role === null) {
        return {
          found: false,
          failure: fail(404, "NOT_FOUND", "error.notFound"),
          deniedProject: project,
          ...(authz.deniedByDualEnforcement
            ? {
                dualDenyInfo: {
                  accessKitReasonCode: authz.reasonCode,
                  policyRevision: authz.policyRevision,
                },
              }
            : {}),
        };
      }
      return { found: true, project, role };
    }

    const summaries = actor.userId
      ? await repos.memberships.listSummariesForUser(actor.userId)
      : [];
    if (summaries.length === 0) {
      return { found: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }

    const candidates = await repos.issueKeys.findProjectIdsByWorkspacesAndPrefix(
      summaries.map((s) => s.workspaceId),
      normalizedPrefix,
    );
    const readable: Array<{ project: ProjectRecord; role: ProjectRole }> = [];
    const denied: ProjectRecord[] = [];
    for (const candidate of candidates) {
      const project = await repos.projects.findById(candidate.projectId);
      if (!project || project.workspaceId !== candidate.workspaceId) {
        continue;
      }
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const authz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: evalType,
        resourceId: project.id,
        resourceVersion: project.version,
        action: evalAction,
        legacyAllowed: canReadProject(role) && role !== null,
        entryPoint: options?.entryPoint,
      });
      if (authz.allowed && role !== null) {
        readable.push({ project, role });
      } else {
        denied.push(project);
      }
    }

    if (readable.length === 1) {
      return {
        found: true,
        project: readable[0]!.project,
        role: readable[0]!.role,
      };
    }
    if (readable.length > 1) {
      return {
        found: false,
        failure: fail(409, "CONFLICT", "error.ambiguousProjectPrefix"),
      };
    }
    return {
      found: false,
      failure: fail(404, "NOT_FOUND", "error.notFound"),
      deniedProject: denied[0],
    };
  }

  async function buildVisibleProjectDtosInTx(
    repos: TransactionRepositories,
    visibleProjects: ReadonlyArray<{ project: ProjectRecord; role: ProjectRole }>,
  ): Promise<ProjectDto[]> {
    const namespaces = await repos.issueKeys.findNamespacesByProjectIds(
      visibleProjects.map((entry) => entry.project.id),
    );
    const namespaceByProjectId = new Map<ProjectId, IssueKeyNamespaceRecord>();
    for (const ns of namespaces) {
      if (ns.projectId) {
        namespaceByProjectId.set(ns.projectId, ns);
      }
    }
    const prefixes = await repos.issueKeys.listPrefixesByNamespaceIds(
      namespaces.map((n) => n.id),
    );
    const prefixesByNamespaceId = new Map<string, IssueKeyPrefixRecord[]>();
    for (const entry of prefixes) {
      const list = prefixesByNamespaceId.get(entry.namespaceId) ?? [];
      list.push(entry);
      prefixesByNamespaceId.set(entry.namespaceId, list);
    }

    const dtos: ProjectDto[] = [];
    for (const { project, role } of visibleProjects) {
      const statuses = await repos.statuses.listByProject(project.id);
      const ns = namespaceByProjectId.get(project.id) ?? null;
      const devSettings = ns
        ? toDevProjectSettingsDto(ns, prefixesByNamespaceId.get(ns.id) ?? [])
        : null;
      dtos.push(toProjectDto(project, statuses, devSettings, role));
    }
    return dtos;
  }

  async function buildProjectTaskListInTx(
    repos: TransactionRepositories,
    project: ProjectRecord,
    includeStatus = false,
  ): Promise<TaskListResponse> {
    const collectedTasks = await collectProjectTasksInTx(repos, project.id);
    const activeNamespace = await repos.issueKeys.findNamespaceByProjectId(
      project.id,
    );
    const showKeys = activeNamespace !== null;
    const issueKeysByTaskId = showKeys
      ? await repos.issueKeys.findByTaskIds(collectedTasks.map((t) => t.id))
      : new Map<TaskPublicId, TaskIssueKeyView>();
    const assigneeNames = await resolveAssigneeDisplayNames(repos, collectedTasks);
    const approvalStatuses = await repos.taskApprovals.latestStatusByTaskIds(
      project.workspaceId,
      collectedTasks.map((task) => task.id),
    );
    const customFieldsByTaskId = await hydrateTasksCustomFieldsInTx(
      repos,
      collectedTasks.map((task) => ({
        id: task.id,
        effectiveProjectId: project.id,
      })),
      includeStatus,
    );

    return {
      contractVersion: CONTRACT_VERSION,
      tasks: collectedTasks.map((t) =>
        toTaskDto(
          t,
          project.id,
          issueKeysByTaskId.get(t.id) ?? null,
          showKeys,
          t.assigneeId ? (assigneeNames.get(t.assigneeId) ?? null) : undefined,
          approvalStatuses.get(t.id),
          customFieldsByTaskId.get(t.id),
        ),
      ),
    };
  }

  async function loadTaskContextInTx(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    taskId: TaskPublicId,
    workspaceFilter?: WorkspaceId,
    options?: { lockForWrite?: boolean; extraLockIds?: readonly TaskPublicId[] },
  ): Promise<ResolvedTaskContext | null> {
    if (options?.lockForWrite) {
      const locked = await lockTaskChainInTx(
        repos,
        taskId,
        options.extraLockIds,
      );
      if (!locked) {
        return null;
      }
      if (workspaceFilter && locked.task.workspaceId !== workspaceFilter) {
        return null;
      }
      const role = await resolveActorProjectRole(
        repos,
        actor.userId,
        locked.project,
      );
      return {
        task: locked.task,
        effectiveProject: locked.project,
        role,
        lockedById: locked.lockedById,
      };
    }

    const task = await repos.tasks.findById(taskId);
    if (!task) {
      return null;
    }
    if (workspaceFilter && task.workspaceId !== workspaceFilter) {
      return null;
    }
    const resolved = await resolveTaskEffectiveProject(repos, task);
    if (!resolved) {
      return null;
    }
    const role = await resolveActorProjectRole(
      repos,
      actor.userId,
      resolved.project,
    );
    return { task, effectiveProject: resolved.project, role };
  }

  async function resolveTaskRefInTx<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    taskRef: string,
    options?: { workspaceId?: WorkspaceId; lockForWrite?: boolean },
  ): Promise<
    | { found: true; ctx: ResolvedTaskContext }
    | {
        found: false;
        failure: WorkUseCaseResult<T>;
        deniedTarget?: ResolvedTaskContext;
      }
  > {
    const trimmed = typeof taskRef === "string" ? taskRef.trim() : "";
    if (!trimmed) {
      return { found: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }

    if (isValidEntityId("tsk", trimmed)) {
      const ctx = await loadTaskContextInTx(
        repos,
        actor,
        trimmed,
        options?.workspaceId,
        { lockForWrite: options?.lockForWrite },
      );
      if (!ctx) {
        return {
          found: false,
          failure: fail(404, "NOT_FOUND", "error.notFound"),
        };
      }
      return { found: true, ctx };
    }

    const parsedKey = parseIssueKey(trimmed);
    if (!parsedKey) {
      return { found: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }

    if (options?.workspaceId) {
      const taskId = await repos.issueKeys.findTaskIdByWorkspaceKey(
        options.workspaceId,
        parsedKey.prefix,
        parsedKey.number,
      );
      if (!taskId) {
        return {
          found: false,
          failure: fail(404, "NOT_FOUND", "error.notFound"),
        };
      }
      const ctx = await loadTaskContextInTx(
        repos,
        actor,
        taskId,
        options.workspaceId,
        { lockForWrite: options.lockForWrite },
      );
      if (!ctx) {
        return {
          found: false,
          failure: fail(404, "NOT_FOUND", "error.notFound"),
        };
      }
      return { found: true, ctx };
    }

    const summaries = actor.userId
      ? await repos.memberships.listSummariesForUser(actor.userId)
      : [];
    if (summaries.length === 0) {
      return { found: false, failure: fail(404, "NOT_FOUND", "error.notFound") };
    }

    const candidates = await repos.issueKeys.findTaskIdsByWorkspacesAndKey(
      summaries.map((s) => s.workspaceId),
      parsedKey.prefix,
      parsedKey.number,
    );
    const readable: ResolvedTaskContext[] = [];
    const denied: ResolvedTaskContext[] = [];
    for (const candidate of candidates) {
      const ctx = await loadTaskContextInTx(
        repos,
        actor,
        candidate.taskId,
        candidate.workspaceId,
      );
      if (!ctx) {
        continue;
      }
      if (canReadProject(ctx.role)) {
        readable.push(ctx);
      } else {
        denied.push(ctx);
      }
    }

    if (readable.length === 1) {
      const chosen = readable[0]!;
      if (options?.lockForWrite) {
        const lockedCtx = await loadTaskContextInTx(
          repos,
          actor,
          chosen.task.id,
          chosen.task.workspaceId,
          { lockForWrite: true },
        );
        if (!lockedCtx) {
          return {
            found: false,
            failure: fail(404, "NOT_FOUND", "error.notFound"),
          };
        }
        if (!canReadProject(lockedCtx.role)) {
          return {
            found: false,
            failure: fail(404, "NOT_FOUND", "error.notFound"),
            deniedTarget: lockedCtx,
          };
        }
        return { found: true, ctx: lockedCtx };
      }
      return { found: true, ctx: chosen };
    }
    if (readable.length > 1) {
      return {
        found: false,
        failure: fail(409, "CONFLICT", "error.ambiguousIssueKey"),
      };
    }
    return {
      found: false,
      failure: fail(404, "NOT_FOUND", "error.notFound"),
      deniedTarget: denied[0],
    };
  }

  async function verifyCrossProjectParentReadableInTx<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    parentTaskId: TaskPublicId,
    parentProject: ProjectRecord,
  ): Promise<WorkUseCaseResult<T> | null> {
    const parentRole = await resolveActorProjectRole(
      repos,
      actor.userId,
      parentProject,
    );
    const parentAuthz = await evaluateProjectAuthz(
      repos,
      actor,
      parentProject,
      {
        resourceType: "task",
        resourceId: parentTaskId,
        action: "read",
        legacyAllowed: canReadProject(parentRole),
      },
    );
    if (!parentAuthz.allowed) {
      await appendOutbox(repos, {
        workspaceId: parentProject.workspaceId,
        projectId: parentProject.id,
        eventType: "task.read.denied",
        action: "task.read",
        outcome: "denied",
        actor,
        targetType: "task",
        targetId: parentTaskId,
        reasonCode: parentAuthz.deniedByDualEnforcement
          ? "ACCESSKIT_DUAL_DENY"
          : "FORBIDDEN",
        payload: {
          taskId: parentTaskId,
          projectId: parentProject.id,
          ...(parentAuthz.deniedByDualEnforcement
            ? {
                accessKitReasonCode: parentAuthz.reasonCode,
                policyRevision: parentAuthz.policyRevision,
              }
            : {}),
        },
      });
      return fail(404, "NOT_FOUND", "error.notFound");
    }
    return null;
  }

  /**
   * Rebalances sibling `sort_order` keys in a dedicated transaction that acquires
   * `projects` row `FOR UPDATE` from the very start (strict `project -> task` lock
   * order, avoiding `FOR KEY SHARE` -> `FOR UPDATE` upgrade deadlocks). Does NOT
   * increment `tasks.version`.
   */
  async function rebalanceSiblingsInOwnTx(
    projectId: ProjectId,
    parentTaskId: TaskPublicId | null,
  ): Promise<void> {
    await trackedUow.run(async (repos) => {
      const project = await repos.projects.findByIdForUpdate(projectId);
      if (!project) {
        return;
      }
      const siblings = parentTaskId
        ? await repos.tasks.listSubtasks(parentTaskId)
        : await repos.tasks.listTopLevelByProject(projectId);
      if (siblings.length === 0) {
        return;
      }
      const locked = await repos.tasks.lockByIdsForUpdate(
        siblings.map((t) => t.id),
      );
      if (locked.length === 0) {
        return;
      }
      const ordered = locked.sort((a, b) => {
        if (a.sortOrder !== b.sortOrder) {
          return a.sortOrder < b.sortOrder ? -1 : 1;
        }
        return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
      });
      const freshKeys = generateInitialSortOrders(ordered.length);
      const nowIso = deps.clock.now().toISOString();
      await repos.tasks.bulkUpdateSortOrders(
        ordered.map((task, idx) => ({ id: task.id, sortOrder: freshKeys[idx]! })),
        nowIso,
      );
    });
  }

  async function checkAuditBackpressure<T>(
    operation: HighRiskAuditOperation,
    outbox?: OutboxRepository,
  ): Promise<Extract<WorkUseCaseResult<T>, { ok: false }> | null> {
    if (!deps.auditBackpressure) {
      return null;
    }
    return deps.auditBackpressure.assertAllowed<T>(
      operation,
      outbox ? { outbox } : undefined,
    );
  }

  return {
    deps,
    trackedUow,
    checkAuditBackpressure,
    appendOutbox,
    rebalanceSiblingsInOwnTx,
    lockTaskChainInTx,
    collectDescendantsInTx,
    collectAllDescendantsInTx,
    collectSameProjectDescendantsInTx,
    propagateSectionToLockedSameProjectDescendantsInTx,
    collectProjectTasksInTx,
    resolveProjectRefInTx,
    resolveReadableProjectRefInTx,
    evaluateProjectAuthz,
    buildVisibleProjectDtosInTx,
    buildProjectTaskListInTx,
    loadTaskContextInTx,
    resolveTaskRefInTx,
    verifyCrossProjectParentReadableInTx,
  };
}

export type WorkRuntime = ReturnType<typeof createWorkRuntime>;
