import { validSourceFilter } from "@prood/domain";
import { statusFieldsEnabled } from "./status-values.js";
import { syncStatusDefinition, translateStatusTokens } from "../status-fields.js";
import {
  hasProjectLifecycleColumns,
  type KyselyRepoContext,
  runQuery,
} from "./shared.js";
import { sql, type Selectable } from "kysely";
import type {
  CreateProjectInput,
  CreateProjectSectionInput,
  CreateProjectStatusInput,
  CreateProjectViewTabInput,
  DeleteProjectViewTabResult,
  ProjectMembershipRecord,
  ProjectOverviewContentRecord,
  ProjectOverviewRecord,
  ProjectRecord,
  ProjectRepository,
  ProjectSectionRecord,
  ProjectSectionRepository,
  ProjectStatusRecord,
  ProjectStatusRepository,
  ProjectViewTabRecord,
  ProjectViewTabRepository,
  UpdateProjectInput,
  UpdateProjectSectionInput,
  UpdateProjectStatusInput,
  UpdateProjectViewTabInput,
  UpdateProjectViewTabResult,
  UpsertProjectMembershipInput,
  UserFavoriteRecord,
  UserFavoriteRepository,
  UserRecentItemRecord,
  UserRecentItemRepository,
} from "@prood/application";
import type {
  ProjectViewLayoutDto,
  ProjectViewTabFilterDto,
} from "@prood/contracts";
import {
  isProjectViewKind,
  unsectionedGroupId,
  isTaskDueFilter,
  sanitizeProjectViewLayout,
  TASK_COMPLETION_FILTERS,
  TASK_KINDS,
  type MembershipId,
  type ProjectColor,
  type ProjectHealthStatus,
  type ProjectId,
  type ProjectKind,
  type ProjectRole,
  type ProjectViewTabId,
  type ProjectVisibility,
  type SectionId,
  type StatusCategory,
  type StatusId,
  type TaskCompletionFilter,
  type TaskKind,
  type TaskPublicId,
  type UserFavoriteTargetType,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  ProjectMembershipTable,
  ProjectSectionTable,
  ProjectStatusTable,
  ProjectTable,
  ProjectViewTabTable,
  UserFavoriteTable,
  UserRecentItemTable,
} from "../schema.js";

