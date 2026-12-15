import { sql } from "kysely";
import type {
  PortfolioProjectLinkRecord,
  PortfolioRecord,
  PortfolioRepository,
  PortfolioTaskRollupRow,
  UpdatePortfolioInput,
  UpdatePortfolioResult,
  UpsertUserCapacityInput,
  UpsertUserCapacityResult,
  UserCapacityRecord,
} from "@prood/application";
import type {
  PortfolioColor,
  PortfolioId,
  ProjectId,
  TaskDueBucket,
  TaskPublicId,
  ResolvedTaskFilter,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { isPersistenceError } from "../errors.js";
import type {
  PortfolioProjectTable,
  PortfolioTable,
  UserCapacityTable,
} from "../schema.js";
import {
  buildTaskCompletionCaseSql,
  buildTaskDueBucketCaseSql,
  MAX_PARENT_HOPS,
  buildTaskFilterCondition,
} from "../task-filter.js";
import {
  hasPortfolioTables,
  IN_CLAUSE_BATCH_SIZE,
  runQuery,
  type KyselyRepoContext,
} from "./shared.js";

function mapPortfolioRow(row: PortfolioTable): PortfolioRecord {
  return {
    id: row.id as PortfolioId,
    workspaceId: row.workspace_id as WorkspaceId,
    name: row.name,
    description: row.description,
    color: row.color as PortfolioColor,
    ownerUserId: row.owner_user_id ? (row.owner_user_id as UserId) : null,
    version: Number(row.version),
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at ?? null,
    createdBy: row.created_by ? (row.created_by as UserId) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapLinkRow(row: PortfolioProjectTable): PortfolioProjectLinkRecord {
  return {
    portfolioId: row.portfolio_id as PortfolioId,
    projectId: row.project_id as ProjectId,
    workspaceId: row.workspace_id as WorkspaceId,
    position: Number(row.position),
    addedAt: row.added_at,
  };
}

function mapCapacityRow(row: UserCapacityTable): UserCapacityRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    userId: row.user_id as UserId,
    weeklyCapacityTasks: Number(row.weekly_capacity_tasks),
    weeklyCapacityHours: Number(row.weekly_capacity_hours),
    defaultTaskHours: Number(row.default_task_hours),
    version: Number(row.version),
    updatedBy: row.updated_by ? (row.updated_by as UserId) : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/**
 * Builds the Kysely repository for workspace portfolios, portfolio-project
 * memberships, user capacity profiles, and single-snapshot multi-project task
 * aggregations.
 */
export function createPortfolioRepositories(ctx: KyselyRepoContext): {
  portfolios: PortfolioRepository;
} {
  const { executor, mapError, assertActive, driver } = ctx;

  // Filter after resolving inherited projects. An undated parent may have a
  // child due this week. Both summary and drill-down use exactly this scope.
  function* taskScopes(projectIds: readonly ProjectId[], filter: ResolvedTaskFilter) {
    const ids = [...new Set(projectIds)];
    const conditions = buildTaskFilterCondition(filter, driver);
    const cycleGuard =
      driver === "postgres"
        ? sql`strpos(scope.path, '|' || child.id || '|') = 0`
        : sql`instr(scope.path, '|' || child.id || '|') = 0`;

    for (let i = 0; i < ids.length; i += IN_CLAUSE_BATCH_SIZE) {
      const chunk = ids.slice(i, i + IN_CLAUSE_BATCH_SIZE);
      const projectIdList = sql.join(
        chunk.map((pid) => sql`${pid}`),
        sql`, `,
      );

      if (!filter.includeSubtasks) {
        yield {
          project: sql`tasks.project_id`,
          from: sql`FROM tasks
            LEFT JOIN project_statuses ON project_statuses.id = tasks.status_id
            WHERE ${conditions} AND tasks.project_id IN (${projectIdList})`,
        };
        continue;
      }
      yield {
        project: sql`ds.effective_project_id`,
        from: sql`FROM (
            WITH RECURSIVE project_scope(id, effective_project_id, depth, path) AS (
              SELECT base.id, base.project_id, 0, '|' || base.id || '|'
              FROM tasks base
              WHERE base.project_id IN (${projectIdList})
                AND base.deleted_at IS NULL
              UNION ALL
              SELECT child.id, scope.effective_project_id, scope.depth + 1, scope.path || child.id || '|'
              FROM tasks child
              INNER JOIN project_scope scope ON child.parent_task_id = scope.id
              WHERE scope.depth < ${MAX_PARENT_HOPS}
                AND child.deleted_at IS NULL
                AND child.project_id IS NULL
                AND ${cycleGuard}
            )
            SELECT DISTINCT id, effective_project_id FROM project_scope
          ) ds
          INNER JOIN tasks ON tasks.id = ds.id
          LEFT JOIN project_statuses ON project_statuses.id = tasks.status_id
          WHERE ${conditions}`,
      };
    }
  }

  const portfolios: PortfolioRepository = {
    async briefings(portfolio, week) {
      let query = executor.selectFrom("portfolio_briefings").select("content_json").where("portfolio_id","=",portfolio);
      if (week) query = query.where("week_start","=",week);
      const rows = await runQuery(()=>query.orderBy("week_start","desc").orderBy("revision","desc").execute(),mapError,assertActive);
      return rows.map(row=>JSON.parse(row.content_json) as unknown);
    },
    async publishBriefing(portfolio,week,author,revision,content) {
      const saved = await runQuery(()=>executor.insertInto("portfolio_briefings").values({
        portfolio_id:portfolio,week_start:week,author_id:author,revision,content_json:JSON.stringify(content),
      }).onConflict(c=>c.columns(["portfolio_id","week_start","author_id","revision"]).doNothing())
        .returning("revision").executeTakeFirst(),mapError,assertActive);
      return !!saved;
    },
    async investmentFlows(workspace, filter) {
      let query = executor.selectFrom("investment_workflows as f").innerJoin("portfolios as p", "p.id", "f.portfolio_id")
        .select("f.content_json").where("p.workspace_id", "=", workspace).where("p.deleted_at", "is", null);
      if ("portfolio" in filter) {
        query = query.where("f.portfolio_id", "=", filter.portfolio);
        if (filter.quarter) query = query.where("f.quarter", "=", filter.quarter);
      } else if ("pending" in filter) {
        query = query.where("p.archived_at","is",null).where(eb=>eb.or([eb("f.queue_user_id","is not",null),eb("f.change_decider","is not",null)]));
      } else {
        query = query.where("p.archived_at","is",null).where(eb=>eb.or([
          eb("f.change_decider","=",filter.recipient), eb("f.queue_user_id","=",filter.recipient), eb("f.queue_owner_id","=",filter.recipient),
        ])).orderBy("f.quarter","desc").orderBy("f.portfolio_id");
      }
      const rows = await runQuery(() => query.execute(), mapError, assertActive);
      return rows.map(row => JSON.parse(row.content_json) as unknown);
    },
    async saveInvestmentFlow(portfolio, quarter, proposal, version, content, recipient, owner, changeDecider) {
      const data = { change_decider: changeDecider ?? null, proposal_revision: proposal, queue_user_id: recipient, queue_owner_id: owner,
        version: version + 1, content_json: JSON.stringify(content) };
      const saved = await runQuery(() => version === 0
        ? executor.insertInto("investment_workflows").values({ ...data, portfolio_id: portfolio, quarter })
          .onConflict(c => c.columns(["portfolio_id", "quarter"]).doNothing()).returning("version").executeTakeFirst()
        : executor.updateTable("investment_workflows").set(data).where("portfolio_id", "=", portfolio)
          .where("quarter", "=", quarter).where("version", "=", version).returning("version").executeTakeFirst(),
        mapError, assertActive);
      return !!saved;
    },
    async investment(portfolio, quarter, revision) {
      let query = executor.selectFrom("investment_comparisons").select("content_json")
        .where("portfolio_id", "=", portfolio).where("quarter", "=", quarter);
      if (revision !== undefined) query = query.where("revision", "=", revision);
      const row = await runQuery(() => query.orderBy("revision", "desc").limit(1).executeTakeFirst(),
        mapError, assertActive);
      return row ? JSON.parse(row.content_json) : null;
    },
    async recordInvestment(portfolio, quarter, revision, snapshot) {
      const row = await runQuery(() => executor.insertInto("investment_comparisons").values({
        portfolio_id: portfolio, quarter, revision, content_json: JSON.stringify(snapshot),
      }).onConflict(c => c.columns(["portfolio_id", "quarter", "revision"]).doNothing())
        .returning("revision").executeTakeFirst(), mapError, assertActive);
      return !!row;
    },
    async planning(projectIds, kind, lock = false) {
      const results = [];
      for (let i = 0; i < projectIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const query = executor.selectFrom("project_planning").selectAll().where("kind", "=", kind)
          .where("project_id", "in", projectIds.slice(i, i + IN_CLAUSE_BATCH_SIZE));
        const rows = await runQuery(() => (lock && driver === "postgres" ? query.forUpdate() : query).execute(),
          mapError, assertActive);
        for (const row of rows) results.push({
          projectId: row.project_id as ProjectId, kind, revision: Number(row.revision),
          content: JSON.parse(row.content_json) as unknown,
        });
      }
      return results;
    },
    async savePlan({ projectId, kind, revision, content }) {
      const data = { revision: revision + 1, content_json: JSON.stringify(content) };
      const result = await runQuery(() => revision === 0
        ? executor.insertInto("project_planning").values({ project_id: projectId, kind, ...data })
            .onConflict(c => c.columns(["project_id", "kind"]).doNothing()).returning("revision").executeTakeFirst()
        : executor.updateTable("project_planning").set(data).where("project_id", "=", projectId)
            .where("kind", "=", kind).where("revision", "=", revision).returning("revision").executeTakeFirst(),
        mapError, assertActive);
      return !!result;
    },
    async listPortfoliosByWorkspace(
      workspaceId: WorkspaceId,
      options?: { readonly includeDeleted?: boolean },
    ): Promise<PortfolioRecord[]> {
      if (!(await hasPortfolioTables(ctx))) {
        return [];
      }
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("portfolios")
            .selectAll()
            .select(eb => eb.exists(eb.selectFrom("portfolio_briefings")
              .select("portfolio_id").whereRef("portfolio_id","=","portfolios.id")).as("has_briefings"))
            .select(eb => eb.exists(eb.selectFrom("investment_workflows")
              .select("portfolio_id").whereRef("portfolio_id","=","portfolios.id")).as("has_history"))
            .where("workspace_id", "=", workspaceId);
          if (!options?.includeDeleted) {
            query = query.where("deleted_at", "is", null);
          }
          return query.orderBy("name", "asc").orderBy("id", "asc").execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(row => ({ ...mapPortfolioRow(row), ...((row.has_history || row.has_briefings) && { deletionProtected: true }) }));
    },

    async findPortfolioById(
      portfolioId: PortfolioId,
      options?: { readonly forUpdate?: boolean; readonly includeDeleted?: boolean },
    ): Promise<PortfolioRecord | null> {
      if (!(await hasPortfolioTables(ctx))) {
        return null;
      }
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("portfolios")
            .selectAll()
            .where("id", "=", portfolioId);
          if (!options?.includeDeleted) {
            query = query.where("deleted_at", "is", null);
          }
          return options?.forUpdate && driver === "postgres"
            ? query.forUpdate().executeTakeFirst()
            : query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapPortfolioRow(row) : null;
    },

    async countActivePortfoliosByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<number> {
      if (!(await hasPortfolioTables(ctx))) {
        return 0;
      }
      const row = await runQuery(
        () =>
          executor
            .selectFrom("portfolios")
            .select(sql<number>`count(*)`.as("cnt"))
            .where("workspace_id", "=", workspaceId)
            .where("deleted_at", "is", null)
            .where("archived_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.cnt ?? 0);
    },

    async createPortfolio(
      input: Omit<PortfolioRecord, "deletedAt">,
    ): Promise<PortfolioRecord | "duplicate_name"> {
      try {
        const inserted = await runQuery(
          () =>
            executor
              .insertInto("portfolios")
              .values({
                id: input.id,
                workspace_id: input.workspaceId,
                name: input.name,
                description: input.description,
                color: input.color,
                owner_user_id: input.ownerUserId,
                version: input.version,
                archived_at: null,
                deleted_at: null,
                created_by: input.createdBy,
                created_at: input.createdAt,
                updated_at: input.updatedAt,
              })
              .returningAll()
              .executeTakeFirstOrThrow(),
          mapError,
          assertActive,
        );
        return mapPortfolioRow(inserted);
      } catch (error) {
        if (isPersistenceError(error) && error.code === "UNIQUE_VIOLATION") {
          return "duplicate_name";
        }
        throw error;
      }
    },

    async updatePortfolio(
      portfolioId: PortfolioId,
      input: UpdatePortfolioInput,
    ): Promise<UpdatePortfolioResult> {
      try {
        const updated = await runQuery(
          () =>
            executor
              .updateTable("portfolios")
              .set({
                ...(input.archivedAt !== undefined ? { archived_at: input.archivedAt } : {}),
                ...(input.name !== undefined ? { name: input.name } : {}),
                ...(input.description !== undefined
                  ? { description: input.description }
                  : {}),
                ...(input.color !== undefined ? { color: input.color } : {}),
                ...(input.ownerUserId !== undefined
                  ? { owner_user_id: input.ownerUserId }
                  : {}),
                version: input.expectedVersion + 1,
                updated_at: input.updatedAt,
              })
              .where("id", "=", portfolioId)
              .where("version", "=", input.expectedVersion)
              .where("deleted_at", "is", null)
              .returningAll()
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (updated) {
          return { kind: "updated", portfolio: mapPortfolioRow(updated) };
        }
        const existing = await this.findPortfolioById(portfolioId);
        return existing ? { kind: "version_conflict" } : { kind: "not_found" };
      } catch (error) {
        if (isPersistenceError(error) && error.code === "UNIQUE_VIOLATION") {
          return { kind: "duplicate_name" };
        }
        throw error;
      }
    },

    async softDeletePortfolio(
      portfolioId: PortfolioId,
      expectedVersion: number | undefined,
      deletedAt: string,
    ): Promise<UpdatePortfolioResult> {
      const updated = await runQuery(
        () => {
          let query = executor
            .updateTable("portfolios")
            .set({
              deleted_at: deletedAt,
              version: sql<number>`version + 1`,
              updated_at: deletedAt,
            })
            .where("id", "=", portfolioId)
            .where("deleted_at", "is", null);
          if (expectedVersion !== undefined) {
            query = query.where("version", "=", expectedVersion);
          }
          return query.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (updated) {
        return { kind: "updated", portfolio: mapPortfolioRow(updated) };
      }
      const existing = await this.findPortfolioById(portfolioId);
      return existing ? { kind: "version_conflict" } : { kind: "not_found" };
    },

    async listPortfolioProjectLinks(
      portfolioIds: readonly PortfolioId[],
    ): Promise<PortfolioProjectLinkRecord[]> {
      const uniqueIds = Array.from(new Set(portfolioIds));
      if (uniqueIds.length === 0 || !(await hasPortfolioTables(ctx))) {
        return [];
      }
      const results: PortfolioProjectLinkRecord[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const batch = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("portfolio_projects")
              .selectAll()
              .where("portfolio_id", "in", batch)
              .orderBy("position", "asc")
              .orderBy("project_id", "asc")
              .execute(),
          mapError,
          assertActive,
        );
        results.push(...rows.map(mapLinkRow));
      }
      return results;
    },

    async replacePortfolioProjects(
      portfolioId: PortfolioId,
      workspaceId: WorkspaceId,
      orderedProjectIds: readonly ProjectId[],
      expectedVersion: number,
      updatedAt: string,
    ): Promise<UpdatePortfolioResult> {
      const updatedPortfolio = await runQuery(
        () =>
          executor
            .updateTable("portfolios")
            .set({
              version: expectedVersion + 1,
              updated_at: updatedAt,
            })
            .where("id", "=", portfolioId)
            .where("workspace_id", "=", workspaceId)
            .where("version", "=", expectedVersion)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!updatedPortfolio) {
        const existing = await this.findPortfolioById(portfolioId);
        return existing ? { kind: "version_conflict" } : { kind: "not_found" };
      }

      await runQuery(
        () =>
          executor
            .deleteFrom("portfolio_projects")
            .where("portfolio_id", "=", portfolioId)
            .execute(),
        mapError,
        assertActive,
      );

      for (let i = 0; i < orderedProjectIds.length; i += 1) {
        const projectId = orderedProjectIds[i]!;
        await runQuery(
          () =>
            executor
              .insertInto("portfolio_projects")
              .values({
                portfolio_id: portfolioId,
                project_id: projectId,
                workspace_id: workspaceId,
                position: i,
                added_at: updatedAt,
              })
              .execute(),
          mapError,
          assertActive,
        );
      }

      return { kind: "updated", portfolio: mapPortfolioRow(updatedPortfolio) };
    },

    async listUserCapacitiesByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<UserCapacityRecord[]> {
      if (!(await hasPortfolioTables(ctx))) {
        return [];
      }
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("user_capacities")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .orderBy("user_id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapCapacityRow);
    },

    async findUserCapacity(
      workspaceId: WorkspaceId,
      userId: UserId,
      options?: { readonly forUpdate?: boolean },
    ): Promise<UserCapacityRecord | null> {
      if (!(await hasPortfolioTables(ctx))) {
        return null;
      }
      const row = await runQuery(
        () => {
          const query = executor
            .selectFrom("user_capacities")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId);
          return options?.forUpdate && driver === "postgres"
            ? query.forUpdate().executeTakeFirst()
            : query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapCapacityRow(row) : null;
    },

    async upsertUserCapacity(
      input: UpsertUserCapacityInput,
    ): Promise<UpsertUserCapacityResult> {
      const existing = await this.findUserCapacity(
        input.workspaceId,
        input.userId,
        { forUpdate: true },
      );
      if (existing) {
        if (
          input.expectedVersion !== undefined &&
          existing.version !== input.expectedVersion
        ) {
          return { kind: "version_conflict" };
        }
        const updated = await runQuery(
          () =>
            executor
              .updateTable("user_capacities")
              .set({
                weekly_capacity_tasks: input.weeklyCapacityTasks,
                weekly_capacity_hours: input.weeklyCapacityHours,
                default_task_hours: input.defaultTaskHours,
                version: existing.version + 1,
                updated_by: input.updatedBy,
                updated_at: input.nowIso,
              })
              .where("workspace_id", "=", input.workspaceId)
              .where("user_id", "=", input.userId)
              .where("version", "=", existing.version)
              .returningAll()
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (!updated) {
          return { kind: "version_conflict" };
        }
        return { kind: "upserted", capacity: mapCapacityRow(updated) };
      }

      if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
        return { kind: "version_conflict" };
      }

      // Conflict-safe insert avoids aborting PostgreSQL outer transactions (`25P02`)
      // so callers can read back the winning row's version in the same UoW.
      const inserted = await runQuery(
        () =>
          executor
            .insertInto("user_capacities")
            .values({
              workspace_id: input.workspaceId,
              user_id: input.userId,
              weekly_capacity_tasks: input.weeklyCapacityTasks,
              weekly_capacity_hours: input.weeklyCapacityHours,
              default_task_hours: input.defaultTaskHours,
              version: 1,
              updated_by: input.updatedBy,
              created_at: input.nowIso,
              updated_at: input.nowIso,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "user_id"]).doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!inserted) {
        return { kind: "version_conflict" };
      }
      return { kind: "upserted", capacity: mapCapacityRow(inserted) };
    },

    async deleteUserCapacity(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<boolean> {
      const deleted = await runQuery(
        () =>
          executor
            .deleteFrom("user_capacities")
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(deleted?.numDeletedRows ?? 0) > 0;
    },

    async reviewTasks(projectIds, filter, metric) {
      const tasks = [];
      for (const { project, from } of taskScopes(projectIds, filter)) {
        // Reuse the exact recursive scope and completion / due predicates of the totals.
        const result = await runQuery(() => sql<{
          id: TaskPublicId; project_id: ProjectId; version: number; title: string; due_on: string | null;
        }>`
          SELECT tasks.id, tasks.title, tasks.version, tasks.due_on, ${project} AS project_id
          ${from} AND ${buildTaskCompletionCaseSql()} = ${metric === "completed" ? 1 : 0}
          ${metric === "overdue" ? sql`AND ${buildTaskDueBucketCaseSql(filter.asOfDate)} = 'overdue'` : sql``}
          ${metric === "milestone" ? sql`AND tasks.task_kind = 'milestone' AND tasks.due_on IS NOT NULL` : sql``}
          ORDER BY tasks.due_on, tasks.id
        `.execute(executor), mapError, assertActive);
        for (const row of result.rows) tasks.push({
          id: row.id, title: row.title, version: Number(row.version), projectId: row.project_id, dueOn: row.due_on,
        });
      }
      return tasks;
    },

    async aggregateProjectsTasks(projectIds, filter) {
      const aggregated: PortfolioTaskRollupRow[] = [];
      for (const { project, from } of taskScopes(projectIds, filter)) {
        const rows = await runQuery(
          async () => {
            const res = await sql<{
              effective_project_id: string;
              assignee_id: string | null;
              is_completed: number | string;
              due_bucket: TaskDueBucket;
              task_count: number | string;
              progress_sum: number | string;
            }>`
              SELECT scoped.effective_project_id, scoped.assignee_id, scoped.is_completed,
                     scoped.due_bucket, COUNT(*) AS task_count,
                     COALESCE(SUM(scoped.progress), 0) AS progress_sum
              FROM (
                SELECT ${project} AS effective_project_id, tasks.assignee_id,
                       ${buildTaskCompletionCaseSql()} AS is_completed,
                       ${buildTaskDueBucketCaseSql(filter.asOfDate)} AS due_bucket,
                       tasks.progress
                ${from}
              ) AS scoped
              GROUP BY scoped.effective_project_id, scoped.assignee_id,
                       scoped.is_completed, scoped.due_bucket
            `.execute(executor);
            return res.rows;
          },
          mapError,
          assertActive,
        );
        for (const row of rows) {
          aggregated.push({
            effectiveProjectId: row.effective_project_id as ProjectId,
            assigneeId: row.assignee_id ? (row.assignee_id as UserId) : null,
            isCompleted: Number(row.is_completed) === 1,
            dueBucket: row.due_bucket,
            taskCount: Number(row.task_count),
            progressSum: Number(row.progress_sum),
          });
        }
      }
      return aggregated;
    },

    async listEffort(projectIds, filter) {
      const groups = [];
      for (const { from } of taskScopes(projectIds, filter)) {
        const result = await runQuery(() => sql<{
          assignee_id: UserId; start_on: string | null; due_on: string | null;
          estimate_hours: number | null; n: string | number;
        }>`SELECT tasks.assignee_id, tasks.start_on, tasks.due_on, tasks.estimate_hours, COUNT(*) AS n
          ${from} AND tasks.assignee_id IS NOT NULL AND ${buildTaskCompletionCaseSql()} = 0
          GROUP BY tasks.assignee_id, tasks.start_on, tasks.due_on, tasks.estimate_hours`.execute(executor),
          mapError, assertActive);
        for (const row of result.rows) groups.push({
          assigneeId: row.assignee_id, startOn: row.start_on, dueOn: row.due_on,
          hours: row.estimate_hours == null ? null : Number(row.estimate_hours), count: Number(row.n),
        });
      }
      return groups;
    },

    async listOpenWorkloadTasks(projectIds, filter, userId) {
      const tasks = [];
      for (const { project, from } of taskScopes(projectIds, filter)) {
        const result = await runQuery(
          () => sql<{
            id: TaskPublicId;
            version: number;
            title: string;
            project_id: ProjectId;
            start_on: string | null; estimate_hours: number | null; actual_hours: number | null;
            due_on: string | null;
            assignee_id: UserId | null;
          }>`
            SELECT tasks.id, tasks.assignee_id, tasks.version, tasks.title, tasks.start_on, tasks.estimate_hours, tasks.actual_hours, ${project} AS project_id, tasks.due_on
            ${from}
              ${userId ? sql`AND tasks.assignee_id = ${userId}` : sql``}
              AND ${buildTaskCompletionCaseSql()} = 0
          `.execute(executor),
          mapError,
          assertActive,
        );
        for (const row of result.rows) {
          tasks.push({
            id: row.id, title: row.title, version: Number(row.version), assigneeId: row.assignee_id,
            projectId: row.project_id, dueOn: row.due_on, startOn: row.start_on,
            ...(row.actual_hours != null && { actualHours: Number(row.actual_hours) }),
            estimateHours: row.estimate_hours == null ? null : Number(row.estimate_hours),
          });
        }
      }
      return tasks;
    },
  };

  return { portfolios };
}
