import { statusExpression, statusFieldsEnabled } from "./status-values.js";
import type {
  CycleTaskStatsRow,
  DevFlowRepository,
  GithubWebhookDeliveryRecord,
  ProjectCycleRecord,
  ProjectGithubWebhookRecord,
  TaskGithubLinkRecord,
  TaskRecord,
  UpdateProjectCycleResult,
  UpsertProjectGithubWebhookInput,
  UpsertProjectGithubWebhookResult,
} from "@prood/application";
import type {
  CycleId,
  GithubLinkKind,
  GithubLinkState,
  GithubWebhookDeliveryId,
  GithubWebhookId,
  ProjectCycleStatus,
  ProjectId,
  StatusId,
  TaskGithubLinkId,
  TaskKind,
  TaskPublicId,
  TaskTriageState,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { sql, type Selectable } from "kysely";
import type {
  GithubWebhookDeliveryTable,
  ProjectCycleTable,
  ProjectGithubWebhookTable,
  TaskGithubLinkTable,
  TaskTable,
} from "../schema.js";
import { buildProjectTaskScopeCondition } from "../task-filter.js";
import { IN_CLAUSE_BATCH_SIZE, type KyselyRepoContext, runQuery } from "./shared.js";

function toProjectCycleRecord(
  row: Selectable<ProjectCycleTable>,
): ProjectCycleRecord {
  return {
    id: row.id as CycleId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    number: Number(row.number),
    name: row.name,
    description: row.description,
    startsOn: row.starts_on,
    endsOn: row.ends_on,
    status: row.status as ProjectCycleStatus,
    completedAt: row.completed_at,
    version: Number(row.version),
    deletedAt: row.deleted_at,
    createdBy: row.created_by as UserId | null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProjectGithubWebhookRecord(
  row: Selectable<ProjectGithubWebhookTable>,
): ProjectGithubWebhookRecord {
  return {
    id: row.id as GithubWebhookId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    repositoryFullName: row.repository_full_name,
    secretEncrypted: row.secret_encrypted,
    secretHint: row.secret_hint,
    enabled: Boolean(row.enabled),
    prOpenedStatusId: row.pr_opened_status_id as StatusId | null,
    prMergedStatusId: row.pr_merged_status_id as StatusId | null,
    issueClosedStatusId: row.issue_closed_status_id as StatusId | null,
    triageNewIssues: Boolean(row.triage_new_issues),
    version: Number(row.version),
    createdBy: row.created_by as UserId | null,
    updatedBy: row.updated_by as UserId | null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function parseJsonIdArray(raw: string): TaskPublicId[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is TaskPublicId => typeof item === "string")
      : [];
  } catch {
    return [];
  }
}

function toGithubWebhookDeliveryRecord(
  row: Selectable<GithubWebhookDeliveryTable>,
): GithubWebhookDeliveryRecord {
  return {
    id: row.id as GithubWebhookDeliveryId,
    webhookId: row.webhook_id as GithubWebhookId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    deliveryId: row.delivery_id,
    eventName: row.event_name,
    action: row.action,
    repositoryFullName: row.repository_full_name,
    payloadSha256: row.payload_sha256,
    outcome: row.outcome as GithubWebhookDeliveryRecord["outcome"],
    matchedTaskIds: parseJsonIdArray(row.matched_task_ids_json),
    transitionedTaskIds: parseJsonIdArray(row.transitioned_task_ids_json),
    createdTaskId: row.created_task_id as TaskPublicId | null,
    summary: row.summary,
    receivedAt: row.received_at,
    processedAt: row.processed_at,
  };
}

function toTaskGithubLinkRecord(
  row: Selectable<TaskGithubLinkTable>,
): TaskGithubLinkRecord {
  return {
    id: row.id as TaskGithubLinkId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    taskId: row.task_id as TaskPublicId,
    kind: row.kind as GithubLinkKind,
    repositoryFullName: row.repository_full_name,
    number: Number(row.number),
    title: row.title,
    state: row.state as GithubLinkState,
    url: row.url,
    branchName: row.branch_name,
    lastEventAt: row.last_event_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toTaskRecord(row: Selectable<TaskTable> & { resolved_status_id?: string | null }): TaskRecord {
  const ext = row as {
    version?: number;
    subject_content_version?: number;
    section_id?: string | null;
    start_on?: string | null;
    sort_order?: string;
    task_kind?: string;
    progress?: number;
    cycle_id?: string | null;
    triage_state?: string;
    triage_snoozed_until?: string | null;
    triage_merged_into_task_id?: string | null;
    triage_decided_by?: string | null;
    triage_decided_at?: string | null;
    deleted_at?: string | null;
    deleted_batch_id?: string | null;
  };
  return {
    version: Number(ext.version ?? 1),
    subjectContentVersion: Number(ext.subject_content_version ?? 1),
    id: row.id as TaskPublicId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId | null,
    parentTaskId: row.parent_task_id as TaskPublicId | null,
    statusId: (row.resolved_status_id !== undefined ? row.resolved_status_id : row.status_id) as StatusId | null,
    sectionId: (ext.section_id as TaskRecord["sectionId"]) ?? null,
    title: row.title,
    description: row.description,
    assigneeId: row.assignee_id as UserId | null,
    createdBy: row.created_by as UserId | null,
    startOn: ext.start_on ?? null,
    dueOn: row.due_on,
    completedAt: row.completed_at,
    position: Number(row.position),
    sortOrder: ext.sort_order ?? "",
    taskKind: (ext.task_kind as TaskKind | undefined) ?? "task",
    progress: Number(ext.progress ?? 0),
    cycleId: (ext.cycle_id as CycleId | null | undefined) ?? null,
    triageState:
      (ext.triage_state as TaskTriageState | undefined) ?? "none",
    triageSnoozedUntil: ext.triage_snoozed_until ?? null,
    triageMergedIntoTaskId:
      (ext.triage_merged_into_task_id as TaskPublicId | null | undefined) ??
      null,
    triageDecidedBy:
      (ext.triage_decided_by as UserId | null | undefined) ?? null,
    triageDecidedAt: ext.triage_decided_at ?? null,
    deletedAt: ext.deleted_at ?? null,
    deletedBatchId: ext.deleted_batch_id ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Builds Kysely repository for Stage 5B PR 40 Dev Flow tables
 * (`project_cycles`, `project_github_webhooks`, `github_webhook_deliveries`,
 * `task_github_links`) plus cycle/triage task queries.
 */
export function createDevFlowRepositories(ctx: KyselyRepoContext): {
  devFlow: DevFlowRepository;
} {
  const { executor, mapError, assertActive, driver } = ctx;

  const devFlow: DevFlowRepository = {
    async listCyclesByProject(
      projectId: ProjectId,
    ): Promise<ProjectCycleRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_cycles")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("deleted_at", "is", null)
            .orderBy("number", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toProjectCycleRecord);
    },

    async findCycleById(
      cycleId: CycleId,
      options?: {
        readonly forUpdate?: boolean;
        readonly includeDeleted?: boolean;
      },
    ): Promise<ProjectCycleRecord | null> {
      const row = await runQuery(
        () => {
          let q = executor
            .selectFrom("project_cycles")
            .selectAll()
            .where("id", "=", cycleId);
          if (!options?.includeDeleted) {
            q = q.where("deleted_at", "is", null);
          }
          if (driver === "postgres" && options?.forUpdate) {
            q = q.forUpdate();
          }
          return q.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toProjectCycleRecord(row) : null;
    },

    async findActiveCycleByProject(
      projectId: ProjectId,
    ): Promise<ProjectCycleRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_cycles")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("status", "=", "active")
            .where("deleted_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectCycleRecord(row) : null;
    },

    async countActiveCyclesByProject(projectId: ProjectId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_cycles")
            .select((eb) => eb.fn.countAll<number | string>().as("cnt"))
            .where("project_id", "=", projectId)
            .where("deleted_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.cnt ?? 0);
    },

    async allocateNextCycleNumber(projectId: ProjectId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_cycles")
            .select((eb) =>
              eb.fn.max<number | string | null>("number").as("max_num"),
            )
            .where("project_id", "=", projectId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.max_num ?? 0) + 1;
    },

    async createCycle(
      input: Omit<ProjectCycleRecord, "deletedAt">,
    ): Promise<ProjectCycleRecord | "active_cycle_conflict"> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_cycles")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              number: input.number,
              name: input.name,
              description: input.description,
              starts_on: input.startsOn,
              ends_on: input.endsOn,
              status: input.status,
              completed_at: input.completedAt,
              version: input.version,
              deleted_at: null,
              created_by: input.createdBy,
              created_at: input.createdAt,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) => oc.doNothing())
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) {
        return "active_cycle_conflict";
      }
      return toProjectCycleRecord(row);
    },

    async updateCycle(
      cycleId: CycleId,
      input: {
        expectedVersion: number;
        name?: string;
        description?: string;
        startsOn?: string;
        endsOn?: string;
        status?: ProjectCycleStatus;
        completedAt?: string | null;
        updatedAt: string;
      },
    ): Promise<UpdateProjectCycleResult> {
      const patch: Record<string, unknown> = {
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.description !== undefined) patch.description = input.description;
      if (input.startsOn !== undefined) patch.starts_on = input.startsOn;
      if (input.endsOn !== undefined) patch.ends_on = input.endsOn;
      if (input.status !== undefined) patch.status = input.status;
      if (input.completedAt !== undefined) {
        patch.completed_at = input.completedAt;
      }

      const row = await runQuery(
        () =>
          executor
            .updateTable("project_cycles")
            .set({ ...patch, version: sql<number>`version + 1` })
            .where("id", "=", cycleId)
            .where("version", "=", input.expectedVersion)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (row) {
        return { kind: "updated", cycle: toProjectCycleRecord(row) };
      }
      const current = await devFlow.findCycleById(cycleId);
      if (!current) {
        return { kind: "not_found" };
      }
      return { kind: "version_conflict" };
    },

    async softDeleteCycle(
      cycleId: CycleId,
      expectedVersion: number,
      deletedAt: string,
    ): Promise<UpdateProjectCycleResult> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("project_cycles")
            .set({
              deleted_at: deletedAt,
              updated_at: deletedAt,
              version: sql<number>`version + 1`,
            })
            .where("id", "=", cycleId)
            .where("version", "=", expectedVersion)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (row) {
        return { kind: "updated", cycle: toProjectCycleRecord(row) };
      }
      const current = await devFlow.findCycleById(cycleId);
      if (!current) {
        return { kind: "not_found" };
      }
      return { kind: "version_conflict" };
    },

    async countCycleTaskStats(
      _projectId: ProjectId,
      cycleIds: readonly CycleId[],
    ): Promise<Map<CycleId, CycleTaskStatsRow>> {
      const uniqueIds = Array.from(new Set(cycleIds));
      const result = new Map<CycleId, CycleTaskStatsRow>();
      if (uniqueIds.length === 0) {
        return result;
      }
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("tasks")
              .select([
                "tasks.cycle_id as cycle_id",
                sql<number | string>`COUNT(*)`.as("total_tasks"),
                sql<number | string>`COUNT(tasks.completed_at)`.as(
                  "completed_tasks",
                ),
              ])
              .where("tasks.cycle_id", "in", chunk)
              .where("tasks.deleted_at", "is", null)
              .groupBy("tasks.cycle_id")
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          if (!row.cycle_id) continue;
          const cid = row.cycle_id as CycleId;
          result.set(cid, {
            cycleId: cid,
            totalTasks: Number(row.total_tasks ?? 0),
            completedTasks: Number(row.completed_tasks ?? 0),
          });
        }
      }
      return result;
    },

    async clearCycleOnTasks(
      cycleId: CycleId,
      updatedAt: string,
    ): Promise<number> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({
              cycle_id: null,
              updated_at: updatedAt,
              version: sql<number>`version + 1`,
            })
            .where("cycle_id", "=", cycleId)
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return updated.length;
    },

    async clearCycleOnTasksWithIds(
      cycleId: CycleId,
      updatedAt: string,
    ): Promise<{ clearedCount: number; activeTaskIds: TaskPublicId[] }> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({
              cycle_id: null,
              updated_at: updatedAt,
              version: sql<number>`version + 1`,
            })
            .where("cycle_id", "=", cycleId)
            .returning(["id", "deleted_at"])
            .execute(),
        mapError,
        assertActive,
      );
      return {
        clearedCount: updated.length,
        activeTaskIds: updated
          .filter((r) => r.deleted_at === null)
          .map((r) => r.id as TaskPublicId),
      };
    },

    async listIncompleteTasksInCycle(
      _projectId: ProjectId,
      cycleId: CycleId,
    ): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll("tasks")
            .select(statusExpression(statusFieldsEnabled(ctx)).as("resolved_status_id"))
            .where("tasks.cycle_id", "=", cycleId)
            .where("tasks.deleted_at", "is", null)
            .where("tasks.completed_at", "is", null)
            .orderBy("tasks.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async moveTasksToCycle(
      taskIds: readonly TaskPublicId[],
      toCycleId: CycleId,
      updatedAt: string,
    ): Promise<number> {
      const uniqueIds = Array.from(new Set(taskIds));
      if (uniqueIds.length === 0) {
        return 0;
      }
      let moved = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                cycle_id: toCycleId,
                updated_at: updatedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .returning("id")
              .execute(),
          mapError,
          assertActive,
        );
        moved += rows.length;
      }
      return moved;
    },

    async moveTasksToCycleWithIds(input: {
      taskIds: readonly TaskPublicId[];
      fromCycleId: CycleId;
      toCycleId: CycleId;
      updatedAt: string;
    }): Promise<TaskPublicId[]> {
      const uniqueIds = Array.from(new Set(input.taskIds));
      if (uniqueIds.length === 0) {
        return [];
      }
      const movedIds: TaskPublicId[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                cycle_id: input.toCycleId,
                updated_at: input.updatedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("cycle_id", "=", input.fromCycleId)
              .where("completed_at", "is", null)
              .where("deleted_at", "is", null)
              .returning("id")
              .execute(),
          mapError,
          assertActive,
        );
        for (const r of rows) {
          movedIds.push(r.id as TaskPublicId);
        }
      }
      return movedIds;
    },

    async listTriageTasks(input: {
      projectId: ProjectId;
      state: "pending" | "snoozed" | "accepted" | "declined" | "merged" | "all";
      todayIso: string;
      before?: { createdAt: string; id: string };
      limit: number;
    }): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () => {
          let q = executor
            .selectFrom("tasks")
            .selectAll("tasks")
            .select(statusExpression(statusFieldsEnabled(ctx)).as("resolved_status_id"))
            .where(buildProjectTaskScopeCondition(input.projectId, true, driver))
            .where("tasks.deleted_at", "is", null);

          if (input.state === "pending") {
            q = q.where((eb) =>
              eb.or([
                eb("tasks.triage_state", "=", "pending"),
                eb.and([
                  eb("tasks.triage_state", "=", "snoozed"),
                  eb("tasks.triage_snoozed_until", "is not", null),
                  eb("tasks.triage_snoozed_until", "<=", input.todayIso),
                ]),
              ]),
            );
          } else if (input.state === "snoozed") {
            q = q
              .where("tasks.triage_state", "=", "snoozed")
              .where((eb) =>
                eb.or([
                  eb("tasks.triage_snoozed_until", "is", null),
                  eb("tasks.triage_snoozed_until", ">", input.todayIso),
                ]),
              );
          } else if (input.state === "all") {
            q = q.where("tasks.triage_state", "!=", "none");
          } else {
            q = q.where("tasks.triage_state", "=", input.state);
          }
          const before = input.before;
          if (before) {
            q = q.where(eb => eb.or([
              eb("tasks.created_at", "<", before.createdAt),
              eb.and([eb("tasks.created_at", "=", before.createdAt), eb("tasks.id", "<", before.id)]),
            ]));
          }

          return q
            .orderBy("tasks.created_at", "desc")
            .orderBy("tasks.id", "desc")
            .limit(input.limit)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async countTriageQueue(
      projectId: ProjectId,
      todayIso: string,
    ): Promise<{ pending: number; snoozed: number; totalQueue: number }> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .select([
              sql<number | string>`COALESCE(SUM(CASE WHEN tasks.triage_state = 'pending' OR (tasks.triage_state = 'snoozed' AND tasks.triage_snoozed_until IS NOT NULL AND tasks.triage_snoozed_until <= ${todayIso}) THEN 1 ELSE 0 END), 0)`.as(
                "pending_count",
              ),
              sql<number | string>`COALESCE(SUM(CASE WHEN tasks.triage_state = 'snoozed' AND (tasks.triage_snoozed_until IS NULL OR tasks.triage_snoozed_until > ${todayIso}) THEN 1 ELSE 0 END), 0)`.as(
                "snoozed_count",
              ),
            ])
            .where(buildProjectTaskScopeCondition(projectId, true, driver))
            .where("tasks.deleted_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      const pending = Number(row?.pending_count ?? 0);
      const snoozed = Number(row?.snoozed_count ?? 0);
      return {
        pending,
        snoozed,
        totalQueue: pending + snoozed,
      };
    },

    async findWebhookById(
      webhookId: GithubWebhookId,
      options?: { readonly forUpdate?: boolean },
    ): Promise<ProjectGithubWebhookRecord | null> {
      const row = await runQuery(
        () => {
          let q = executor
            .selectFrom("project_github_webhooks")
            .selectAll()
            .where("id", "=", webhookId);
          if (driver === "postgres" && options?.forUpdate) {
            q = q.forUpdate();
          }
          return q.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toProjectGithubWebhookRecord(row) : null;
    },

    async findWebhookByProject(
      projectId: ProjectId,
      options?: { readonly forUpdate?: boolean },
    ): Promise<ProjectGithubWebhookRecord | null> {
      const row = await runQuery(
        () => {
          let q = executor
            .selectFrom("project_github_webhooks")
            .selectAll()
            .where("project_id", "=", projectId);
          if (driver === "postgres" && options?.forUpdate) {
            q = q.forUpdate();
          }
          return q.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toProjectGithubWebhookRecord(row) : null;
    },

    async upsertWebhook(
      input: UpsertProjectGithubWebhookInput,
    ): Promise<UpsertProjectGithubWebhookResult> {
      const existing = await devFlow.findWebhookByProject(input.projectId, {
        forUpdate: true,
      });
      if (!existing) {
        if (!input.secretEncrypted || !input.secretHint) {
          return { kind: "secret_required" };
        }
        const inserted = await runQuery(
          () =>
            executor
              .insertInto("project_github_webhooks")
              .values({
                id: input.id,
                workspace_id: input.workspaceId,
                project_id: input.projectId,
                repository_full_name: input.repositoryFullName,
                secret_encrypted: input.secretEncrypted!,
                secret_hint: input.secretHint!,
                enabled: input.enabled ? 1 : 0,
                pr_opened_status_id: input.prOpenedStatusId,
                pr_merged_status_id: input.prMergedStatusId,
                issue_closed_status_id: input.issueClosedStatusId,
                triage_new_issues: input.triageNewIssues ? 1 : 0,
                version: 1,
                created_by: input.actorUserId,
                updated_by: input.actorUserId,
                created_at: input.nowIso,
                updated_at: input.nowIso,
              })
              .onConflict((oc) => oc.column("project_id").doNothing())
              .returningAll()
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (!inserted) {
          return { kind: "version_conflict" };
        }
        return {
          kind: "upserted",
          webhook: toProjectGithubWebhookRecord(inserted),
        };
      }

      if (
        input.expectedVersion !== undefined &&
        existing.version !== input.expectedVersion
      ) {
        return { kind: "version_conflict" };
      }

      const patch: Record<string, unknown> = {
        repository_full_name: input.repositoryFullName,
        enabled: input.enabled ? 1 : 0,
        pr_opened_status_id: input.prOpenedStatusId,
        pr_merged_status_id: input.prMergedStatusId,
        issue_closed_status_id: input.issueClosedStatusId,
        triage_new_issues: input.triageNewIssues ? 1 : 0,
        updated_by: input.actorUserId,
        updated_at: input.nowIso,
      };
      if (
        input.secretEncrypted !== undefined &&
        input.secretHint !== undefined
      ) {
        patch.secret_encrypted = input.secretEncrypted;
        patch.secret_hint = input.secretHint;
      }

      const updated = await runQuery(
        () =>
          executor
            .updateTable("project_github_webhooks")
            .set({ ...patch, version: sql<number>`version + 1` })
            .where("id", "=", existing.id)
            .where("version", "=", existing.version)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!updated) {
        return { kind: "version_conflict" };
      }
      return {
        kind: "upserted",
        webhook: toProjectGithubWebhookRecord(updated),
      };
    },

    async deleteWebhook(
      projectId: ProjectId,
      expectedVersion: number,
    ): Promise<"deleted" | "not_found" | "version_conflict"> {
      const existing = await devFlow.findWebhookByProject(projectId, {
        forUpdate: true,
      });
      if (!existing) {
        return "not_found";
      }
      if (existing.version !== expectedVersion) {
        return "version_conflict";
      }
      await runQuery(
        () =>
          executor
            .deleteFrom("project_github_webhooks")
            .where("id", "=", existing.id)
            .execute(),
        mapError,
        assertActive,
      );
      return "deleted";
    },

    async findDeliveryByWebhookAndDeliveryId(
      webhookId: GithubWebhookId,
      deliveryId: string,
    ): Promise<GithubWebhookDeliveryRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("github_webhook_deliveries")
            .selectAll()
            .where("webhook_id", "=", webhookId)
            .where("delivery_id", "=", deliveryId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toGithubWebhookDeliveryRecord(row) : null;
    },

    async tryInsertDelivery(
      input: GithubWebhookDeliveryRecord,
    ): Promise<GithubWebhookDeliveryRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("github_webhook_deliveries")
            .values({
              id: input.id,
              webhook_id: input.webhookId,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              delivery_id: input.deliveryId,
              event_name: input.eventName,
              action: input.action,
              repository_full_name: input.repositoryFullName,
              payload_sha256: input.payloadSha256,
              outcome: input.outcome,
              matched_task_ids_json: JSON.stringify(input.matchedTaskIds),
              transitioned_task_ids_json: JSON.stringify(
                input.transitionedTaskIds,
              ),
              created_task_id: input.createdTaskId,
              summary: input.summary,
              received_at: input.receivedAt,
              processed_at: input.processedAt,
            })
            .onConflict((oc) =>
              oc.columns(["webhook_id", "delivery_id"]).doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toGithubWebhookDeliveryRecord(row) : null;
    },

    async updateDeliveryOutcome(
      id: GithubWebhookDeliveryId,
      input: {
        outcome: "processed" | "ignored" | "failed";
        matchedTaskIds: readonly TaskPublicId[];
        transitionedTaskIds: readonly TaskPublicId[];
        createdTaskId: TaskPublicId | null;
        summary: string | null;
        processedAt: string;
      },
    ): Promise<void> {
      await runQuery(
        () =>
          executor
            .updateTable("github_webhook_deliveries")
            .set({
              outcome: input.outcome,
              matched_task_ids_json: JSON.stringify(input.matchedTaskIds),
              transitioned_task_ids_json: JSON.stringify(
                input.transitionedTaskIds,
              ),
              created_task_id: input.createdTaskId,
              summary: input.summary,
              processed_at: input.processedAt,
            })
            .where("id", "=", id)
            .execute(),
        mapError,
        assertActive,
      );
    },

    async listDeliveriesByProject(
      projectId: ProjectId,
      limit: number,
    ): Promise<GithubWebhookDeliveryRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("github_webhook_deliveries")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("received_at", "desc")
            .orderBy("id", "desc")
            .limit(limit)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toGithubWebhookDeliveryRecord);
    },

    async purgeDeliveriesBefore(
      beforeIso: string,
      limit = 500,
    ): Promise<number> {
      const bounded = Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return 0;
      }
      // Scrub non-essential business metadata from terminal deliveries while
      // retaining (webhook_id, delivery_id, payload_sha256, outcome) so webhook
      // replay protection never regresses.
      const eligible = sql`
        outcome IN ('processed', 'ignored', 'failed')
        AND COALESCE(processed_at, received_at) < ${beforeIso}
        AND (
          summary IS NOT NULL
          OR matched_task_ids_json <> '[]'
          OR transitioned_task_ids_json <> '[]'
          OR created_task_id IS NOT NULL
          OR action IS NOT NULL
          OR repository_full_name IS NOT NULL
        )
      `;
      const res = await runQuery(
        () => sql<{ id: string }>`
          UPDATE github_webhook_deliveries
          SET summary = NULL,
              matched_task_ids_json = '[]',
              transitioned_task_ids_json = '[]',
              created_task_id = NULL,
              action = NULL,
              repository_full_name = NULL
          WHERE ${eligible}
            AND id IN (
              SELECT id
              FROM github_webhook_deliveries
              WHERE ${eligible}
              ORDER BY received_at ASC, id ASC
              LIMIT ${bounded}
            )
          RETURNING id
        `.execute(executor),
        mapError,
        assertActive,
      );
      return res.rows.length;
    },

    async upsertTaskGithubLink(
      input: TaskGithubLinkRecord,
    ): Promise<TaskGithubLinkRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_github_links")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              task_id: input.taskId,
              kind: input.kind,
              repository_full_name: input.repositoryFullName,
              number: input.number,
              title: input.title,
              state: input.state,
              url: input.url,
              branch_name: input.branchName,
              last_event_at: input.lastEventAt,
              created_at: input.createdAt,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc
                .columns([
                  "task_id",
                  "kind",
                  "repository_full_name",
                  "number",
                ])
                .doUpdateSet({
                  project_id: input.projectId,
                  title: input.title,
                  state: input.state,
                  url: input.url,
                  branch_name: input.branchName,
                  last_event_at: input.lastEventAt,
                  updated_at: input.updatedAt,
                }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskGithubLinkRecord(row);
    },

    async listTaskGithubLinks(
      taskId: TaskPublicId,
    ): Promise<TaskGithubLinkRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_github_links")
            .selectAll()
            .where("task_id", "=", taskId)
            .orderBy("last_event_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskGithubLinkRecord);
    },

    async findLinkedTaskIdsByGithubRef(
      projectId: ProjectId,
      kind: GithubLinkKind,
      repositoryFullName: string,
      number: number,
    ): Promise<TaskPublicId[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_github_links")
            .select("task_id")
            .where("project_id", "=", projectId)
            .where("kind", "=", kind)
            .where("repository_full_name", "=", repositoryFullName)
            .where("number", "=", number)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => r.task_id as TaskPublicId);
    },

    async updateTaskGithubLinksProject(
      taskIds: readonly TaskPublicId[],
      projectId: ProjectId,
      updatedAt: string,
    ): Promise<void> {
      const uniqueIds = Array.from(new Set(taskIds));
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .updateTable("task_github_links")
              .set({
                project_id: projectId,
                updated_at: updatedAt,
              })
              .where("task_id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },
  };

  return { devFlow };
}
