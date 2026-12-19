import type {
  ProjectTemplateRecord,
  ProjectTemplateRepository,
  ProjectTemplateVersionRecord,
  TaskTemplateRecord,
  TaskTemplateRepository,
  UpdateTemplateRecordResult,
} from "@prood/application";
import type {
  ProjectId,
  ProjectTemplateId,
  ProjectTemplateVersionId,
  ProjectTemplateVisibility,
  ProjectVisibility,
  TaskTemplateId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { Selectable, Updateable } from "kysely";
import type { ProodDatabase } from "../schema.js";
import { type KyselyRepoContext, runQuery } from "./shared.js";

function mapTaskTemplateRow(
  row: ProodDatabase["task_templates"],
): TaskTemplateRecord {
  return {
    id: row.id as TaskTemplateId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id ? (row.project_id as ProjectId) : null,
    name: row.name,
    description: row.description,
    payloadJson: row.payload_json,
    version: Number(row.version),
    createdByUserId: row.created_by_user_id
      ? (row.created_by_user_id as UserId)
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapProjectTemplateRow(
  row: Selectable<ProodDatabase["project_templates"]>,
): ProjectTemplateRecord {
  const version = Number(row.version);
  return {
    id: row.id as ProjectTemplateId,
    workspaceId: row.workspace_id as WorkspaceId,
    name: row.name,
    description: row.description,
    visibility: (row.visibility === "private" ? "private" : "workspace") as ProjectTemplateVisibility,
    payloadJson: row.payload_json,
    version,
    latestVersion: Number(row.latest_version ?? version),
    createdByUserId: row.created_by_user_id
      ? (row.created_by_user_id as UserId)
      : null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapProjectTemplateVersionRow(
  row: ProodDatabase["project_template_versions"],
): ProjectTemplateVersionRecord {
  return {
    id: row.id as ProjectTemplateVersionId,
    templateId: row.template_id as ProjectTemplateId,
    workspaceId: row.workspace_id as WorkspaceId,
    version: Number(row.version),
    name: row.name,
    description: row.description,
    visibility: (row.visibility === "private" ? "private" : "workspace") as ProjectTemplateVisibility,
    payloadJson: row.payload_json,
    changeNote: row.change_note,
    createdByUserId: row.created_by_user_id
      ? (row.created_by_user_id as UserId)
      : null,
    createdAt: row.created_at,
  };
}

/**
 * Builds Kysely repositories for task and project templates.
 */
export function createTemplateRepositories(ctx: KyselyRepoContext): {
  taskTemplates: TaskTemplateRepository;
  projectTemplates: ProjectTemplateRepository;
} {
  const { executor, mapError, assertActive, driver } = ctx;

  const taskTemplates: TaskTemplateRepository = {
    async create(input): Promise<TaskTemplateRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_templates")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              name: input.name,
              description: input.description,
              payload_json: input.payloadJson,
              version: 1,
              created_by_user_id: input.createdByUserId,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapTaskTemplateRow(row);
    },

    async findById(id: TaskTemplateId): Promise<TaskTemplateRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_templates")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapTaskTemplateRow(row) : null;
    },

    async findByIdForUpdate(
      id: TaskTemplateId,
    ): Promise<TaskTemplateRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("task_templates")
            .selectAll()
            .where("id", "=", id);
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapTaskTemplateRow(row) : null;
    },

    async listWorkspaceScoped(
      workspaceId: WorkspaceId,
    ): Promise<TaskTemplateRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_templates")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("project_id", "is", null)
            .orderBy("updated_at", "desc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapTaskTemplateRow);
    },

    async listForProjectContext(
      workspaceId: WorkspaceId,
      projectId: ProjectId,
    ): Promise<TaskTemplateRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("task_templates")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where((eb) =>
              eb.or([
                eb("project_id", "is", null),
                eb("project_id", "=", projectId),
              ]),
            )
            .orderBy("updated_at", "desc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapTaskTemplateRow);
    },

    async countByScope(
      workspaceId: WorkspaceId,
      projectId: ProjectId | null,
    ): Promise<number> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("task_templates")
            .select((eb) => eb.fn.count<string>("id").as("cnt"))
            .where("workspace_id", "=", workspaceId);
          query =
            projectId === null
              ? query.where("project_id", "is", null)
              : query.where("project_id", "=", projectId);
          return query.executeTakeFirstOrThrow();
        },
        mapError,
        assertActive,
      );
      return Number(row.cnt);
    },

    async updateWithVersion(
      input,
    ): Promise<UpdateTemplateRecordResult<TaskTemplateRecord>> {
      const patch: Partial<ProodDatabase["task_templates"]> = {
        version: input.expectedVersion + 1,
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.description !== undefined) patch.description = input.description;
      if (input.payloadJson !== undefined) patch.payload_json = input.payloadJson;

      const updated = await runQuery(
        () =>
          executor
            .updateTable("task_templates")
            .set(patch)
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: mapTaskTemplateRow(updated) };
      }
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("task_templates")
            .select(["version"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!existing) {
        return { ok: false, reason: "NOT_FOUND" };
      }
      return {
        ok: false,
        reason: "VERSION_CONFLICT",
        currentVersion: Number(existing.version),
      };
    },

    async deleteById(id: TaskTemplateId): Promise<boolean> {
      const deleted = await runQuery(
        () =>
          executor
            .deleteFrom("task_templates")
            .where("id", "=", id)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Boolean(deleted);
    },
  };

  const projectTemplates: ProjectTemplateRepository = {
    async create(input): Promise<ProjectTemplateRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_templates")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              name: input.name,
              description: input.description,
              visibility: input.visibility ?? "workspace",
              payload_json: input.payloadJson,
              version: 1,
              latest_version: 1,
              created_by_user_id: input.createdByUserId,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapProjectTemplateRow(row);
    },

    async findById(
      id: ProjectTemplateId,
    ): Promise<ProjectTemplateRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_templates")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapProjectTemplateRow(row) : null;
    },

    async findByIdForUpdate(
      id: ProjectTemplateId,
    ): Promise<ProjectTemplateRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("project_templates")
            .selectAll()
            .where("id", "=", id);
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapProjectTemplateRow(row) : null;
    },

    async listByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<ProjectTemplateRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_templates")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .orderBy("updated_at", "desc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapProjectTemplateRow);
    },

    async countByWorkspace(workspaceId: WorkspaceId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_templates")
            .select((eb) => eb.fn.count<string>("id").as("cnt"))
            .where("workspace_id", "=", workspaceId)
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return Number(row.cnt);
    },

    async updateWithVersion(
      input,
    ): Promise<UpdateTemplateRecordResult<ProjectTemplateRecord>> {
      const patch: Updateable<ProodDatabase["project_templates"]> = {
        version: input.expectedVersion + 1,
        latest_version: input.expectedVersion + 1,
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.description !== undefined) patch.description = input.description;
      if (input.visibility !== undefined) patch.visibility = input.visibility;
      if (input.payloadJson !== undefined) patch.payload_json = input.payloadJson;

      const updated = await runQuery(
        () =>
          executor
            .updateTable("project_templates")
            .set(patch)
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: mapProjectTemplateRow(updated) };
      }
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("project_templates")
            .select(["version"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!existing) {
        return { ok: false, reason: "NOT_FOUND" };
      }
      return {
        ok: false,
        reason: "VERSION_CONFLICT",
        currentVersion: Number(existing.version),
      };
    },

    async deleteById(id: ProjectTemplateId): Promise<boolean> {
      const deleted = await runQuery(
        () =>
          executor
            .deleteFrom("project_templates")
            .where("id", "=", id)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Boolean(deleted);
    },

    async createVersion(input): Promise<ProjectTemplateVersionRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("project_template_versions")
            .values({
              id: input.id,
              template_id: input.templateId,
              workspace_id: input.workspaceId,
              version: input.version,
              name: input.name,
              description: input.description,
              visibility: input.visibility,
              payload_json: input.payloadJson,
              change_note: input.changeNote,
              created_by_user_id: input.createdByUserId,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapProjectTemplateVersionRow(row);
    },

    async listVersions(
      templateId: ProjectTemplateId,
    ): Promise<ProjectTemplateVersionRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("project_template_versions")
            .selectAll()
            .where("template_id", "=", templateId)
            .orderBy("version", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapProjectTemplateVersionRow);
    },

    async findVersion(
      templateId: ProjectTemplateId,
      version: number,
    ): Promise<ProjectTemplateVersionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("project_template_versions")
            .selectAll()
            .where("template_id", "=", templateId)
            .where("version", "=", version)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapProjectTemplateVersionRow(row) : null;
    },

    async listDerivedProjects(
      workspaceId: WorkspaceId,
      templateId: ProjectTemplateId,
    ): Promise<Array<{ projectId: ProjectId; visibility: ProjectVisibility }>> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("projects")
            .select(["id", "visibility"])
            .where("workspace_id", "=", workspaceId)
            .where("source_template_id", "=", templateId)
            .where("deleted_at", "is", null)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => ({
        projectId: r.id as ProjectId,
        visibility: r.visibility as ProjectVisibility,
      }));
    },
  };

  return {
    taskTemplates,
    projectTemplates,
  };
}
