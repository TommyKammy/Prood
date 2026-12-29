import { prepareContentPurge } from "./purge-content.js";
import { migrateStatusFilters } from "../status-fields.js";
import { statusExpression, statusFieldsEnabled, setStatusValues } from "./status-values.js";
import { type KyselyRepoContext, IN_CLAUSE_BATCH_SIZE, buildSqliteFtsMatch, computeTextMatchRank, escapeSqlLikePattern, escapeSqlPrefixPattern, hasProjectLifecycleColumns, runQuery } from "./shared.js";
import { syncTaskSources } from "../task-source-lifecycle.js";
import { sql } from "kysely";
import type {
  CreateIssueKeyNamespaceInput,
  CreateTaskDependencyInput,
  CreateTaskInput,
  CreateTaskIssueKeyInput,
  DashboardLayoutRecord,
  DashboardRepository,
  DashboardTaskAggregateRecord,
  IssueKeyNamespaceRecord,
  IssueKeyPrefixRecord,
  IssueKeyRepository,
  ProjectRepository,
  TaskDependencyRecord,
  TaskDependencyRepository,
  TaskIssueKeyView,
  TaskRecord,
  TaskRepository,
  UpdateIssueKeyNamespaceInput,
  UpdateTaskInput,
  UpsertDashboardLayoutInput,
} from "@prood/application";
import {
  compareSortOrder,
  normalizeSearchText,
  type CycleId,
  type NamespaceId,
  type ProjectId,
  type ResolvedTaskFilter,
  type SectionId,
  type StatusId,
  type TaskDependencyId,
  type TaskDueBucket,
  type TaskPublicId,
  type TaskTriageState,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  DashboardLayoutTable,
  IssueKeyNamespaceTable,
  IssueKeyPrefixTable,
  TaskDependencyTable,
  TaskTable,
} from "../schema.js";
import {
  buildProjectTaskScopeCondition,
  buildTaskCompletionCaseSql,
  buildTaskDueBucketCaseSql,
  buildTaskFilterCondition,
  TASK_FILTER_TASK_ALIAS,
} from "../task-filter.js";

function toTaskRecord(row: import("kysely").Selectable<TaskTable> & { resolved_status_id?: string | null }): TaskRecord {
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
    sectionId: (ext.section_id as SectionId | null | undefined) ?? null,
    title: row.title,
    description: row.description,
    assigneeId: row.assignee_id as UserId | null,
    createdBy: row.created_by as UserId | null,
    ...(row.work_logs_json && { workLogs: JSON.parse(row.work_logs_json) as TaskRecord["workLogs"] }),
    ...(row.actual_hours != null ? { actualHours: Number(row.actual_hours) } : {}),
    ...(row.estimate_hours != null ? { estimateHours: Number(row.estimate_hours) } : {}),
    startOn: ext.start_on ?? null,
    dueOn: row.due_on,
    completedAt: row.completed_at,
    position: Number(row.position),
    sortOrder: ext.sort_order ?? "",
    taskKind: ext.task_kind === "milestone" ? "milestone" : "task",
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

function toTaskDependencyRecord(
  row: import("kysely").Selectable<TaskDependencyTable>,
): TaskDependencyRecord {
  return {
    id: row.id as TaskDependencyId,
    workspaceId: row.workspace_id as WorkspaceId,
    blockerTaskId: row.blocker_task_id as TaskPublicId,
    blockedTaskId: row.blocked_task_id as TaskPublicId,
    createdBy: row.created_by as UserId | null,
    createdAt: row.created_at,
  };
}

function toIssueKeyNamespaceRecord(
  row: IssueKeyNamespaceTable,
): IssueKeyNamespaceRecord {
  return {
    id: row.id as NamespaceId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId | null,
    currentPrefix: row.current_prefix,
    branchPrefix: row.branch_prefix,
    startStatusId: row.start_status_id as StatusId | null,
    enabledBy: row.enabled_by as UserId | null,
    enabledAt: row.enabled_at,
    updatedAt: row.updated_at,
  };
}

function toIssueKeyPrefixRecord(
  row: IssueKeyPrefixTable,
): IssueKeyPrefixRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    prefix: row.prefix,
    namespaceId: row.namespace_id as NamespaceId,
    createdAt: row.created_at,
  };
}