function toProjectRecord(row: Selectable<ProjectTable>): ProjectRecord {
  return {
    id: row.id as ProjectId,
    workspaceId: row.workspace_id as WorkspaceId,
    kind: row.kind as ProjectKind,
    visibility: row.visibility as ProjectVisibility,
    name: row.name,
    description: row.description,
    color: (row.color as ProjectColor | null) ?? null,
    icon: row.icon ?? null,
    projectStatus: (row.project_status as ProjectHealthStatus | null) ?? null,
    sourceTemplateId: row.source_template_id
      ? (row.source_template_id as import("@prood/domain").ProjectTemplateId)
      : null,
    sourceTemplateVersion:
      row.source_template_version !== null && row.source_template_version !== undefined
        ? Number(row.source_template_version)
        : null,
    archivedAt: row.archived_at,
    deletedAt: row.deleted_at ?? null,
    version: Number(row.version ?? 1),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toUserFavoriteRecord(
  row: Selectable<UserFavoriteTable>,
): UserFavoriteRecord {
  return {
    userId: row.user_id as UserId,
    workspaceId: row.workspace_id as WorkspaceId,
    targetType: row.target_type as UserFavoriteTargetType,
    targetId: row.target_id as ProjectId | TaskPublicId,
    position: Number(row.position),
    createdAt: row.created_at,
  };
}

function toUserRecentItemRecord(
  row: Selectable<UserRecentItemTable>,
): UserRecentItemRecord {
  return {
    userId: row.user_id as UserId,
    workspaceId: row.workspace_id as WorkspaceId,
    targetType: row.target_type as UserFavoriteTargetType,
    targetId: row.target_id as ProjectId | TaskPublicId,
    lastOpenedAt: row.last_opened_at,
  };
}

function toProjectMembershipRecord(
  row: ProjectMembershipTable,
): ProjectMembershipRecord {
  return {
    id: row.id as MembershipId,
    projectId: row.project_id as ProjectId,
    userId: row.user_id as UserId,
    role: row.role as ProjectRole,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

type StatusRow = Selectable<ProjectStatusTable> & { options?: string; fieldVersion?: number };

function statusPalette(row?: StatusRow) {
  const choices: import("@prood/domain").CustomFieldOptionDefinition[] = JSON.parse(row?.options ?? "[]");
  return new Map(choices.map(option => [String(option.id), option.color]));
}

function toProjectStatusRecord(row: StatusRow, colors = statusPalette(row)): ProjectStatusRecord {
  return {
    ...(row.options ? {
      color: colors.get(row.option_id ?? ""),
      fieldVersion: Number(row.fieldVersion),
    } : {}),
    id: row.id as StatusId,
    ...(row.field_id && row.option_id ? {
      fieldId: row.field_id as import("@prood/domain").CustomFieldId,
      optionId: row.option_id as import("@prood/domain").CustomFieldOptionId,
    } : {}),
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    name: row.name,
    category: row.category as StatusCategory,
    position: Number(row.position),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProjectSectionRecord(
  row: import("kysely").Selectable<ProjectSectionTable>,
): ProjectSectionRecord {
  return {
    id: row.id as SectionId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    name: row.name,
    sortOrder: row.sort_order,
    version: Number(row.version),
    createdBy: (row.created_by as UserId | null) ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at ?? null,
  };
}

function parseStoredStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries = value.filter(
    (entry): entry is string => typeof entry === "string",
  );
  return entries.length > 0 ? entries : undefined;
}

function parseProjectViewTabFilters(raw: string): ProjectViewTabFilterDto {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    parsed = null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const source = parsed as Record<string, unknown>;
  const filters: ProjectViewTabFilterDto = {};
  const status = parseStoredStringArray(source.status);
  if (status) {
    filters.status = status;
  }
  const section = parseStoredStringArray(source.section);
  if (section) {
    filters.section = section;
  }
  const assignee = parseStoredStringArray(source.assignee);
  if (assignee) {
    filters.assignee = assignee;
  }
  const createdBy = parseStoredStringArray(source.createdBy);
  if (createdBy) {
    filters.createdBy = createdBy;
  }
  const cf = parseStoredStringArray(source.cf);
  if (cf) {
    filters.cf = cf;
  }
  if (Array.isArray(source.dueBucket)) {
    const buckets = source.dueBucket.filter(isTaskDueFilter);
    if (buckets.length > 0) {
      filters.dueBucket = buckets;
    }
  }
  if (Array.isArray(source.taskKind)) {
    const kinds = source.taskKind.filter(
      (entry): entry is TaskKind =>
        typeof entry === "string" &&
        (TASK_KINDS as readonly string[]).includes(entry),
    );
    if (kinds.length > 0) {
      filters.taskKind = kinds;
    }
  }
  if (validSourceFilter(source.source)) filters.source = source.source;
  if (
    typeof source.completion === "string" &&
    (TASK_COMPLETION_FILTERS as readonly string[]).includes(source.completion)
  ) {
    filters.completion = source.completion as TaskCompletionFilter;
  }
  if (typeof source.includeSubtasks === "boolean") {
    filters.includeSubtasks = source.includeSubtasks;
  }
  return filters;
}

function parseProjectViewTabLayout(
  raw: string | null | undefined,
): ProjectViewLayoutDto {
  if (typeof raw !== "string") {
    return {};
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
  return sanitizeProjectViewLayout(parsed) ?? {};
}

function toProjectViewTabRecord(
  row: Selectable<ProjectViewTabTable>,
): ProjectViewTabRecord {
  return {
    id: row.id as ProjectViewTabId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    name: row.name,
    viewKind: isProjectViewKind(row.view_kind) ? row.view_kind : "list",
    filters: parseProjectViewTabFilters(row.filter_json),
    icon: row.icon ?? null,
    layout: parseProjectViewTabLayout(row.layout_json),
    position: Number(row.position),
    isDefault: Number(row.is_default) === 1,
    version: Number(row.version),
    createdBy: (row.created_by as UserId | null) ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function createProjectRepositories(ctx: KyselyRepoContext) {
  const { executor, mapError, assertActive, driver } = ctx;
  const projects: ProjectRepository = {
    async readOverview(projectId: ProjectId): Promise<ProjectOverviewRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_overviews")
            .selectAll()
            .where("project_id", "=", projectId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      return {
        projectId: row.project_id as ProjectId,
        revision: row.revision,
        content: JSON.parse(row.content_json) as ProjectOverviewContentRecord,
        updatedAt: row.updated_at,
      };
    },

    async saveOverview(input): Promise<ProjectOverviewRecord | null> {
      const json = JSON.stringify(input.content);
      const row = await runQuery(
        () =>
          input.expectedRevision === 0
            ? executor
                .insertInto("project_overviews")
                .values({
                  project_id: input.projectId,
                  revision: 1,
                  content_json: json,
                  updated_at: input.updatedAt,
                })
                .onConflict((oc) => oc.column("project_id").doNothing())
                .returningAll()
                .executeTakeFirst()
            : executor
                .updateTable("project_overviews")
                .set({
                  revision: input.expectedRevision + 1,
                  content_json: json,
                  updated_at: input.updatedAt,
                })
                .where("project_id", "=", input.projectId)
                .where("revision", "=", input.expectedRevision)
                .returningAll()
                .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      return {
        projectId: row.project_id as ProjectId,
        revision: row.revision,
        content: JSON.parse(row.content_json) as ProjectOverviewContentRecord,
        updatedAt: row.updated_at,
      };
    },

    async listSidebarOrder(workspaceId, userId) {
      // Upgrade tests can read a pre-v45 database before finishing migrations.
      if (ctx.schemaCapabilities?.hasSidebarProjectOrder === false) return [];
      const rows = await runQuery(
        () => executor.selectFrom("user_sidebar_project_order")
          .select("project_id")
          .where("workspace_id", "=", workspaceId)
          .where("user_id", "=", userId)
          .orderBy("position")
          .execute(),
        mapError,
        assertActive,
      );
      return rows.map(row => row.project_id as ProjectId);
    },

    async saveSidebarOrder(workspaceId, userId, ids) {
      // The caller holds the membership lock for this read/modify/write cycle.
      // Batch writes to remain below either driver's bound parameter limit.
      for (let i = 0; i < ids.length; i += 200) {
        const rows = ids.slice(i, i + 200).map((id, offset) => ({
          workspace_id: workspaceId,
          user_id: userId,
          project_id: id,
          position: i + offset,
        }));
        await runQuery(
          () => executor.insertInto("user_sidebar_project_order")
            .values(rows)
            .onConflict(oc => oc.columns(["workspace_id", "user_id", "project_id"])
              .doUpdateSet(eb => ({ position: eb.ref("excluded.position") })))
            .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async create(input: CreateProjectInput): Promise<ProjectRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("projects")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              kind: input.kind,
              visibility: input.visibility,
              name: input.name,
              description: input.description,
              ...(input.color !== undefined ? { color: input.color } : {}),
              ...(input.icon !== undefined ? { icon: input.icon } : {}),
              ...(input.projectStatus !== undefined
                ? { project_status: input.projectStatus }
                : {}),
              ...(input.sourceTemplateId !== undefined
                ? { source_template_id: input.sourceTemplateId }
                : {}),
              ...(input.sourceTemplateVersion !== undefined
                ? { source_template_version: input.sourceTemplateVersion }
                : {}),
              archived_at: null,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toProjectRecord(row);
    },

    async findById(id: ProjectId): Promise<ProjectRecord | null> {
      const hasLifecycle = await hasProjectLifecycleColumns(ctx);
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .selectAll()
            .where("id", "=", id)
            .where("archived_at", "is", null);
          if (hasLifecycle) {
            query = query.where("deleted_at", "is", null);
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async findByIdForUpdate(id: ProjectId): Promise<ProjectRecord | null> {
      const hasLifecycle = await hasProjectLifecycleColumns(ctx);
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .selectAll()
            .where("id", "=", id)
            .where("archived_at", "is", null);
          if (hasLifecycle) {
            query = query.where("deleted_at", "is", null);
          }
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async findByIdIncludingLifecycle(
      id: ProjectId,
      forUpdate = false,
    ): Promise<ProjectRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .selectAll()
            .where("id", "=", id);
          if (forUpdate && driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async lockForTaskWrite(id: ProjectId): Promise<boolean> {
      const hasLifecycle = await hasProjectLifecycleColumns(ctx);
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .select("id")
            .where("id", "=", id)
            .where("archived_at", "is", null);
          if (hasLifecycle) {
            query = query.where("deleted_at", "is", null);
          }
          if (driver === "postgres") {
            query = query.forKeyShare();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async updateKind(
      id: ProjectId,
      kind: ProjectKind,
      updatedAt: string,
    ): Promise<ProjectRecord | null> {
      const hasLifecycle = await hasProjectLifecycleColumns(ctx);
      const row = await runQuery(
        () => {
          let query = executor
            .updateTable("projects")
            .set({
              kind,
              updated_at: updatedAt,
              ...(hasLifecycle ? { version: sql<number>`version + 1` } : {}),
            })
            .where("id", "=", id)
            .where("archived_at", "is", null);
          if (hasLifecycle) {
            query = query.where("deleted_at", "is", null);
          }
          return query.returningAll().executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async update(
      id: ProjectId,
      input: UpdateProjectInput,
    ): Promise<ProjectRecord | null> {
      const patch: Record<string, unknown> = {
        updated_at: input.updatedAt,
        version: sql<number>`version + 1`,
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.description !== undefined) patch.description = input.description;
      if (input.visibility !== undefined) patch.visibility = input.visibility;
      if (input.color !== undefined) patch.color = input.color;
      if (input.icon !== undefined) patch.icon = input.icon;
      if (input.projectStatus !== undefined) {
        patch.project_status = input.projectStatus;
      }
      if (input.archivedAt !== undefined) patch.archived_at = input.archivedAt;
      if (input.deletedAt !== undefined) patch.deleted_at = input.deletedAt;

      const row = await runQuery(
        () =>
          executor
            .updateTable("projects")
            .set(patch as never)
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async listByWorkspace(
      workspaceId: WorkspaceId,
      options?: { includeArchived?: boolean; includeDeleted?: boolean },
    ): Promise<ProjectRecord[]> {
      const hasLifecycle = await hasProjectLifecycleColumns(ctx);
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .selectAll()
            .where("workspace_id", "=", workspaceId);
          if (!options?.includeArchived) {
            query = query.where("archived_at", "is", null);
          }
          if (hasLifecycle && !options?.includeDeleted) {
            query = query.where("deleted_at", "is", null);
          }
          return query.orderBy("created_at", "asc").orderBy("id", "asc").execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(toProjectRecord);
    },

    async upsertMembership(
      input: UpsertProjectMembershipInput,
    ): Promise<ProjectMembershipRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_memberships")
            .values({
              id: input.id,
              project_id: input.projectId,
              user_id: input.userId,
              role: input.role,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["project_id", "user_id"]).doUpdateSet({
                role: input.role,
                updated_at: input.createdAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toProjectMembershipRecord(row);
    },

    async findMembership(
      projectId: ProjectId,
      userId: UserId,
    ): Promise<ProjectMembershipRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_memberships")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectMembershipRecord(row) : null;
    },

    async listMemberships(
      projectId: ProjectId,
    ): Promise<ProjectMembershipRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_memberships")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toProjectMembershipRecord);
    },

    async listMembershipsForUserInWorkspace(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<Map<ProjectId, ProjectMembershipRecord>> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_memberships as pm")
            .innerJoin("projects as p", "p.id", "pm.project_id")
            .selectAll("pm")
            .where("p.workspace_id", "=", workspaceId)
            .where("pm.user_id", "=", userId)
            .execute(),
        mapError,
        assertActive,
      );
      const map = new Map<ProjectId, ProjectMembershipRecord>();
      for (const row of rows) {
        const mapped = toProjectMembershipRecord(row);
        map.set(mapped.projectId, mapped);
      }
      return map;
    },

    async deleteMembershipsForUserInWorkspace(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<number> {
      const rows = await runQuery(
        () =>
          executor
            .deleteFrom("project_memberships")
            .where("user_id", "=", userId)
            .where("project_id", "in", (eb) =>
              eb
                .selectFrom("projects")
                .select("id")
                .where("workspace_id", "=", workspaceId),
            )
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async deleteMembership(
      projectId: ProjectId,
      userId: UserId,
    ): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("project_memberships")
            .where("project_id", "=", projectId)
            .where("user_id", "=", userId)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
  };

  const statusRows = () => executor.selectFrom("project_statuses")
    .selectAll("project_statuses")
    .$if(statusFieldsEnabled(ctx), q => q
      .innerJoin("custom_field_definitions as field", "field.id", "project_statuses.field_id")
      .select(["field.options_json as options", "field.version as fieldVersion"]));

  const statuses: ProjectStatusRepository = {
    async isDetached(projectId) {
      if (!statusFieldsEnabled(ctx)) return false;
      return Boolean(await executor.selectFrom("project_statuses").select("id").where("project_id","=",projectId)
        .where("field_id","is",null).where("option_id","is not",null).executeTakeFirst());
    },
    async create(input: CreateProjectStatusInput): Promise<ProjectStatusRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_statuses")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              name: input.name,
              category: input.category,
              position: input.position,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      if (statusFieldsEnabled(ctx)) {
        await syncStatusDefinition(executor, input.projectId, input.createdAt, driver, input);
        return (await statuses.findById(input.id))!;
      }
      return toProjectStatusRecord(row);
    },

    async findById(id: StatusId): Promise<ProjectStatusRecord | null> {
      const row = await runQuery(
        () =>
          statusRows()
            .where("project_statuses.id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectStatusRecord(row) : null;
    },

    async listByProject(projectId: ProjectId): Promise<ProjectStatusRecord[]> {
      const rows = await runQuery(
        () =>
          statusRows()
            .where("project_statuses.project_id", "=", projectId)
            .orderBy("project_statuses.position", "asc")
            .orderBy("project_statuses.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      // One active status definition per project. Decode the shared palette once.
      const colors = statusPalette(rows[0]);
      return rows.map(row => toProjectStatusRecord(row, colors));
    },

    async update(
      id: StatusId,
      input: UpdateProjectStatusInput,
    ): Promise<ProjectStatusRecord | null> {
      const patch: Record<string, unknown> = {
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) {
        patch.name = input.name;
      }
      if (input.position !== undefined) {
        patch.position = input.position;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("project_statuses")
            .set(patch)
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (row && input.orderedIds?.length) {
        // Normalize gaps and ties under the project lock, then publish a single field revision.
        const positions = input.orderedIds.map((key, index) => sql`when ${key} then ${sql.lit(index)}`);
        await executor.updateTable("project_statuses")
          .set({ position: sql<number>`case id ${sql.join(positions, sql` `)} else position end`, updated_at: input.updatedAt })
          .where("project_id", "=", row.project_id).where("id", "in", input.orderedIds).execute();
      }
      if (row && statusFieldsEnabled(ctx)) {
        await syncStatusDefinition(executor, row.project_id, input.updatedAt, driver, { id, color: input.color });
        return statuses.findById(id);
      }
      return row ? toProjectStatusRecord(row) : null;
    },

    async deleteById(id: StatusId, updatedAt: string): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("project_statuses")
            .where("id", "=", id)
            .returning(["id", "project_id", "updated_at"])
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (row && statusFieldsEnabled(ctx)) await syncStatusDefinition(executor, row.project_id, updatedAt, driver);
      return row !== undefined;
    },
  };

  // Use the field's option IDs at rest, preserving the legacy URL/API contract.
  async function statusTokens(projectId: string, toStorage: boolean) {
    const links = await executor.selectFrom("project_statuses").select(["id", "option_id"])
      .where("project_id","=",projectId).execute();
    const map = new Map<string, string>();
    for (const s of links) if (s.option_id) {
      if (toStorage) map.set(s.id, s.option_id);
      else map.set(s.option_id, s.id);
    }
    return map;
  }
  async function translateFilters(raw: string, projectId: string, toStorage: boolean) {
    if (!statusFieldsEnabled(ctx) || !raw.includes(toStorage ? "sts_" : "cfo_")) return raw;
    return translateStatusTokens(raw, await statusTokens(projectId, toStorage));
  }
  async function viewRecord(row: Selectable<ProjectViewTabTable>) {
    return toProjectViewTabRecord({ ...row, filter_json: await translateFilters(row.filter_json, row.project_id, false) });
  }

  const projectViewTabs: ProjectViewTabRepository = {
    async readLayouts(projectId, userId) {
      const rows = await runQuery(() => executor.selectFrom("project_tab_settings")
        .selectAll().where("project_id", "=", projectId)
        .where("scope_key", "in", ["shared", userId]).execute(), mapError, assertActive);
      const personal = rows.find(row => row.user_id === userId);
      const shared = rows.find(row => row.user_id === null);
      return {
        revision: [shared?.revision ?? 0, personal?.revision ?? 0].join("."),
        personal: personal?.layout_json ? JSON.parse(personal.layout_json) : null,
        shared: shared?.layout_json ? JSON.parse(shared.layout_json) : null,
      };
    },
    async saveLayout(projectId, userId, layout) {
      const json = layout ? JSON.stringify(layout) : null;
      await runQuery(() => executor.insertInto("project_tab_settings").values({
        project_id: projectId, scope_key: userId ?? "shared", user_id: userId,
        layout_json: json, revision: 1,
      }).onConflict(oc => oc.columns(["project_id", "scope_key"]).doUpdateSet(eb => ({
        layout_json: json, revision: eb("project_tab_settings.revision", "+", 1),
      }))).execute(), mapError, assertActive);
    },

    async listByProject(projectId: ProjectId): Promise<ProjectViewTabRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_view_tabs")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("position", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      if (!statusFieldsEnabled(ctx) || !rows.some(row => row.filter_json.includes("cfo_"))) {
        return rows.map(toProjectViewTabRecord);
      }
      const tokens = await statusTokens(projectId, false);
      return rows.map(row => toProjectViewTabRecord({
        ...row, filter_json: translateStatusTokens(row.filter_json, tokens),
      }));
    },

    async findById(id: ProjectViewTabId): Promise<ProjectViewTabRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_view_tabs")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? viewRecord(row) : null;
    },

    async create(
      input: CreateProjectViewTabInput,
    ): Promise<ProjectViewTabRecord> {
      const storedFilters = await translateFilters(JSON.stringify(input.filters), input.projectId, true);
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_view_tabs")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              name: input.name,
              view_kind: input.viewKind,
              filter_json: storedFilters,
              ...(input.icon !== undefined && input.icon !== null
                ? { icon: input.icon }
                : {}),
              ...(input.layout !== undefined &&
              Object.keys(input.layout).length > 0
                ? { layout_json: JSON.stringify(input.layout) }
                : {}),
              position: input.position,
              is_default: input.isDefault ? 1 : 0,
              version: 1,
              created_by: input.createdBy,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return viewRecord(row);
    },

    async updateWithVersion(
      input: UpdateProjectViewTabInput,
    ): Promise<UpdateProjectViewTabResult> {
      const patch: Record<string, unknown> = {
        version: sql<number>`version + 1`,
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) {
        patch.name = input.name;
      }
      if (input.viewKind !== undefined) {
        patch.view_kind = input.viewKind;
      }
      if (input.filters !== undefined) {
        const tab = await executor.selectFrom("project_view_tabs").select("project_id")
          .where("id","=",input.id).executeTakeFirst();
        if (!tab) return { ok: false, reason: "NOT_FOUND" };
        patch.filter_json = await translateFilters(JSON.stringify(input.filters), tab.project_id, true);
      }
      if (input.icon !== undefined) {
        patch.icon = input.icon;
      }
      if (input.layout !== undefined) {
        patch.layout_json = JSON.stringify(input.layout);
      }
      if (input.isDefault !== undefined) {
        patch.is_default = input.isDefault ? 1 : 0;
      }
      const updated = await runQuery(
        () =>
          executor
            .updateTable("project_view_tabs")
            .set(patch)
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: await viewRecord(updated) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("project_view_tabs")
            .select(["version"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },

    async clearDefaultForProject(
      projectId: ProjectId,
      updatedAt: string,
    ): Promise<number> {
      const result = await runQuery(
        () =>
          executor
            .updateTable("project_view_tabs")
            .set({
              is_default: 0,
              version: sql<number>`version + 1`,
              updated_at: updatedAt,
            })
            .where("project_id", "=", projectId)
            .where("is_default", "=", 1)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows);
    },

    async reorderPositions(
      projectId: ProjectId,
      entries: ReadonlyArray<{ id: ProjectViewTabId; position: number }>,
      updatedAt: string,
    ): Promise<void> {
      for (const entry of entries) {
        await runQuery(
          () =>
            executor
              .updateTable("project_view_tabs")
              .set({ position: entry.position, updated_at: updatedAt })
              .where("id", "=", entry.id)
              .where("project_id", "=", projectId)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
      }
    },

    async deleteWithVersion(input: {
      id: ProjectViewTabId;
      expectedVersion?: number;
    }): Promise<DeleteProjectViewTabResult> {
      let qb = executor
        .deleteFrom("project_view_tabs")
        .where("id", "=", input.id);
      if (input.expectedVersion !== undefined) {
        qb = qb.where("version", "=", input.expectedVersion);
      }
      const deleted = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (deleted) {
        return { ok: true, record: await viewRecord(deleted) };
      }
      const current = await runQuery(
        () =>
          executor
            .selectFrom("project_view_tabs")
            .select(["version"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (current) {
        return {
          ok: false,
          reason: "VERSION_CONFLICT",
          currentVersion: Number(current.version),
        };
      }
      return { ok: false, reason: "NOT_FOUND" };
    },
  };

  const sections: ProjectSectionRepository = {
    async listByProject(projectId, options): Promise<ProjectSectionRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_sections")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("deleted_at", "is", null)
            .orderBy("sort_order", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      const sections = rows.map(toProjectSectionRecord);
      if (options?.includeUnsectioned) return sections;
      const headingId = unsectionedGroupId(projectId);
      return sections.filter(section => section.id !== headingId);
    },

    async findById(id: SectionId): Promise<ProjectSectionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_sections")
            .selectAll()
            .where("id", "=", id)
            .where("deleted_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      // Assignment, fallback and deletion lookups must only resolve ordinary sections.
      if (!row || row.id === unsectionedGroupId(row.project_id as ProjectId)) return null;
      return toProjectSectionRecord(row);
    },

    async countActiveByProject(projectId: ProjectId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_sections")
            .select(sql<number>`count(*)`.as("cnt"))
            .where("id", "!=", unsectionedGroupId(projectId))
            .where("project_id", "=", projectId)
            .where("deleted_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.cnt ?? 0);
    },

    async create(input: CreateProjectSectionInput): Promise<ProjectSectionRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_sections")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              name: input.name,
              sort_order: input.sortOrder,
              created_by: input.createdBy,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toProjectSectionRecord(row);
    },

    async update(
      id: SectionId,
      input: UpdateProjectSectionInput,
    ): Promise<ProjectSectionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("project_sections")
            .set({
              name: input.name,
              updated_at: input.updatedAt,
              version: sql<number>`version + 1`,
            })
            .where("id", "=", id)
            .where("deleted_at", "is", null)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectSectionRecord(row) : null;
    },

    async updateSortOrder(
      id: SectionId,
      sortOrder: string,
      updatedAt: string,
      expectedVersion?: number,
    ): Promise<ProjectSectionRecord | null> {
      let qb = executor
        .updateTable("project_sections")
        .set({
          sort_order: sortOrder,
          updated_at: updatedAt,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", id)
        .where("deleted_at", "is", null);
      if (expectedVersion !== undefined) {
        qb = qb.where("version", "=", expectedVersion);
      }
      const row = await runQuery(
        () => qb.returningAll().executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectSectionRecord(row) : null;
    },

    async bulkUpdateSortOrders(
      entries: ReadonlyArray<{ id: SectionId; sortOrder: string }>,
      updatedAt: string,
    ): Promise<void> {
      for (const entry of entries) {
        await runQuery(
          () =>
            executor
              .updateTable("project_sections")
              .set({ sort_order: entry.sortOrder, updated_at: updatedAt })
              .where("id", "=", entry.id)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async softDelete(
      id: SectionId,
      updatedAt: string,
      expectedVersion?: number,
    ): Promise<boolean> {
      let qb = executor
        .updateTable("project_sections")
        .set({
          deleted_at: updatedAt,
          updated_at: updatedAt,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", id)
        .where("deleted_at", "is", null);
      if (expectedVersion !== undefined) {
        qb = qb.where("version", "=", expectedVersion);
      }
      const result = await runQuery(
        () => qb.executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numUpdatedRows) > 0;
    },
  };

  const userFavorites: UserFavoriteRepository = {
    async setPositions(workspaceId, userId, positions) {
      if (!positions.size) return;
      // Favorites are bounded to 100 per user/workspace. A single UPDATE avoids
      // deleting/recreating rows. Project and task IDs use distinct prefixes.
      const branches = [...positions].map(([id, position]) =>
        sql`WHEN ${id} THEN CAST(${position} AS INTEGER)`,
      );
      await runQuery(
        () => executor.updateTable("user_favorites")
          .set({ position: sql<number>`CASE target_id ${sql.join(branches, sql` `)} ELSE position END` })
          .where("workspace_id", "=", workspaceId)
          .where("user_id", "=", userId)
          .where("target_id", "in", [...positions.keys()])
          .execute(),
        mapError,
        assertActive,
      );
    },

    async listByUserAndWorkspace(
      userId: UserId,
      workspaceId: WorkspaceId,
    ): Promise<UserFavoriteRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("user_favorites")
            .selectAll()
            .where("user_id", "=", userId)
            .where("workspace_id", "=", workspaceId)
            .orderBy("position", "asc")
            .orderBy("created_at", "asc")
            .orderBy("target_id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toUserFavoriteRecord);
    },

    async countByUserAndWorkspace(
      userId: UserId,
      workspaceId: WorkspaceId,
    ): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("user_favorites")
            .select(sql<number>`COUNT(*)`.as("cnt"))
            .where("user_id", "=", userId)
            .where("workspace_id", "=", workspaceId)
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return Number(row.cnt);
    },

    async getMaxPosition(userId: UserId, workspaceId: WorkspaceId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("user_favorites")
            .select(sql<number | null>`MAX(position)`.as("max_pos"))
            .where("user_id", "=", userId)
            .where("workspace_id", "=", workspaceId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row || row.max_pos === null || row.max_pos === undefined) {
        return -1;
      }
      return Number(row.max_pos);
    },

    async find(
      userId: UserId,
      workspaceId: WorkspaceId,
      targetType: UserFavoriteTargetType,
      targetId: ProjectId | TaskPublicId,
    ): Promise<UserFavoriteRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("user_favorites")
            .selectAll()
            .where("user_id", "=", userId)
            .where("workspace_id", "=", workspaceId)
            .where("target_type", "=", targetType)
            .where("target_id", "=", targetId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserFavoriteRecord(row) : null;
    },

    async upsert(input: UserFavoriteRecord): Promise<UserFavoriteRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("user_favorites")
            .values({
              user_id: input.userId,
              workspace_id: input.workspaceId,
              target_type: input.targetType,
              target_id: input.targetId,
              position: input.position,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc
                .columns(["user_id", "workspace_id", "target_type", "target_id"])
                .doUpdateSet({
                  created_at: sql`user_favorites.created_at`,
                }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toUserFavoriteRecord(row);
    },

    async delete(
      userId: UserId,
      workspaceId: WorkspaceId,
      targetType: UserFavoriteTargetType,
      targetId: ProjectId | TaskPublicId,
    ): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("user_favorites")
            .where("user_id", "=", userId)
            .where("workspace_id", "=", workspaceId)
            .where("target_type", "=", targetType)
            .where("target_id", "=", targetId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },
  };

  const userRecentItems: UserRecentItemRepository = {
    async listByUserAndWorkspace(
      userId: UserId,
      workspaceId: WorkspaceId,
      limit: number,
    ): Promise<UserRecentItemRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("user_recent_items")
            .selectAll()
            .where("user_id", "=", userId)
            .where("workspace_id", "=", workspaceId)
            .orderBy("last_opened_at", "desc")
            .orderBy("target_id", "desc")
            .limit(Math.max(1, limit))
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toUserRecentItemRecord);
    },

    async upsert(input: UserRecentItemRecord): Promise<UserRecentItemRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("user_recent_items")
            .values({
              user_id: input.userId,
              workspace_id: input.workspaceId,
              target_type: input.targetType,
              target_id: input.targetId,
              last_opened_at: input.lastOpenedAt,
            })
            .onConflict((oc) =>
              oc
                .columns(["user_id", "workspace_id", "target_type", "target_id"])
                .doUpdateSet({
                  last_opened_at: input.lastOpenedAt,
                }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toUserRecentItemRecord(row);
    },

    async pruneOldest(
      userId: UserId,
      workspaceId: WorkspaceId,
      keepCount: number,
    ): Promise<number> {
      const safeKeep = Math.max(0, keepCount);
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("user_recent_items")
            .select(["target_type", "target_id"])
            .where("user_id", "=", userId)
            .where("workspace_id", "=", workspaceId)
            .orderBy("last_opened_at", "desc")
            .orderBy("target_id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      if (rows.length <= safeKeep) {
        return 0;
      }
      const staleIds = rows.slice(safeKeep).map((stale) => stale.target_id);
      let deleted = 0;
      const CHUNK_SIZE = 200;
      for (let i = 0; i < staleIds.length; i += CHUNK_SIZE) {
        const chunk = staleIds.slice(i, i + CHUNK_SIZE);
        const res = await runQuery(
          () =>
            executor
              .deleteFrom("user_recent_items")
              .where("user_id", "=", userId)
              .where("workspace_id", "=", workspaceId)
              .where("target_id", "in", chunk)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        deleted += Number(res.numDeletedRows);
      }
      return deleted;
    },
  };

  return {
    projects,
    statuses,
    sections,
    projectViewTabs,
    userFavorites,
    userRecentItems,
  };
}
