import type { AppliedTaskFilterDto, TaskDto } from "@prood/contracts";
import {
  formatBranchName,
  formatIssueKey,
  resolveEffectiveProjectRole,
  TASK_ASSIGNEE_UNASSIGNED_TOKEN,
  TASK_CYCLE_NONE_TOKEN,
  TASK_SECTION_NONE_TOKEN,
  TASK_STATUS_NONE_TOKEN,
  type AuditActorContext,
  type CustomFieldId,
  type CustomFieldValue,
  type CycleId,
  type ProjectId,
  type ProjectRole,
  type ResolvedTaskFilter,
  type SectionId,
  type StatusCategory,
  type StatusId,
  type TaskPublicId,
  type TaskTriageState,
  type UserId,
  type WorkspaceRole,
} from "@prood/domain";
import type {
  AuthorizationEvaluatorPort,
  AuthzAction,
  AuthzEntryPoint,
  AuthzResourceType,
} from "./authz-port.js";
import type {
  CustomFieldDefinitionRecord,
  ProjectRecord,
  ProjectStatusRecord,
  TaskIssueKeyView,
  TaskRecord,
  TransactionRepositories,
} from "./persistence.js";

export const MAX_PARENT_HOPS = 16;

// Inherited tasks follow the same rule whether live at move time or later
// restored from trash. Call only for a previously assigned status.
export function movedSubtaskStatusResolver(target: readonly ProjectStatusRecord[]) {
  const byCategory = new Map<StatusCategory, StatusId>();
  for (const stage of target) {
    if (!byCategory.has(stage.category)) byCategory.set(stage.category, stage.id);
  }
  return (source: ProjectStatusRecord | undefined | null) =>
    (source && byCategory.get(source.category)) ?? target[0]?.id ?? null;
}

/**
 * Resolves a user's effective role on a project, combining workspace and
 * project-level memberships.
 */
export async function resolveActorProjectRole(
  repos: TransactionRepositories,
  userId: UserId | null,
  project: ProjectRecord,
): Promise<ProjectRole | null> {
  return (await resolveActorProjectContext(repos, userId, project))?.role ?? null;
}

/** Reuse the same membership snapshot for multiple checks in one transaction. */
export async function resolveActorProjectContext(
  repos: TransactionRepositories,
  userId: UserId | null,
  project: ProjectRecord,
) {
  if (!userId) {
    return null;
  }
  const user = await repos.users.findById(userId);
  if (!user || user.disabledAt != null) {
    return null;
  }
  const workspaceMembership = await repos.memberships.findByWorkspaceAndUser(
    project.workspaceId,
    userId,
  );
  if (!workspaceMembership) {
    return null;
  }
  const projectMembership = await repos.projects.findMembership(
    project.id,
    userId,
  );
  const preloadedContext = {
    actorActive: true,
    workspaceRole: workspaceMembership.role,
    projectMembershipRole: projectMembership?.role ?? null,
  };
  return {
    role: resolveEffectiveProjectRole({
      workspaceRole: preloadedContext.workspaceRole,
      projectVisibility: project.visibility,
      projectMembershipRole: preloadedContext.projectMembershipRole,
    }),
    preloadedContext,
  };
}

/**
 * Resolves the effective project of a task, walking inherited parent links up
 * to `MAX_PARENT_HOPS`.
 */
export async function resolveTaskEffectiveProject(
  repos: TransactionRepositories,
  task: TaskRecord,
): Promise<{ project: ProjectRecord; depth: number } | null> {
  let current: TaskRecord | null = task;
  const visited = new Set<string>();
  for (let hop = 0; hop < MAX_PARENT_HOPS && current; hop += 1) {
    if (current.projectId) {
      const project = await repos.projects.findById(current.projectId);
      if (!project || project.workspaceId !== task.workspaceId) {
        return null;
      }
      return { project, depth: hop };
    }
    if (!current.parentTaskId || visited.has(current.parentTaskId)) {
      return null;
    }
    visited.add(current.id);
    const parent = await repos.tasks.findById(current.parentTaskId);
    if (!parent || parent.workspaceId !== task.workspaceId) {
      return null;
    }
    current = parent;
  }
  return null;
}

/**
 * Maps a persisted task row and resolved context fields into a public `TaskDto`.
 */