function toDashboardLayoutRecord(
  row: DashboardLayoutTable,
): DashboardLayoutRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    userId: row.user_id as UserId,
    layoutJson: row.layout_json,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createTaskRepositories(ctx: KyselyRepoContext) {
  const { executor, mapError, assertActive, driver } = ctx;
  const mapped = statusFieldsEnabled(ctx);
  const status = statusExpression(mapped);
  // Search only current records. Never index storage keys, option IDs, removed
  // comments or a field that the task lost when it changed projects.
  function detailTerms(workspace: WorkspaceId, pattern: string) {
    const options = driver === "postgres"
      ? sql`jsonb_array_elements(d.options_json::jsonb) AS opt(value)`
      : sql`json_each(d.options_json) AS opt`;
    const label = driver === "postgres" ? sql`opt.value->>'label'` : sql`json_extract(opt.value, '$.label')`;
    const optionId = driver === "postgres" ? sql`opt.value->>'id'` : sql`json_extract(opt.value, '$.id')`;
    return sql`
      SELECT task_id, id, kind, content, project_id FROM (
        SELECT task_id, id, 'comment' AS kind, body AS content, CAST(NULL AS TEXT) AS project_id
        FROM task_comments WHERE workspace_id = ${workspace} AND deleted_at IS NULL
        UNION ALL
        SELECT owner_id, id, 'attachment', filename, NULL FROM attachments
        WHERE workspace_id = ${workspace} AND owner_type = 'task' AND deleted_at IS NULL AND upload_status = 'ready'
        UNION ALL
        SELECT v.task_id, v.field_id, 'field', coalesce(v.text_value, v.date_value, cast(v.number_value AS TEXT),
          u.display_name, CASE v.bool_value WHEN 1 THEN 'true' WHEN 0 THEN 'false' END), v.project_id
        FROM task_custom_field_values v JOIN custom_field_definitions d
          ON d.id = v.field_id AND d.project_id = v.project_id AND d.deleted_at IS NULL
        LEFT JOIN users u ON u.id = v.user_value
        WHERE v.workspace_id = ${workspace} AND d.workspace_id = v.workspace_id
        UNION ALL
        SELECT v.task_id, v.field_id, 'field', ${label}, v.project_id
        FROM task_custom_field_values v JOIN custom_field_definitions d
          ON d.id = v.field_id AND d.project_id = v.project_id AND d.deleted_at IS NULL
        CROSS JOIN ${options}
        WHERE v.workspace_id = ${workspace} AND d.workspace_id = v.workspace_id AND
          (v.option_id = ${optionId} OR EXISTS (
            SELECT 1 FROM task_custom_field_multi_options m
            WHERE m.task_id = v.task_id AND m.field_id = v.field_id AND m.option_id = ${optionId}))
      ) terms WHERE lower(content) LIKE ${pattern} ESCAPE '\\'`;
  }

  // DELETE RETURNING omits cascaded rows. Only erase snapshots of subjects
  // that actually disappeared, even if a descendant moved before deletion.
  async function cleanupDeletedTasks(ids: readonly TaskPublicId[]) {
    if (ctx.schemaCapabilities?.hasBusinessEvents === false) return;
    for (let i = 0; i < ids.length; i += IN_CLAUSE_BATCH_SIZE) {
      const chunk = ids.slice(i, i + IN_CLAUSE_BATCH_SIZE);
      await runQuery(() => executor.deleteFrom("business_event_data")
        .where("subject_id", "in", chunk)
        .where("subject_id", "not in", executor.selectFrom("tasks").select("id").where("id", "in", chunk))
        .execute(), mapError, assertActive);
    }
  }

  const tasks: TaskRepository = {
    async searchDetailMatches(workspaceId, ids, query) {
      if (!ids.length) return [];
      const matches = detailTerms(workspaceId, escapeSqlLikePattern(normalizeSearchText(query)));
      const result = await runQuery(() => sql<{
        task_id: TaskPublicId; id: string; kind: "comment" | "attachment" | "field";
        content: string; project_id: ProjectId | null;
      }>`SELECT * FROM (${matches}) hits WHERE task_id IN (${sql.join(ids)}) ORDER BY kind, id, content`
        .execute(executor), mapError, assertActive);
      return result.rows.map(row => ({
        taskId: row.task_id, id: row.id, kind: row.kind, text: row.content, projectId: row.project_id,
      }));
    },
    async listTaskMemberships(taskId) {
      const rows = await runQuery(() => executor.selectFrom("task_project_placements as p")
        .leftJoin("project_sections as s", join => join.onRef("s.id", "=", "p.section_id")
          .onRef("s.project_id", "=", "p.project_id").on("s.deleted_at", "is", null))
        .select(["p.project_id", "p.source_project_id", "p.created_at", "s.id as section_id", "s.name"])
        .where("p.task_id", "=", taskId).orderBy("p.created_at").orderBy("p.project_id").execute(),
        mapError, assertActive);
      return rows.map(row => ({
        taskId, projectId: row.project_id as ProjectId, sourceProjectId: row.source_project_id as ProjectId,
        sectionId: row.section_id as SectionId | null, sectionName: row.name, createdAt: row.created_at,
      }));
    },
    async changePlacementSection(taskId, projectId, createdAt, previous, next) {
      const result = await runQuery(() => executor.updateTable("task_project_placements")
        .set({ section_id: next }).where("task_id", "=", taskId).where("project_id", "=", projectId)
        .where("created_at", "=", createdAt)
        .where(eb => previous ? eb("section_id", "=", previous) : eb.or([
          eb("section_id", "is", null),
          eb("section_id", "in", eb.selectFrom("project_sections").select("id")
            .where("project_id", "=", projectId).where("deleted_at", "is not", null)),
        ]))
        .returning("task_id").executeTakeFirst(), mapError, assertActive);
      return Boolean(result);
    },
    async listPlacements(projectId, filter) {
      const rows = await runQuery(() => executor
        .selectFrom("task_project_placements as p")
        .innerJoin("tasks", "tasks.id", "p.task_id")
        .leftJoin("project_sections as s", (join) => join
          .onRef("s.id", "=", "p.section_id")
          .onRef("s.project_id", "=", "p.project_id")
          .on("s.deleted_at", "is", null))
        .select(["p.task_id", "p.source_project_id", "p.created_at", "s.id as section_id",
          "tasks.assignee_id", "tasks.start_on", "tasks.due_on", "tasks.task_kind",
          "tasks.title", "tasks.version", buildTaskCompletionCaseSql().as("completed")])
        .$if(!!filter, q => q.where(buildTaskFilterCondition(filter!, driver, "s.id", sql`NULL`)))
        .where("p.project_id", "=", projectId)
        .whereRef("tasks.project_id", "=", "p.source_project_id")
        .where("tasks.parent_task_id", "is", null)
        .where("tasks.deleted_at", "is", null)
        .orderBy("p.created_at").orderBy("p.task_id").execute(), mapError, assertActive);
      return rows.map((row) => ({
        taskId: row.task_id as TaskPublicId,
        sourceProjectId: row.source_project_id as ProjectId,
        projectId,
        sectionId: row.section_id as SectionId | null,
        createdAt: row.created_at,
        title: row.title,
        assigneeId: row.assignee_id as UserId | null,
        taskKind: row.task_kind === "milestone" ? "milestone" as const : "task" as const,
        startOn: row.start_on,
        dueOn: row.due_on,
        completed: Number(row.completed) === 1,
        version: Number(row.version),
      }));
    },
    async addPlacement(input) {
      const result = await runQuery(() => executor.insertInto("task_project_placements")
        .values({
          task_id: input.taskId, project_id: input.projectId,
          source_project_id: input.sourceProjectId, section_id: input.sectionId,
          created_at: input.createdAt,
        })
        .onConflict((oc) => oc.columns(["task_id", "project_id"]).doNothing())
        .returning("task_id").executeTakeFirst(), mapError, assertActive);
      return Boolean(result);
    },
    async removePlacement(taskId, projectId, createdAt) {
      const result = await runQuery(() => executor.deleteFrom("task_project_placements")
        .where("task_id", "=", taskId).where("project_id", "=", projectId)
        .where("created_at", "=", createdAt)
        .returning("task_id").executeTakeFirst(), mapError, assertActive);
      return Boolean(result);
    },
    async listPersonalPriorities(workspaceId, userId, taskId) {
      let query = executor.selectFrom("user_task_priorities")
        .select(["task_id", "priority"])
        .where("workspace_id", "=", workspaceId)
        .where("user_id", "=", userId);
      if (taskId) query = query.where("task_id", "=", taskId);
      const rows = await runQuery(() => query.execute(), mapError, assertActive);
      return new Map(rows.map(row => [row.task_id as TaskPublicId, row.priority]));
    },

    async setPersonalPriority(workspaceId, userId, taskId, priority) {
      if (priority === null) {
        await runQuery(() => executor.deleteFrom("user_task_priorities")
          .where("workspace_id", "=", workspaceId)
          .where("user_id", "=", userId)
          .where("task_id", "=", taskId).execute(), mapError, assertActive);
        return;
      }
      await runQuery(() => executor.insertInto("user_task_priorities")
        .values({ workspace_id: workspaceId, user_id: userId, task_id: taskId, priority })
        .onConflict(oc => oc.columns(["workspace_id", "user_id", "task_id"]).doUpdateSet({ priority }))
        .execute(), mapError, assertActive);
    },

    async create(input: CreateTaskInput): Promise<TaskRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("tasks")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              parent_task_id: input.parentTaskId,
              status_id: mapped ? null : input.statusId,
              ...(input.sectionId !== undefined
                ? { section_id: input.sectionId }
                : {}),
              title: input.title,
              description: input.description,
              search_title_norm: normalizeSearchText(input.title),
              search_body_norm: normalizeSearchText(input.description),
              assignee_id: input.assigneeId,
              created_by: input.createdBy,
              ...(input.startOn !== undefined ? { start_on: input.startOn } : {}),
              ...(input.estimateHours != null ? { estimate_hours: input.estimateHours } : {}),
              due_on: input.dueOn,
              completed_at: input.completed ? input.createdAt : null,
              position: input.position,
              ...(input.sortOrder !== undefined
                ? { sort_order: input.sortOrder }
                : {}),
              ...(input.taskKind !== undefined
                ? { task_kind: input.taskKind }
                : {}),
              ...(input.progress !== undefined
                ? { progress: input.progress }
                : {}),
              ...(input.cycleId !== undefined
                ? { cycle_id: input.cycleId }
                : {}),
              ...(input.triageState !== undefined
                ? { triage_state: input.triageState }
                : {}),
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      if (mapped && input.statusId) await setStatusValues(ctx, [row.id], input.statusId, input.createdAt);
      return toTaskRecord({ ...row, resolved_status_id: input.statusId });
    },

    async findById(id: TaskPublicId, forUpdate = false): Promise<TaskRecord | null> {
      if (driver === "postgres" && forUpdate) {
        return (await tasks.lockByIdsForUpdate([id]))[0] ?? null;
      }
      const row = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .select(status.as("resolved_status_id"))
            .where("id", "=", id)
            .where("deleted_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskRecord(row) : null;
    },

    async findByIdIncludingDeleted(id: TaskPublicId): Promise<TaskRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .select(status.as("resolved_status_id"))
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskRecord(row) : null;
    },

    async findByIds(ids: readonly TaskPublicId[]): Promise<TaskRecord[]> {
      const uniqueIds = Array.from(new Set(ids));
      if (uniqueIds.length === 0) {
        return [];
      }
      const results: TaskRecord[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("tasks")
              .selectAll()
              .select(status.as("resolved_status_id"))
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toTaskRecord(row));
        }
      }
      return results;
    },

    async lockByIdsForUpdate(
      ids: readonly TaskPublicId[],
      options?: { includeDeleted?: boolean },
    ): Promise<TaskRecord[]> {
      // Sort ascending to acquire row locks in a canonical order and prevent deadlocks.
      const sortedUniqueIds = Array.from(new Set(ids)).sort((a, b) =>
        a < b ? -1 : a > b ? 1 : 0,
      );
      if (sortedUniqueIds.length === 0) {
        return [];
      }

      const results: TaskRecord[] = [];
      for (let i = 0; i < sortedUniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = sortedUniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          async () => {
            let query = executor
              .selectFrom("tasks")
              .selectAll()
              .select(status.as("resolved_status_id"))
              .where("id", "in", chunk);
            if (!options?.includeDeleted) {
              query = query.where("deleted_at", "is", null);
            }
            query = query.orderBy("id", "asc");
            if (driver === "postgres") {
              // A statement that waits on FOR UPDATE can see the latest task
              // row but a pre-wait snapshot of its field values. Read both
              // together in a fresh statement after acquiring ordered locks.
              const locked = await query.clearSelect().select("id").forUpdate().execute();
              if (locked.length === 0) return [];
              query = query.where("id", "in", locked.map(row => row.id));
            }
            return query.execute();
          },
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toTaskRecord(row));
        }
      }
      return results;
    },

    async listByProject(projectId: ProjectId): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .select(status.as("resolved_status_id"))
            .where("project_id", "=", projectId)
            .where("deleted_at", "is", null)
            .orderBy("sort_order", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async listTopLevelByProject(projectId: ProjectId): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .select(status.as("resolved_status_id"))
            .where("project_id", "=", projectId)
            .where("parent_task_id", "is", null)
            .where("deleted_at", "is", null)
            .orderBy("sort_order", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async findLastSortOrder(
      scope:
        | { projectId: ProjectId; parentTaskId: null }
        | { parentTaskId: TaskPublicId },
    ): Promise<string | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("tasks")
            .select("sort_order")
            .where("deleted_at", "is", null);
          if ("parentTaskId" in scope && scope.parentTaskId !== null) {
            query = query.where("parent_task_id", "=", scope.parentTaskId);
          } else {
            query = query
              .where("project_id", "=", scope.projectId)
              .where("parent_task_id", "is", null);
          }
          return query
            .orderBy("sort_order", "desc")
            .orderBy("id", "desc")
            .limit(1)
            .executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? row.sort_order : null;
    },

    async findAdjacentSortOrder(
      scope:
        | { projectId: ProjectId; parentTaskId: null }
        | { parentTaskId: TaskPublicId },
      anchor: { sortOrder: string; id: TaskPublicId },
      excludeTaskId: TaskPublicId,
      direction: "prev" | "next",
    ): Promise<string | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("tasks")
            .select("sort_order")
            .where("deleted_at", "is", null)
            .where("id", "!=", excludeTaskId);
          if ("parentTaskId" in scope && scope.parentTaskId !== null) {
            query = query.where("parent_task_id", "=", scope.parentTaskId);
          } else {
            query = query
              .where("project_id", "=", scope.projectId)
              .where("parent_task_id", "is", null);
          }
          if (direction === "next") {
            query = query
              .where((eb) =>
                eb.or([
                  eb("sort_order", ">", anchor.sortOrder),
                  eb.and([
                    eb("sort_order", "=", anchor.sortOrder),
                    eb("id", ">", anchor.id),
                  ]),
                ]),
              )
              .orderBy("sort_order", "asc")
              .orderBy("id", "asc");
          } else {
            query = query
              .where((eb) =>
                eb.or([
                  eb("sort_order", "<", anchor.sortOrder),
                  eb.and([
                    eb("sort_order", "=", anchor.sortOrder),
                    eb("id", "<", anchor.id),
                  ]),
                ]),
              )
              .orderBy("sort_order", "desc")
              .orderBy("id", "desc");
          }
          return query.limit(1).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row?.sort_order ?? null;
    },

    async listFilteredByProject(
      projectId: ProjectId,
      filter: ResolvedTaskFilter,
    ): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll("tasks")
            .select(status.as("resolved_status_id"))
            .where(buildTaskFilterCondition(filter, driver, undefined, status))
            .where(
              buildProjectTaskScopeCondition(
                projectId,
                filter.includeSubtasks,
                driver,
              ),
            )
            .orderBy("tasks.sort_order", "asc")
            .orderBy("tasks.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async listSubtasks(parentTaskId: TaskPublicId): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .select(status.as("resolved_status_id"))
            .where("parent_task_id", "=", parentTaskId)
            .where("deleted_at", "is", null)
            .orderBy("sort_order", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async listSubtasksByParentIds(
      parentTaskIds: readonly TaskPublicId[],
    ): Promise<TaskRecord[]> {
      const uniqueIds = Array.from(new Set(parentTaskIds));
      if (uniqueIds.length === 0) {
        return [];
      }

      // Keep each IN clause comfortably below SQLite's bind-parameter limit (999).
      const SUBTASK_PARENT_BATCH_SIZE = 200;
      const results: TaskRecord[] = [];
      let chunkCount = 0;

      for (let i = 0; i < uniqueIds.length; i += SUBTASK_PARENT_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + SUBTASK_PARENT_BATCH_SIZE);
        chunkCount += 1;
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("tasks")
              .selectAll()
              .select(status.as("resolved_status_id"))
              .where("parent_task_id", "in", chunk)
              .where("deleted_at", "is", null)
              .orderBy("sort_order", "asc")
              .orderBy("id", "asc")
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toTaskRecord(row));
        }
      }

      if (chunkCount > 1) {
        results.sort((a, b) => {
          const ord = compareSortOrder(a.sortOrder, b.sortOrder);
          if (ord !== 0) {
            return ord;
          }
          if (a.id !== b.id) {
            return a.id < b.id ? -1 : 1;
          }
          return 0;
        });
      }

      return results;
    },

    async searchInWorkspace(input: {
      includeDetails?: boolean,
      placementScope?: ProjectId;
      workspaceId: WorkspaceId;
      allowedProjectIds: readonly ProjectId[];
      query: string;
      limit: number;
      titleOnly?: boolean;
      orderByMatchRank?: boolean;
      before?: { updatedAt: string; id: TaskPublicId; matchRank?: number };
    }): Promise<TaskRecord[]> {
      const uniqueProjectIds = Array.from(new Set(input.allowedProjectIds));
      const limit = Number.isFinite(input.limit) ? Math.trunc(input.limit) : 0;
      if (uniqueProjectIds.length === 0 || limit <= 0) {
        return [];
      }

      const fetchPage = async (
        beforeCursor:
          | { updatedAt: string; id: TaskPublicId; matchRank?: number }
          | undefined,
        pageLimit: number,
        search: {
          normQuery: string;
          prefixPattern: string;
          likePattern: string;
          ftsMatch: string | null;
        } | null,
      ): Promise<TaskRecord[]> => {
        const byId = new Map<TaskPublicId, TaskRecord>();
        let chunkCount = 0;
        const rankByMatch = input.orderByMatchRank === true && search !== null;

        for (let i = 0; i < uniqueProjectIds.length; i += IN_CLAUSE_BATCH_SIZE) {
          const chunk = uniqueProjectIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
          const includeInheritedNulls = i === 0;
          chunkCount += 1;
          const rows = await runQuery(
            () => {
              let queryBuilder = executor
                .selectFrom("tasks")
                .selectAll()
                .select(status.as("resolved_status_id"))
                .where("workspace_id", "=", input.workspaceId)
                .where("deleted_at", "is", null)
                .where((eb) =>
                  includeInheritedNulls
                    ? eb.or([
                        eb("project_id", "in", chunk),
                        eb("project_id", "is", null),
                      ])
                    : eb("project_id", "in", chunk),
                );
              if (input.placementScope) {
                const target = input.placementScope;
                queryBuilder = queryBuilder.where(eb => eb.or([
                  eb("tasks.project_id", "=", target), eb("tasks.project_id", "is", null),
                  eb.exists(eb.selectFrom("task_project_placements as link").select("link.task_id")
                    .whereRef("link.task_id", "=", "tasks.id").where("link.project_id", "=", target)),
                ]));
              }
              if (search !== null) {
                const pattern = search.likePattern;
                const title = sql<boolean>`tasks.search_title_norm LIKE ${pattern} ESCAPE '\\'`;
                const body = sql<boolean>`tasks.search_body_norm LIKE ${pattern} ESCAPE '\\'`;
                const text = input.titleOnly ? title : sql<boolean>`(${title} OR ${body})`;
                const indexed = search.ftsMatch === null ? text : sql<boolean>`(${text} AND
                  tasks.rowid IN (SELECT rowid FROM tasks_fts WHERE tasks_fts MATCH ${search.ftsMatch}))`;
                queryBuilder = queryBuilder.where(input.includeDetails && !input.titleOnly
                  ? sql<boolean>`(${indexed} OR tasks.id IN (SELECT task_id FROM
                      (${detailTerms(input.workspaceId, pattern)}) hits))`
                  : indexed);
              }
              const rankExpr =
                rankByMatch && search !== null
                  ? sql<number>`CASE
                      WHEN ${sql.ref("search_title_norm")} = ${search.normQuery} THEN 0
                      WHEN ${sql.ref("search_title_norm")} LIKE ${search.prefixPattern} ESCAPE '\\' THEN 1
                      WHEN ${sql.ref("search_title_norm")} LIKE ${search.likePattern} ESCAPE '\\' THEN 2
                      ELSE 3
                    END`
                  : null;
              if (beforeCursor) {
                const { updatedAt, id, matchRank } = beforeCursor;
                if (rankExpr !== null && matchRank !== undefined) {
                  queryBuilder = queryBuilder.where((eb) =>
                    eb.or([
                      sql<boolean>`(${rankExpr}) > ${matchRank}`,
                      eb.and([
                        sql<boolean>`(${rankExpr}) = ${matchRank}`,
                        eb("updated_at", "<", updatedAt),
                      ]),
                      eb.and([
                        sql<boolean>`(${rankExpr}) = ${matchRank}`,
                        eb("updated_at", "=", updatedAt),
                        eb("id", "<", id),
                      ]),
                    ]),
                  );
                } else {
                  queryBuilder = queryBuilder.where((eb) =>
                    eb.or([
                      eb("updated_at", "<", updatedAt),
                      eb.and([
                        eb("updated_at", "=", updatedAt),
                        eb("id", "<", id),
                      ]),
                    ]),
                  );
                }
              }
              if (rankExpr !== null) {
                queryBuilder = queryBuilder.orderBy(rankExpr, "asc");
              }
              return queryBuilder
                .orderBy("updated_at", "desc")
                .orderBy("id", "desc")
                .limit(pageLimit)
                .execute();
            },
            mapError,
            assertActive,
          );
          for (const row of rows) {
            const rec = toTaskRecord(row);
            if (!byId.has(rec.id)) {
              byId.set(rec.id, rec);
            }
          }
        }

        const results = Array.from(byId.values());
        if (chunkCount > 1) {
          results.sort((a, b) => {
            if (rankByMatch && search !== null) {
              const rankDiff =
                computeTextMatchRank(normalizeSearchText(a.title), search.normQuery) -
                computeTextMatchRank(normalizeSearchText(b.title), search.normQuery);
              if (rankDiff !== 0) return rankDiff;
            }
            if (a.updatedAt !== b.updatedAt) {
              return a.updatedAt > b.updatedAt ? -1 : 1;
            }
            if (a.id !== b.id) {
              return a.id > b.id ? -1 : 1;
            }
            return 0;
          });
        }
        return results.slice(0, pageLimit);
      };

      const trimmedQuery = input.query.trim();
      if (trimmedQuery.length === 0) {
        return fetchPage(input.before, limit, null);
      }
      const normQuery = normalizeSearchText(trimmedQuery);
      const prefixPattern = escapeSqlPrefixPattern(normQuery);
      const likePattern = escapeSqlLikePattern(normQuery);
      const useFts =
        driver === "sqlite" && Array.from(normQuery).length >= 3;
      const ftsMatch = useFts
        ? buildSqliteFtsMatch(normQuery, input.titleOnly === true)
        : null;
      return fetchPage(input.before, limit, {
        normQuery,
        prefixPattern,
        likePattern,
        ftsMatch,
      });
    },

    async listSimilarTaskCandidates(input: {
      workspaceId: WorkspaceId;
      allowedProjectIds: readonly ProjectId[];
      limit: number;
      excludeTaskId?: TaskPublicId;
    }): Promise<TaskRecord[]> {
      const uniqueProjectIds = Array.from(new Set(input.allowedProjectIds));
      const limit = Number.isFinite(input.limit) ? Math.trunc(input.limit) : 0;
      if (uniqueProjectIds.length === 0 || limit <= 0) {
        return [];
      }
      const byId = new Map<TaskPublicId, TaskRecord>();
      for (let i = 0; i < uniqueProjectIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueProjectIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () => {
            let queryBuilder = executor
              .selectFrom("tasks")
              .selectAll("tasks")
              .select(status.as("resolved_status_id"))
              .where("tasks.workspace_id", "=", input.workspaceId)
              .where("tasks.deleted_at", "is", null)
              .where(buildProjectTaskScopeCondition(chunk, true, driver));
            if (input.excludeTaskId) {
              queryBuilder = queryBuilder.where("tasks.id", "<>", input.excludeTaskId);
            }
            return queryBuilder
              .orderBy("tasks.updated_at", "desc")
              .orderBy("tasks.id", "desc")
              .limit(limit)
              .execute();
          },
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const rec = toTaskRecord(row);
          if (!byId.has(rec.id)) {
            byId.set(rec.id, rec);
          }
        }
      }
      const results = Array.from(byId.values());
      if (uniqueProjectIds.length > IN_CLAUSE_BATCH_SIZE) {
        results.sort((a, b) => {
          if (a.updatedAt !== b.updatedAt) {
            return a.updatedAt > b.updatedAt ? -1 : 1;
          }
          return a.id > b.id ? -1 : a.id < b.id ? 1 : 0;
        });
      }
      return results.slice(0, limit);
    },

    async update(
      id: TaskPublicId,
      input: UpdateTaskInput,
    ): Promise<TaskRecord | null> {
      const patch: Record<string, unknown> = {
        updated_at: input.updatedAt,
      };
      if (input.title !== undefined) {
        patch.title = input.title;
        patch.search_title_norm = normalizeSearchText(input.title);
      }
      if (input.description !== undefined) {
        patch.description = input.description;
        patch.search_body_norm = normalizeSearchText(input.description);
      }
      if (input.projectId !== undefined) {
        patch.project_id = input.projectId;
      }
      if (input.parentTaskId !== undefined) {
        patch.parent_task_id = input.parentTaskId;
      }
      if (!mapped && input.statusId !== undefined) {
        patch.status_id = input.statusId;
      }
      if (input.sectionId !== undefined) {
        patch.section_id = input.sectionId;
      }
      if (input.assigneeId !== undefined) {
        patch.assignee_id = input.assigneeId;
      }
      if (input.workLogs !== undefined) patch.work_logs_json = JSON.stringify(input.workLogs);
      if (input.actualHours !== undefined) patch.actual_hours = input.actualHours;
      if (input.estimateHours !== undefined) patch.estimate_hours = input.estimateHours;
      if (input.startOn !== undefined) {
        patch.start_on = input.startOn;
      }
      if (input.dueOn !== undefined) {
        patch.due_on = input.dueOn;
      }
      if (input.bumpSubjectContentVersion === true) {
        patch.subject_content_version = sql<number>`subject_content_version + 1`;
      } else {
        const subjectDiffConditions = [];
        if (input.statusId !== undefined) {
          subjectDiffConditions.push(
            input.statusId === null
              ? sql<boolean>`${status} IS NOT NULL`
              : sql<boolean>`(${status} IS NULL OR ${status} <> ${input.statusId})`,
          );
        }
        if (input.assigneeId !== undefined) {
          subjectDiffConditions.push(
            input.assigneeId === null
              ? sql<boolean>`assignee_id IS NOT NULL`
              : sql<boolean>`(assignee_id IS NULL OR assignee_id <> ${input.assigneeId})`,
          );
        }
        if (input.dueOn !== undefined) {
          subjectDiffConditions.push(
            input.dueOn === null
              ? sql<boolean>`due_on IS NOT NULL`
              : sql<boolean>`(due_on IS NULL OR due_on <> ${input.dueOn})`,
          );
        }
        if (subjectDiffConditions.length > 0) {
          const combined = sql.join(subjectDiffConditions, sql` OR `);
          patch.subject_content_version = sql<number>`CASE WHEN (${combined}) THEN subject_content_version + 1 ELSE subject_content_version END`;
        }
      }
      if (input.completedAt !== undefined) {
        patch.completed_at = input.completedAt;
      }
      if (input.sortOrder !== undefined) {
        patch.sort_order = input.sortOrder;
      }
      if (input.taskKind !== undefined) {
        patch.task_kind = input.taskKind;
      }
      if (input.progress !== undefined) {
        patch.progress = input.progress;
      }
      if (input.cycleId !== undefined) {
        patch.cycle_id = input.cycleId;
      }
      if (input.triageState !== undefined) {
        patch.triage_state = input.triageState;
      }
      if (input.triageSnoozedUntil !== undefined) {
        patch.triage_snoozed_until = input.triageSnoozedUntil;
      }
      if (input.triageMergedIntoTaskId !== undefined) {
        patch.triage_merged_into_task_id = input.triageMergedIntoTaskId;
      }
      if (input.triageDecidedBy !== undefined) {
        patch.triage_decided_by = input.triageDecidedBy;
      }
      if (input.triageDecidedAt !== undefined) {
        patch.triage_decided_at = input.triageDecidedAt;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({ ...patch, version: sql<number>`version + 1` })
            .where("id", "=", id)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (row && (input.completedAt === null || input.triageState !== undefined)) {
        await syncTaskSources(ctx, row, input.triageMergedIntoTaskId);
      }
      // Moving the primary task must never re-publish a placement if it moves back.
      if (row && input.projectId !== undefined) {
        let remove = executor.deleteFrom("task_project_placements").where("task_id", "=", id);
        if (input.projectId) remove = remove.where("source_project_id", "!=", input.projectId);
        await runQuery(() => remove.execute(), mapError, assertActive);
      }
      if (mapped && row) {
        if (input.statusId === undefined) return tasks.findById(id);
        await setStatusValues(ctx, [id], input.statusId, input.updatedAt);
        return toTaskRecord({ ...row, resolved_status_id: input.statusId });
      }
      return row ? toTaskRecord(row) : null;
    },

    async updateSortOrder(
      id: TaskPublicId,
      sortOrder: string,
      updatedAt: string,
      sectionUpdate?: { sectionId: SectionId | null; bumpVersion: boolean },
    ): Promise<TaskRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({
              sort_order: sortOrder,
              updated_at: updatedAt,
              ...(sectionUpdate !== undefined
                ? {
                    section_id: sectionUpdate.sectionId,
                    ...(sectionUpdate.bumpVersion
                      ? { version: sql<number>`version + 1` }
                      : {}),
                  }
                : {}),
            })
            .where("id", "=", id)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (mapped && row) return tasks.findById(id);
      return row ? toTaskRecord(row) : null;
    },

    async bulkUpdateSortOrders(
      entries: ReadonlyArray<{ id: TaskPublicId; sortOrder: string }>,
      updatedAt: string,
    ): Promise<void> {
      for (const entry of entries) {
        await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({ sort_order: entry.sortOrder, updated_at: updatedAt })
              .where("id", "=", entry.id)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async clearParentTaskIds(
      taskIds: readonly TaskPublicId[],
      updatedAt: string,
    ): Promise<void> {
      const uniqueIds = Array.from(new Set(taskIds));
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                parent_task_id: null,
                updated_at: updatedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async repointTriageMergedInto(
      fromTargetId: TaskPublicId,
      toTargetId: TaskPublicId,
      updatedAt: string,
    ): Promise<Array<{ id: TaskPublicId; version: number; projectId: ProjectId | null }>> {
      const rows = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({
              triage_merged_into_task_id: toTargetId,
              updated_at: updatedAt,
              version: sql<number>`version + 1`,
            })
            .where("triage_merged_into_task_id", "=", fromTargetId)
            .where("deleted_at", "is", null)
            .returning(["id", "version", "project_id"])
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        id: row.id as TaskPublicId,
        version: Number(row.version),
        projectId: (row.project_id as ProjectId | null) ?? null,
      }));
    },

    async clearIncomingTriageMerges(
      targetTaskIds: readonly TaskPublicId[],
      updatedAt: string,
    ): Promise<Array<{ id: TaskPublicId; version: number; projectId: ProjectId | null }>> {
      const uniqueIds = Array.from(new Set(targetTaskIds));
      const updatedRows: Array<{
        id: TaskPublicId;
        version: number;
        projectId: ProjectId | null;
      }> = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                triage_state: "none",
                triage_merged_into_task_id: null,
                updated_at: updatedAt,
                version: sql<number>`version + 1`,
              })
              .where("triage_merged_into_task_id", "in", chunk)
              .where("deleted_at", "is", null)
              .returning(["id", "version", "project_id"])
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          updatedRows.push({
            id: row.id as TaskPublicId,
            version: Number(row.version),
            projectId: (row.project_id as ProjectId | null) ?? null,
          });
        }
      }
      return updatedRows;
    },

    async clearSectionIds(
      taskIds: readonly TaskPublicId[],
      updatedAt: string,
    ): Promise<void> {
      await tasks.updateSectionForTaskIds(taskIds, null, updatedAt);
    },

    async updateSectionForTaskIds(
      taskIds: readonly TaskPublicId[],
      sectionId: SectionId | null,
      updatedAt: string,
    ): Promise<void> {
      const uniqueIds = Array.from(new Set(taskIds));
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                section_id: sectionId,
                updated_at: updatedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async reassignSectionForProject(
      projectId: ProjectId,
      fromSectionId: SectionId,
      toSectionId: SectionId | null,
      updatedAt: string,
    ): Promise<number> {
      // Include trashed tasks too so a later restore from Trash cannot resurrect
      // a stale reference to a soft-deleted section.
      const result = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({
              section_id: toSectionId,
              updated_at: updatedAt,
              version: sql<number>`version + 1`,
            })
            .where("section_id", "=", fromSectionId)
            .where((eb) =>
              eb.or([eb("project_id", "=", projectId), eb("project_id", "is", null)]),
            )
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows);
    },

    async updateStatusForTaskIds(
      taskIds: readonly TaskPublicId[],
      statusId: StatusId | null,
      updatedAt: string,
    ): Promise<void> {
      const uniqueIds = Array.from(new Set(taskIds));
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const changed = await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                status_id: mapped ? null : statusId,
                updated_at: updatedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .returning("id").execute(),
          mapError,
          assertActive,
        );
        await setStatusValues(ctx, changed.map(row => row.id), statusId, updatedAt);
      }
    },

    async replaceStatusInProject(
      projectId: ProjectId,
      fromStatusId: StatusId,
      toStatusId: StatusId | null,
      updatedAt: string,
    ): Promise<void> {
      const changed = await runQuery(
        () =>
          executor
            .updateTable("tasks")
            .set({
              status_id: mapped ? null : toStatusId,
              updated_at: updatedAt,
              version: sql<number>`version + 1`,
            })
            .$if(mapped, q => q.where("id", "in", executor
              .selectFrom("task_custom_field_values as v")
              .innerJoin("project_statuses as s", join => join
                .onRef("s.field_id", "=", "v.field_id")
                .onRef("s.option_id", "=", "v.option_id")
                .onRef("s.project_id", "=", "v.project_id")
                .onRef("s.workspace_id", "=", "v.workspace_id"))
              .select("v.task_id")
              .where("s.project_id", "=", projectId)
              .where("s.id", "=", fromStatusId)))
            .$if(!mapped, q => q.where("status_id", "=", fromStatusId))
            .returning("id").execute(),
        mapError,
        assertActive,
      );
      await setStatusValues(ctx, changed.map(row => row.id), toStatusId, updatedAt);
      if (mapped) {
        const links = await executor.selectFrom("project_statuses").select(["id","field_id","option_id"])
          .where("project_id","=",projectId).execute();
        const from = links.find(s => s.id === fromStatusId);
        const to = links.find(s => s.id === toStatusId)?.option_id ?? "none";
        if (from?.option_id && from.field_id) {
          await migrateStatusFilters(executor, projectId, new Map([[from.option_id, to], [from.id, to]]),
            { fieldId: from.field_id, last: links.length === 1, updatedAt });
        }
      }
    },

    async softDeleteSubtree(
      ids: readonly TaskPublicId[],
      deletedAt: string,
      deletedBatchId: string,
    ): Promise<number> {
      const uniqueIds = Array.from(new Set(ids));
      let total = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .updateTable("tasks")
              .set({
                deleted_at: deletedAt,
                deleted_batch_id: deletedBatchId,
                updated_at: deletedAt,
                version: sql<number>`version + 1`,
              })
              .where("id", "in", chunk)
              .where("deleted_at", "is", null)
              .returning("id")
              .execute(),
          mapError,
          assertActive,
        );
        total += rows.length;
      }
      return total;
    },

    async listDeletedByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<TaskRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("tasks")
            .selectAll()
            .select(status.as("resolved_status_id"))
            .where("workspace_id", "=", workspaceId)
            .where("deleted_at", "is not", null)
            .orderBy("deleted_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskRecord);
    },

    async restoreByIds(
      ids: readonly TaskPublicId[],
      restoredAt: string,
      remapped?: ReadonlyMap<TaskPublicId, StatusId | null>,
    ): Promise<number> {
      const uniqueIds = Array.from(new Set(ids));
      let total = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        // Restore computes normalized columns from the authoritative title /
        // description so rows written by pre-v20 servers become searchable
        // immediately after Trash restore.
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("tasks")
              .select(["id", "title", "description"])
              .where("id", "in", chunk)
              .where("deleted_at", "is not", null)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const nextStatus = remapped?.get(row.id as TaskPublicId);
          const restored = await runQuery(
            () =>
              executor
                .updateTable("tasks")
                .set({
                  deleted_at: null,
                  deleted_batch_id: null,
                  ...(!mapped && nextStatus !== undefined ? { status_id: nextStatus } : {}),
                  updated_at: restoredAt,
                  version: sql<number>`version + 1`,
                  search_title_norm: normalizeSearchText(row.title),
                  search_body_norm: normalizeSearchText(row.description),
                })
                .where("id", "=", row.id)
                .returning("id")
                .executeTakeFirst(),
            mapError,
            assertActive,
          );
          if (restored) {
            if (mapped && nextStatus !== undefined) {
              await setStatusValues(ctx, [row.id], nextStatus, restoredAt);
            }
            total += 1;
          }
        }
      }
      return total;
    },

    async listSubtreeIdsIncludingDeleted(
      rootTaskId: TaskPublicId,
    ): Promise<TaskPublicId[]> {
      const visited = new Set<TaskPublicId>([rootTaskId]);
      let frontier: TaskPublicId[] = [rootTaskId];
      while (frontier.length > 0) {
        const next: TaskPublicId[] = [];
        for (let i = 0; i < frontier.length; i += IN_CLAUSE_BATCH_SIZE) {
          const chunk = frontier.slice(i, i + IN_CLAUSE_BATCH_SIZE);
          const rows = await runQuery(
            () =>
              executor
                .selectFrom("tasks")
                .select("id")
                .where("parent_task_id", "in", chunk)
                .execute(),
            mapError,
            assertActive,
          );
          for (const row of rows) {
            const childId = row.id as TaskPublicId;
            if (!visited.has(childId)) {
              visited.add(childId);
              next.push(childId);
            }
          }
        }
        frontier = next;
      }
      return Array.from(visited);
    },

    async purgeByIds(ids, cascadeIds, effectiveProjectId): Promise<number> {
      const uniqueIds = Array.from(new Set(ids));
      const cleanup = await prepareContentPurge(
        ctx, "task", [...new Set([...uniqueIds, ...cascadeIds])], effectiveProjectId,
      );
      let total = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .deleteFrom("tasks")
              .where("id", "in", chunk)
              .where("deleted_at", "is not", null)
              .returning("id")
              .execute(),
          mapError,
          assertActive,
        );
        total += rows.length;
      }
      if (total > 0) await cleanup();
      return total;
    },

    async deleteById(id: TaskPublicId): Promise<boolean> {
      const subtree = await tasks.listSubtreeIdsIncludingDeleted(id);
      const cleanup = ctx.schemaCapabilities?.hasTaskActivity === false
        ? () => cleanupDeletedTasks(subtree)
        : await prepareContentPurge(ctx, "task", subtree);
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("tasks")
            .where("id", "=", id)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (row) await cleanup();
      return row !== undefined;
    },
  };

  const issueKeys: IssueKeyRepository = {
    async createNamespace(
      input: CreateIssueKeyNamespaceInput,
    ): Promise<IssueKeyNamespaceRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("issue_key_namespaces")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              current_prefix: input.currentPrefix,
              branch_prefix: input.branchPrefix,
              start_status_id: input.startStatusId,
              enabled_by: input.enabledBy,
              enabled_at: input.enabledAt,
              updated_at: input.enabledAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toIssueKeyNamespaceRecord(row);
    },

    async findNamespaceByProjectId(
      projectId: ProjectId,
    ): Promise<IssueKeyNamespaceRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_namespaces")
            .selectAll()
            .where("project_id", "=", projectId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIssueKeyNamespaceRecord(row) : null;
    },

    async findNamespaceByProjectIdForUpdate(
      projectId: ProjectId,
    ): Promise<IssueKeyNamespaceRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("issue_key_namespaces")
            .selectAll()
            .where("project_id", "=", projectId);
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toIssueKeyNamespaceRecord(row) : null;
    },

    async findNamespacesByProjectIds(
      projectIds: readonly ProjectId[],
    ): Promise<IssueKeyNamespaceRecord[]> {
      const uniqueIds = Array.from(new Set(projectIds));
      if (uniqueIds.length === 0) {
        return [];
      }
      const results: IssueKeyNamespaceRecord[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("issue_key_namespaces")
              .selectAll()
              .where("project_id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toIssueKeyNamespaceRecord(row));
        }
      }
      return results;
    },

    async updateNamespace(
      id: NamespaceId,
      input: UpdateIssueKeyNamespaceInput,
    ): Promise<IssueKeyNamespaceRecord | null> {
      const patch: Record<string, unknown> = {
        updated_at: input.updatedAt,
      };
      if (input.currentPrefix !== undefined) {
        patch.current_prefix = input.currentPrefix;
      }
      if (input.startStatusId !== undefined) {
        patch.start_status_id = input.startStatusId;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("issue_key_namespaces")
            .set(patch)
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIssueKeyNamespaceRecord(row) : null;
    },

    async listPrefixesByNamespace(
      namespaceId: NamespaceId,
    ): Promise<IssueKeyPrefixRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_prefixes")
            .selectAll()
            .where("namespace_id", "=", namespaceId)
            .orderBy("created_at", "asc")
            .orderBy("prefix", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toIssueKeyPrefixRecord);
    },

    async listPrefixesByNamespaceIds(
      namespaceIds: readonly NamespaceId[],
    ): Promise<IssueKeyPrefixRecord[]> {
      const uniqueIds = Array.from(new Set(namespaceIds));
      if (uniqueIds.length === 0) {
        return [];
      }
      const results: IssueKeyPrefixRecord[] = [];
      let chunkCount = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        chunkCount += 1;
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("issue_key_prefixes")
              .selectAll()
              .where("namespace_id", "in", chunk)
              .orderBy("created_at", "asc")
              .orderBy("prefix", "asc")
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(toIssueKeyPrefixRecord(row));
        }
      }
      if (chunkCount > 1) {
        results.sort((a, b) => {
          if (a.createdAt !== b.createdAt) {
            return a.createdAt < b.createdAt ? -1 : 1;
          }
          if (a.prefix !== b.prefix) {
            return a.prefix < b.prefix ? -1 : 1;
          }
          return 0;
        });
      }
      return results;
    },

    async findPrefixOwner(
      workspaceId: WorkspaceId,
      prefix: string,
    ): Promise<IssueKeyPrefixRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_prefixes")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("prefix", "=", prefix)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIssueKeyPrefixRecord(row) : null;
    },

    async findProjectIdByWorkspacePrefix(
      workspaceId: WorkspaceId,
      prefix: string,
    ): Promise<ProjectId | null> {
      const hasLifecycle = await hasProjectLifecycleColumns(ctx);
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("issue_key_prefixes")
            .innerJoin(
              "issue_key_namespaces",
              "issue_key_namespaces.id",
              "issue_key_prefixes.namespace_id",
            )
            .innerJoin(
              "projects",
              "projects.id",
              "issue_key_namespaces.project_id",
            )
            .select("issue_key_namespaces.project_id")
            .where("issue_key_prefixes.workspace_id", "=", workspaceId)
            .where("issue_key_prefixes.prefix", "=", prefix)
            .where("projects.archived_at", "is", null);
          if (hasLifecycle) {
            query = query.where("projects.deleted_at", "is", null);
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row?.project_id ? (row.project_id as ProjectId) : null;
    },

    async findProjectIdsByWorkspacesAndPrefix(
      workspaceIds: readonly WorkspaceId[],
      prefix: string,
      options?: { includeArchived?: boolean },
    ): Promise<Array<{ workspaceId: WorkspaceId; projectId: ProjectId }>> {
      const uniqueWorkspaceIds = Array.from(new Set(workspaceIds));
      if (uniqueWorkspaceIds.length === 0) {
        return [];
      }
      const hasLifecycle = await hasProjectLifecycleColumns(ctx);
      const results: Array<{ workspaceId: WorkspaceId; projectId: ProjectId }> =
        [];
      for (let i = 0; i < uniqueWorkspaceIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueWorkspaceIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () => {
            let query = executor
              .selectFrom("issue_key_prefixes")
              .innerJoin(
                "issue_key_namespaces",
                "issue_key_namespaces.id",
                "issue_key_prefixes.namespace_id",
              )
              .innerJoin(
                "projects",
                "projects.id",
                "issue_key_namespaces.project_id",
              )
              .select([
                "issue_key_prefixes.workspace_id",
                "issue_key_namespaces.project_id",
              ])
              .where("issue_key_prefixes.workspace_id", "in", chunk)
              .where("issue_key_prefixes.prefix", "=", prefix);
            if (!options?.includeArchived) {
              query = query.where("projects.archived_at", "is", null);
            }
            if (hasLifecycle) {
              query = query.where("projects.deleted_at", "is", null);
            }
            return query.execute();
          },
          mapError,
          assertActive,
        );
        for (const row of rows) {
          if (row.project_id) {
            results.push({
              workspaceId: row.workspace_id as WorkspaceId,
              projectId: row.project_id as ProjectId,
            });
          }
        }
      }
      return results;
    },

    async findTaskIdByWorkspaceKey(
      workspaceId: WorkspaceId,
      prefix: string,
      issueNumber: number,
    ): Promise<TaskPublicId | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("issue_key_prefixes")
            .innerJoin(
              "task_issue_keys",
              "task_issue_keys.namespace_id",
              "issue_key_prefixes.namespace_id",
            )
            .select("task_issue_keys.task_id")
            .where("issue_key_prefixes.workspace_id", "=", workspaceId)
            .where("issue_key_prefixes.prefix", "=", prefix)
            .where("task_issue_keys.issue_number", "=", issueNumber)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? (row.task_id as TaskPublicId) : null;
    },

    async findTaskIdsByWorkspacesAndKey(
      workspaceIds: readonly WorkspaceId[],
      prefix: string,
      issueNumber: number,
    ): Promise<Array<{ workspaceId: WorkspaceId; taskId: TaskPublicId }>> {
      const uniqueWorkspaceIds = Array.from(new Set(workspaceIds));
      if (uniqueWorkspaceIds.length === 0) {
        return [];
      }
      const results: Array<{ workspaceId: WorkspaceId; taskId: TaskPublicId }> = [];
      for (let i = 0; i < uniqueWorkspaceIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueWorkspaceIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("issue_key_prefixes")
              .innerJoin(
                "task_issue_keys",
                "task_issue_keys.namespace_id",
                "issue_key_prefixes.namespace_id",
              )
              .select([
                "issue_key_prefixes.workspace_id",
                "task_issue_keys.task_id",
              ])
              .where("issue_key_prefixes.workspace_id", "in", chunk)
              .where("issue_key_prefixes.prefix", "=", prefix)
              .where("task_issue_keys.issue_number", "=", issueNumber)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push({
            workspaceId: row.workspace_id as WorkspaceId,
            taskId: row.task_id as TaskPublicId,
          });
        }
      }
      return results;
    },

    async reservePrefix(
      input: IssueKeyPrefixRecord,
    ): Promise<IssueKeyPrefixRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("issue_key_prefixes")
            .values({
              workspace_id: input.workspaceId,
              prefix: input.prefix,
              namespace_id: input.namespaceId,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "prefix"]).doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toIssueKeyPrefixRecord(row) : null;
    },

    async initCounter(
      namespaceId: NamespaceId,
      nextNumber: number,
    ): Promise<void> {
      await runQuery(
        () =>
          executor
            .insertInto("issue_key_counters")
            .values({
              namespace_id: namespaceId,
              next_number: nextNumber,
            })
            .execute(),
        mapError,
        assertActive,
      );
    },

    async allocateNextNumber(namespaceId: NamespaceId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("issue_key_counters")
            .set((eb) => ({
              next_number: eb("next_number", "+", 1),
            }))
            .where("namespace_id", "=", namespaceId)
            .returning("next_number")
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return Number(row.next_number) - 1;
    },

    async createTaskKeys(
      entries: readonly CreateTaskIssueKeyInput[],
    ): Promise<void> {
      if (entries.length === 0) {
        return;
      }
      const INSERT_BATCH_SIZE = 150;
      for (let i = 0; i < entries.length; i += INSERT_BATCH_SIZE) {
        const chunk = entries.slice(i, i + INSERT_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .insertInto("task_issue_keys")
              .values(
                chunk.map((entry) => ({
                  task_id: entry.taskId,
                  namespace_id: entry.namespaceId,
                  issue_number: entry.issueNumber,
                  created_at: entry.createdAt,
                })),
              )
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async findByTaskId(
      taskId: TaskPublicId,
    ): Promise<TaskIssueKeyView | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_issue_keys")
            .innerJoin(
              "issue_key_namespaces",
              "issue_key_namespaces.id",
              "task_issue_keys.namespace_id",
            )
            .select([
              "task_issue_keys.task_id",
              "task_issue_keys.namespace_id",
              "task_issue_keys.issue_number",
              "issue_key_namespaces.current_prefix",
              "issue_key_namespaces.branch_prefix",
              "task_issue_keys.created_at",
            ])
            .where("task_issue_keys.task_id", "=", taskId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row
        ? {
            taskId: row.task_id as TaskPublicId,
            namespaceId: row.namespace_id as NamespaceId,
            issueNumber: Number(row.issue_number),
            currentPrefix: row.current_prefix,
            branchPrefix: row.branch_prefix,
            createdAt: row.created_at,
          }
        : null;
    },

    async findByTaskIds(
      taskIds: readonly TaskPublicId[],
    ): Promise<Map<TaskPublicId, TaskIssueKeyView>> {
      const result = new Map<TaskPublicId, TaskIssueKeyView>();
      const uniqueIds = Array.from(new Set(taskIds));
      if (uniqueIds.length === 0) {
        return result;
      }
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("task_issue_keys")
              .innerJoin(
                "issue_key_namespaces",
                "issue_key_namespaces.id",
                "task_issue_keys.namespace_id",
              )
              .select([
                "task_issue_keys.task_id",
                "task_issue_keys.namespace_id",
                "task_issue_keys.issue_number",
                "issue_key_namespaces.current_prefix",
                "issue_key_namespaces.branch_prefix",
                "task_issue_keys.created_at",
              ])
              .where("task_issue_keys.task_id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const taskId = row.task_id as TaskPublicId;
          result.set(taskId, {
            taskId,
            namespaceId: row.namespace_id as NamespaceId,
            issueNumber: Number(row.issue_number),
            currentPrefix: row.current_prefix,
            branchPrefix: row.branch_prefix,
            createdAt: row.created_at,
          });
        }
      }
      return result;
    },
  };

  const dashboard: DashboardRepository = {
    async aggregateProjectTasks(
      projectId: ProjectId,
      filter: ResolvedTaskFilter,
    ): Promise<DashboardTaskAggregateRecord> {
      const baseFilter: ResolvedTaskFilter = {
        ...filter,
        status: null,
        section: null,
        assignee: null,
        createdBy: null,
        dueBuckets: [],
        taskKinds: [],
        completion: "all",
      };
      const scope = buildProjectTaskScopeCondition(
        projectId,
        filter.includeSubtasks,
        driver,
      );
      const baseCondition = buildTaskFilterCondition(baseFilter, driver, undefined, status);
      const completionExpr = buildTaskCompletionCaseSql();
      const dueBucketExpr = buildTaskDueBucketCaseSql(filter.asOfDate);

      // Compute every dashboard breakdown from one SQL statement so all counts
      // reflect a single database snapshot even under PostgreSQL READ COMMITTED.
      const rows = await runQuery(
        async () => {
          const result = await sql<{
            status_id: string | null;
            assignee_id: string | null;
            is_completed: number | string;
            due_bucket: TaskDueBucket;
            count: number | string;
          }>`
            SELECT
              scoped.status_id,
              scoped.assignee_id,
              scoped.is_completed,
              scoped.due_bucket,
              COUNT(*) AS count
            FROM (
              SELECT
                ${status} AS status_id,
                ${sql.ref(`${TASK_FILTER_TASK_ALIAS}.assignee_id`)} AS assignee_id,
                ${completionExpr} AS is_completed,
                ${dueBucketExpr} AS due_bucket
              FROM tasks
              WHERE ${baseCondition} AND ${scope}
            ) AS scoped
            GROUP BY
              scoped.status_id,
              scoped.assignee_id,
              scoped.is_completed,
              scoped.due_bucket
          `.execute(executor);
          return result.rows;
        },
        mapError,
        assertActive,
      );

      let totalTasks = 0;
      let openTasks = 0;
      let completedTasks = 0;
      const statusTotals = new Map<StatusId | null, number>();
      const assigneeTotals = new Map<UserId | null, number>();
      const dueBucketCounts: Record<TaskDueBucket, number> = {
        overdue: 0,
        today: 0,
        next_7_days: 0,
        later: 0,
        none: 0,
      };

      for (const row of rows) {
        const count = Number(row.count);
        totalTasks += count;
        if (Number(row.is_completed) === 1) {
          completedTasks += count;
        } else {
          openTasks += count;
        }
        const statusId = row.status_id as StatusId | null;
        statusTotals.set(statusId, (statusTotals.get(statusId) ?? 0) + count);
        const assigneeId = row.assignee_id as UserId | null;
        assigneeTotals.set(
          assigneeId,
          (assigneeTotals.get(assigneeId) ?? 0) + count,
        );
        dueBucketCounts[row.due_bucket] += count;
      }

      return {
        totalTasks,
        openTasks,
        completedTasks,
        statusCounts: Array.from(statusTotals.entries()).map(
          ([statusId, count]) => ({ statusId, count }),
        ),
        dueBucketCounts,
        assigneeCounts: Array.from(assigneeTotals.entries()).map(
          ([assigneeId, count]) => ({ assigneeId, count }),
        ),
      };
    },

    async findLayout(
      projectId: ProjectId,
      userId: UserId,
    ): Promise<DashboardLayoutRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("dashboard_layouts")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toDashboardLayoutRecord(row) : null;
    },

    async upsertLayout(
      input: UpsertDashboardLayoutInput,
    ): Promise<DashboardLayoutRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("dashboard_layouts")
            .values({
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              user_id: input.userId,
              layout_json: input.layoutJson,
              created_at: input.createdAt,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc.columns(["project_id", "user_id"]).doUpdateSet({
                workspace_id: input.workspaceId,
                layout_json: input.layoutJson,
                updated_at: input.updatedAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toDashboardLayoutRecord(row);
    },

    async deleteLayout(
      projectId: ProjectId,
      userId: UserId,
    ): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("dashboard_layouts")
            .where("project_id", "=", projectId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },
  };

  const taskDependencies: TaskDependencyRepository = {
    async create(input: CreateTaskDependencyInput): Promise<TaskDependencyRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_dependencies")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              blocker_task_id: input.blockerTaskId,
              blocked_task_id: input.blockedTaskId,
              created_by: input.createdBy,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toTaskDependencyRecord(row);
    },

    async findById(id: TaskDependencyId): Promise<TaskDependencyRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_dependencies")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskDependencyRecord(row) : null;
    },

    async findByPair(
      blockerTaskId: TaskPublicId,
      blockedTaskId: TaskPublicId,
    ): Promise<TaskDependencyRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_dependencies")
            .selectAll()
            .where("blocker_task_id", "=", blockerTaskId)
            .where("blocked_task_id", "=", blockedTaskId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toTaskDependencyRecord(row) : null;
    },

    async listActiveByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<TaskDependencyRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_dependencies as d")
            .innerJoin("tasks as blocker", "blocker.id", "d.blocker_task_id")
            .innerJoin("tasks as blocked", "blocked.id", "d.blocked_task_id")
            .select([
              "d.id",
              "d.workspace_id",
              "d.blocker_task_id",
              "d.blocked_task_id",
              "d.created_by",
              "d.created_at",
            ])
            .where("d.workspace_id", "=", workspaceId)
            .where("blocker.deleted_at", "is", null)
            .where("blocked.deleted_at", "is", null)
            .orderBy("d.created_at", "asc")
            .orderBy("d.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toTaskDependencyRecord);
    },

    async listByTaskIds(
      workspaceId: WorkspaceId,
      taskIds: readonly TaskPublicId[],
    ): Promise<TaskDependencyRecord[]> {
      const uniqueIds = Array.from(new Set(taskIds));
      if (uniqueIds.length === 0) {
        return [];
      }
      const byId = new Map<TaskDependencyId, TaskDependencyRecord>();
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("task_dependencies as d")
              .innerJoin("tasks as blocker", "blocker.id", "d.blocker_task_id")
              .innerJoin("tasks as blocked", "blocked.id", "d.blocked_task_id")
              .select([
                "d.id",
                "d.workspace_id",
                "d.blocker_task_id",
                "d.blocked_task_id",
                "d.created_by",
                "d.created_at",
              ])
              .where("d.workspace_id", "=", workspaceId)
              .where("blocker.deleted_at", "is", null)
              .where("blocked.deleted_at", "is", null)
              .where((eb) =>
                eb.or([
                  eb("d.blocker_task_id", "in", chunk),
                  eb("d.blocked_task_id", "in", chunk),
                ]),
              )
              .orderBy("d.created_at", "asc")
              .orderBy("d.id", "asc")
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const rec = toTaskDependencyRecord(row);
          if (!byId.has(rec.id)) {
            byId.set(rec.id, rec);
          }
        }
      }
      return Array.from(byId.values()).sort((a, b) =>
        a.createdAt !== b.createdAt
          ? a.createdAt < b.createdAt
            ? -1
            : 1
          : a.id < b.id
            ? -1
            : a.id > b.id
              ? 1
              : 0,
      );
    },

    async delete(id: TaskDependencyId): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("task_dependencies")
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },

    async lockWorkspaceGraph(workspaceId: WorkspaceId): Promise<void> {
      if (driver !== "postgres") return;
      await runQuery(
        () =>
          sql`SELECT pg_advisory_xact_lock(hashtext('prood_dep_graph:' || current_schema() || ':' || ${workspaceId})::bigint)`.execute(
            executor,
          ),
        mapError,
        assertActive,
      );
    },
  };

  return {
    tasks,
    taskDependencies,
    issueKeys,
    dashboard,
  };
}
