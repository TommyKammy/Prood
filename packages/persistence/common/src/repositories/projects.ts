import { type KyselyRepoContext, runQuery } from "./shared.js";
import { sql, type Selectable } from "kysely";
import type {
  CreateProjectInput,
  CreateProjectSectionInput,
  CreateProjectStatusInput,
  CreateProjectViewTabInput,
  DeleteProjectViewTabResult,
  ProjectMembershipRecord,
  ProjectRecord,
  ProjectRepository,
  ProjectSectionRecord,
  ProjectSectionRepository,
  ProjectStatusRecord,
  ProjectStatusRepository,
  ProjectViewTabRecord,
  ProjectViewTabRepository,
  UpdateProjectSectionInput,
  UpdateProjectStatusInput,
  UpdateProjectViewTabInput,
  UpdateProjectViewTabResult,
  UpsertProjectMembershipInput,
} from "@prood/application";
import type {
  ProjectViewLayoutDto,
  ProjectViewTabFilterDto,
} from "@prood/contracts";
import {
  isProjectViewKind,
  sanitizeProjectViewLayout,
  TASK_COMPLETION_FILTERS,
  TASK_DUE_BUCKETS,
  TASK_KINDS,
  type MembershipId,
  type ProjectId,
  type ProjectKind,
  type ProjectRole,
  type ProjectViewTabId,
  type ProjectVisibility,
  type SectionId,
  type StatusCategory,
  type StatusId,
  type TaskCompletionFilter,
  type TaskDueBucket,
  type TaskKind,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  ProjectMembershipTable,
  ProjectSectionTable,
  ProjectStatusTable,
  ProjectTable,
  ProjectViewTabTable,
} from "../schema.js";

function toProjectRecord(row: ProjectTable): ProjectRecord {
  return {
    id: row.id as ProjectId,
    workspaceId: row.workspace_id as WorkspaceId,
    kind: row.kind as ProjectKind,
    visibility: row.visibility as ProjectVisibility,
    name: row.name,
    description: row.description,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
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

function toProjectStatusRecord(row: ProjectStatusTable): ProjectStatusRecord {
  return {
    id: row.id as StatusId,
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
  if (Array.isArray(source.dueBucket)) {
    const buckets = source.dueBucket.filter(
      (entry): entry is TaskDueBucket =>
        typeof entry === "string" &&
        (TASK_DUE_BUCKETS as readonly string[]).includes(entry),
    );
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
      const row = await runQuery(
        () =>
          executor
            .selectFrom("projects")
            .selectAll()
            .where("id", "=", id)
            .where("archived_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async findByIdForUpdate(id: ProjectId): Promise<ProjectRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .selectAll()
            .where("id", "=", id)
            .where("archived_at", "is", null);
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

    async lockForTaskWrite(id: ProjectId): Promise<boolean> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("projects")
            .select("id")
            .where("id", "=", id)
            .where("archived_at", "is", null);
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
      const row = await runQuery(
        () =>
          executor
            .updateTable("projects")
            .set({ kind, updated_at: updatedAt })
            .where("id", "=", id)
            .where("archived_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectRecord(row) : null;
    },

    async listByWorkspace(workspaceId: WorkspaceId): Promise<ProjectRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("projects")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("archived_at", "is", null)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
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

  const statuses: ProjectStatusRepository = {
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
      return toProjectStatusRecord(row);
    },

    async findById(id: StatusId): Promise<ProjectStatusRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_statuses")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toProjectStatusRecord(row) : null;
    },

    async listByProject(projectId: ProjectId): Promise<ProjectStatusRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_statuses")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("position", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toProjectStatusRecord);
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
      return row ? toProjectStatusRecord(row) : null;
    },

    async deleteById(id: StatusId): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("project_statuses")
            .where("id", "=", id)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
  };

  const projectViewTabs: ProjectViewTabRepository = {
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
      return rows.map(toProjectViewTabRecord);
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
      return row ? toProjectViewTabRecord(row) : null;
    },

    async create(
      input: CreateProjectViewTabInput,
    ): Promise<ProjectViewTabRecord> {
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
              filter_json: JSON.stringify(input.filters),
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
      return toProjectViewTabRecord(row);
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
        patch.filter_json = JSON.stringify(input.filters);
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
        return { ok: true, record: toProjectViewTabRecord(updated) };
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
        return { ok: true, record: toProjectViewTabRecord(deleted) };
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
    async listByProject(projectId: ProjectId): Promise<ProjectSectionRecord[]> {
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
      return rows.map(toProjectSectionRecord);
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
      return row ? toProjectSectionRecord(row) : null;
    },

    async countActiveByProject(projectId: ProjectId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_sections")
            .select(sql<number>`count(*)`.as("cnt"))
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

  return {
    projects,
    statuses,
    sections,
    projectViewTabs,
  };
}