export function toTaskDto(
  task: TaskRecord,
  effectiveProjectId: ProjectId,
  issueKeyView: TaskIssueKeyView | null = null,
  showIssueKey = true,
  assigneeDisplayName?: string | null,
  approvalStatus?: import("@prood/domain").TaskApprovalStatus | null,
  customFields?: Record<string, CustomFieldValue>,
): TaskDto {
  const visibleKey = showIssueKey ? issueKeyView : null;
  return {
    id: task.id,
    version: task.version,
    workspaceId: task.workspaceId,
    projectId: task.projectId,
    effectiveProjectId,
    parentTaskId: task.parentTaskId,
    statusId: task.statusId,
    sectionId: task.sectionId,
    cycleId: task.cycleId,
    triageState: task.triageState,
    triageSnoozedUntil: task.triageSnoozedUntil,
    triageMergedIntoTaskId: task.triageMergedIntoTaskId,
    issueKey: visibleKey
      ? formatIssueKey(visibleKey.currentPrefix, visibleKey.issueNumber)
      : null,
    branchName: visibleKey
      ? formatBranchName(visibleKey.branchPrefix, visibleKey.issueNumber)
      : null,
    title: task.title,
    description: task.description,
    assigneeId: task.assigneeId,
    ...(assigneeDisplayName !== undefined ? { assigneeDisplayName } : {}),
    createdBy: task.createdBy,
    ...(task.workLogs?.length && { loggedHours: task.workLogs.reduce((n,l)=>n+Math.round(l.hours*100),0)/100 }),
    ...(task.actualHours != null ? { actualHours: task.actualHours } : {}),
    ...(task.estimateHours != null ? { estimateHours: task.estimateHours } : {}),
    startOn: task.startOn,
    dueOn: task.dueOn,
    completedAt: task.completedAt,
    position: task.position,
    sortOrder: task.sortOrder,
    taskKind: task.taskKind,
    progress: task.progress,
    ...(approvalStatus !== undefined ? { approvalStatus } : {}),
    ...(customFields && Object.keys(customFields).length > 0
      ? { customFields }
      : {}),
    createdAt: task.createdAt,
    updatedAt: task.updatedAt,
  };
}

/**
 * Batch-loads active custom-field values for tasks keyed by `task.id`.
 * Excludes soft-deleted fields or values from other projects (`SEC-07` parity).
 */
export async function hydrateTasksCustomFieldsInTx(
  repos: TransactionRepositories,
  tasks: ReadonlyArray<{
    readonly id: TaskPublicId;
    readonly effectiveProjectId: ProjectId;
  }>,
  includeStatus = false,
): Promise<Map<TaskPublicId, Record<string, CustomFieldValue>>> {
  if (tasks.length === 0) {
    return new Map();
  }
  const values = await repos.customFields.listValuesByTaskIds(
    tasks.map((task) => task.id), includeStatus,
  );
  if (values.length === 0) {
    return new Map();
  }

  const distinctProjectIds = Array.from(
    new Set(tasks.map((task) => task.effectiveProjectId)),
  );
  const activeDefsByProject = new Map<
    ProjectId,
    Map<CustomFieldId, CustomFieldDefinitionRecord>
  >();
  if (repos.customFields.listDefinitionsByProjectIds) {
    const batchedDefs = await repos.customFields.listDefinitionsByProjectIds(
      distinctProjectIds, { includeStatus },
    );
    for (const def of batchedDefs) {
      let map = activeDefsByProject.get(def.projectId);
      if (!map) {
        map = new Map<CustomFieldId, CustomFieldDefinitionRecord>();
        activeDefsByProject.set(def.projectId, map);
      }
      map.set(def.id, def);
    }
  } else {
    for (const projectId of distinctProjectIds) {
      const defs = await repos.customFields.listDefinitionsByProject(projectId, { includeStatus });
      activeDefsByProject.set(
        projectId,
        new Map(defs.map((def) => [def.id, def])),
      );
    }
  }

  const projectByTaskId = new Map<TaskPublicId, ProjectId>(
    tasks.map((task) => [task.id, task.effectiveProjectId]),
  );
  const result = new Map<TaskPublicId, Record<string, CustomFieldValue>>();

  for (const row of values) {
    const effectiveProjectId = projectByTaskId.get(row.taskId);
    if (!effectiveProjectId) {
      continue;
    }
    const def = activeDefsByProject.get(effectiveProjectId)?.get(row.fieldId);
    if (!def) {
      continue;
    }
    let hydrated: CustomFieldValue | undefined;
    switch (def.fieldType) {
      case "text":
        if (row.textValue !== null) hydrated = row.textValue;
        break;
      case "number":
        if (row.numberValue !== null) hydrated = row.numberValue;
        break;
      case "date":
        if (row.dateValue !== null) hydrated = row.dateValue;
        break;
      case "user":
        if (row.userValue !== null) hydrated = row.userValue;
        break;
      case "boolean":
        if (row.boolValue !== null) hydrated = row.boolValue;
        break;
      case "single_select":
        if (row.optionId !== null) hydrated = row.optionId;
        break;
      case "multi_select":
        if (row.multiOptionIds && row.multiOptionIds.length > 0) {
          hydrated = row.multiOptionIds;
        }
        break;
    }
    if (hydrated === undefined) {
      continue;
    }
    let entry = result.get(row.taskId);
    if (!entry) {
      entry = {};
      result.set(row.taskId, entry);
    }
    entry[def.id] = hydrated;
  }

  return result;
}

/**
 * Maps a resolved filter into the public response metadata contract.
 */
export function toAppliedTaskFilterDto(
  filter: ResolvedTaskFilter,
): AppliedTaskFilterDto {
  return {
    asOfDate: filter.asOfDate,
    timezone: filter.timezone,
    status: [
      ...(filter.status?.statusIds ?? []),
      ...(filter.status?.includeNoStatus ? [TASK_STATUS_NONE_TOKEN] : []),
    ],
    assignee: [
      ...(filter.assignee?.assigneeIds ?? []),
      ...(filter.assignee?.includeUnassigned
        ? [TASK_ASSIGNEE_UNASSIGNED_TOKEN]
        : []),
    ],
    ...(filter.source && { source: filter.source }),
    ...(filter.createdBy ? { createdBy: [...filter.createdBy.userIds] } : {}),
    dueBucket: [...filter.dueBuckets],
    ...(filter.taskKinds.length > 0
      ? { taskKind: [...filter.taskKinds] }
      : {}),
    ...(filter.cycle
      ? {
          cycle: [
            ...filter.cycle.cycleIds,
            ...(filter.cycle.includeNoCycle ? [TASK_CYCLE_NONE_TOKEN] : []),
          ],
        }
      : {}),
    ...(filter.triageStates && filter.triageStates.length > 0
      ? { triage: [...filter.triageStates] }
      : {}),
    ...(filter.section
      ? {
          section: [
            ...filter.section.sectionIds,
            ...(filter.section.includeNoSection
              ? [TASK_SECTION_NONE_TOKEN]
              : []),
          ],
        }
      : {}),
    completion: filter.completion,
    includeSubtasks: filter.includeSubtasks,
    ...(filter.customFields && filter.customFields.length > 0
      ? {
          customFields: filter.customFields.map((clause) => ({
            fieldId: clause.fieldId,
            rawValue: clause.isEmpty
              ? "__empty__"
              : clause.fieldType === "boolean"
                ? String(clause.boolValue)
                : String(
                    clause.textValue ??
                      clause.numberValue ??
                      clause.dateValue ??
                      clause.userValue ??
                      clause.optionId ??
                      "",
                  ),
          })),
        }
      : {}),
  };
}

/**
 * Loads display names for any non-null `assigneeId` values inside a transaction.
 */
export async function resolveAssigneeDisplayNames(
  repos: TransactionRepositories,
  tasks: readonly Pick<TaskRecord, "assigneeId">[],
): Promise<Map<UserId, string>> {
  const assigneeIds = tasks
    .map((task) => task.assigneeId)
    .filter((id): id is UserId => id !== null);
  if (assigneeIds.length === 0) {
    return new Map();
  }
  const usersById = await repos.users.findByIds(assigneeIds);
  const displayNames = new Map<UserId, string>();
  for (const [id, user] of usersById) {
    displayNames.set(id, user.displayName);
  }
  return displayNames;
}

export interface EvaluateProjectAuthzInput {
  evaluator: AuthorizationEvaluatorPort | undefined;
  repos: TransactionRepositories;
  actor: AuditActorContext;
  project: ProjectRecord;
  resourceType: AuthzResourceType;
  resourceId: string;
  resourceVersion?: string | number;
  action: AuthzAction;
  legacyAllowed: boolean;
  entryPoint?: AuthzEntryPoint;
  expectedAccessEpoch?: string;
  preloadedContext?: {
    readonly actorActive: boolean;
    readonly workspaceRole: WorkspaceRole | null;
    readonly projectMembershipRole: ProjectRole | null;
  };
}

export interface EvaluateProjectAuthzOutput {
  allowed: boolean;
  deniedByDualEnforcement: boolean;
  reasonCode?: string;
  policyRevision?: number;
}

function mapActorChannelToEntryPoint(
  channel: AuditActorContext["channel"],
): AuthzEntryPoint {
  switch (channel) {
    case "mcp":
      return "mcp";
    case "web":
      return "web";
    case "automation":
      return "worker";
    case "system":
      return "system";
    default:
      return "api";
  }
}

/**
 * Evaluates AccessKit Shadow / Dual Enforcement alongside Prood's legacy AuthZ decision.
 * When `evaluator` is absent or in `"off"` mode, returns `legacyAllowed` with zero DB overhead.
 */
export async function evaluateProjectAuthzInTx(
  input: EvaluateProjectAuthzInput,
): Promise<EvaluateProjectAuthzOutput> {
  const { evaluator } = input;
  if (!evaluator || evaluator.getMode() === "off") {
    return {
      allowed: input.legacyAllowed,
      deniedByDualEnforcement: false,
    };
  }

  let actorActive: boolean;
  let workspaceRole: WorkspaceRole | null;
  let projectMembershipRole: ProjectRole | null;
  if (input.preloadedContext) {
    actorActive = input.preloadedContext.actorActive;
    workspaceRole = input.preloadedContext.workspaceRole;
    projectMembershipRole = input.preloadedContext.projectMembershipRole;
  } else {
    const user = input.actor.userId
      ? await input.repos.users.findById(input.actor.userId)
      : null;
    actorActive = Boolean(user && user.disabledAt == null);
    const wsMembership =
      actorActive && input.actor.userId
        ? await input.repos.memberships.findByWorkspaceAndUser(
            input.project.workspaceId,
            input.actor.userId,
          )
        : null;
    const prjMembership =
      actorActive && input.actor.userId
        ? await input.repos.projects.findMembership(
            input.project.id,
            input.actor.userId,
          )
        : null;

    workspaceRole = wsMembership?.role ?? null;
    projectMembershipRole = prjMembership?.role ?? null;
  }
  const effectiveRole = actorActive
    ? resolveEffectiveProjectRole({
        workspaceRole,
        projectVisibility: input.project.visibility,
        projectMembershipRole,
      })
    : null;

  const accessEpoch = `v1:${workspaceRole ?? "none"}:${projectMembershipRole ?? "none"}:${actorActive ? "1" : "0"}`;
  const result = evaluator.evaluate({
    entryPoint:
      input.entryPoint ?? mapActorChannelToEntryPoint(input.actor.channel),
    action: input.action,
    resourceType: input.resourceType,
    resourceId: input.resourceId,
    resourceVersion:
      input.resourceVersion !== undefined
        ? String(input.resourceVersion)
        : String(input.project.version),
    workspaceId: input.project.workspaceId,
    projectVisibility: input.project.visibility,
    projectArchived: input.project.archivedAt !== null,
    projectDeleted: input.project.deletedAt !== null,
    actorUserId: input.actor.userId,
    actorType:
      input.actor.actorType === "user" || input.actor.actorType === "anonymous"
        ? "human"
        : "service",
    actorActive,
    workspaceRole,
    projectMembershipRole,
    effectiveRole,
    accessEpoch,
    expectedAccessEpoch: input.expectedAccessEpoch ?? accessEpoch,
    legacyAllowed: input.legacyAllowed,
  });

  return {
    allowed: result.allowed,
    deniedByDualEnforcement: result.deniedByDualEnforcement,
    reasonCode: result.reasonCode,
    policyRevision: result.policyRef?.revision,
  };
}
