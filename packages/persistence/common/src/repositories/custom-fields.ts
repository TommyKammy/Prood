import { isStatusValue, statusFieldsEnabled } from "./status-values.js";
import type {
  CustomFieldDefinitionRecord,
  CustomFieldRepository,
  TaskCustomFieldValueRecord,
  UpdateCustomFieldDefinitionInput,
  UpdateCustomFieldDefinitionResult,
  UpdateWorkspaceCustomFieldInput,
  UpdateWorkspaceCustomFieldResult,
  UpsertTaskCustomFieldValueInput,
  WorkspaceCustomFieldRecord,
} from "@prood/application";
import type {
  CustomFieldId,
  CustomFieldOptionDefinition,
  CustomFieldOptionId,
  CustomFieldType,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceCustomFieldId,
  WorkspaceId,
} from "@prood/domain";
import { sql } from "kysely";
import { isPersistenceError } from "../errors.js";
import type { ProodDatabase } from "../schema.js";
import {
  hasCustomFieldTables,
  IN_CLAUSE_BATCH_SIZE,
  type KyselyRepoContext,
  runQuery,
} from "./shared.js";

function parseOptionsJson(raw: string): CustomFieldOptionDefinition[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CustomFieldOptionDefinition[]) : [];
  } catch {
    return [];
  }
}

function parseMultiOptionIdsJson(
  raw: string | null,
): CustomFieldOptionId[] | null {
  if (raw === null) {
    return null;
  }
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? (parsed as CustomFieldOptionId[]) : [];
  } catch {
    return [];
  }
}

function mapWorkspaceLibraryRow(
  row: ProodDatabase["workspace_custom_fields"],
): WorkspaceCustomFieldRecord {
  return {
    id: row.id as WorkspaceCustomFieldId,
    workspaceId: row.workspace_id as WorkspaceId,
    name: row.name,
    description: row.description,
    fieldType: row.field_type as CustomFieldType,
    unit: row.unit ?? null,
    required: Number(row.required) === 1,
    options: parseOptionsJson(row.options_json),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function mapDefinitionRow(
  row: import("kysely").Selectable<ProodDatabase["custom_field_definitions"]>,
): CustomFieldDefinitionRecord {
  return {
    id: row.id as CustomFieldId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    libraryFieldId: row.library_field_id
      ? (row.library_field_id as WorkspaceCustomFieldId)
      : null,
    name: row.name,
    description: row.description,
    fieldType: row.field_type as CustomFieldType,
    unit: row.unit ?? null,
    required: Number(row.required) === 1,
    options: parseOptionsJson(row.options_json),
    position: Number(row.position),
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    deletedAt: row.deleted_at,
  };
}

function mapValueRow(
  row: ProodDatabase["task_custom_field_values"],
): TaskCustomFieldValueRecord {
  return {
    taskId: row.task_id as TaskPublicId,
    fieldId: row.field_id as CustomFieldId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    textValue: row.text_value,
    numberValue: row.number_value === null ? null : Number(row.number_value),
    dateValue: row.date_value,
    userValue: row.user_value ? (row.user_value as UserId) : null,
    boolValue: row.bool_value === null ? null : Number(row.bool_value) === 1,
    optionId: row.option_id ? (row.option_id as CustomFieldOptionId) : null,
    multiOptionIds: parseMultiOptionIdsJson(row.multi_option_ids_json),
    updatedAt: row.updated_at,
  };
}

/**
 * Builds the Kysely repository for project custom field definitions and typed task values.
 */
export function createCustomFieldRepositories(ctx: KyselyRepoContext): {
  customFields: CustomFieldRepository;
} {
  const { executor, mapError, assertActive, driver } = ctx;

  const customFields: CustomFieldRepository = {
    async listDefinitionsByProject(
      projectId: ProjectId,
      options?: {
        readonly includeDeleted?: boolean;
        readonly includeStatus?: boolean;
        readonly lockMode?: "none" | "forShare" | "forUpdate";
      },
    ): Promise<CustomFieldDefinitionRecord[]> {
      if (!(await hasCustomFieldTables(ctx))) {
        return [];
      }
      const usePgLock =
        driver === "postgres" &&
        (options?.lockMode === "forShare" || options?.lockMode === "forUpdate");
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("custom_field_definitions")
            .$if(!options?.includeStatus && statusFieldsEnabled(ctx), q => q.where("status_role", "=", 0))
            .selectAll()
            .where("project_id", "=", projectId);
          if (!options?.includeDeleted) {
            query = query.where("deleted_at", "is", null);
          }
          if (usePgLock) {
            const lockedQuery = query.orderBy("id", "asc");
            return options?.lockMode === "forUpdate"
              ? lockedQuery.forUpdate().execute()
              : lockedQuery.forShare().execute();
          }
          return query
            .orderBy("position", "asc")
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute();
        },
        mapError,
        assertActive,
      );
      const mapped = rows.map(mapDefinitionRow);
      if (usePgLock) {
        mapped.sort(
          (a, b) =>
            a.position - b.position ||
            a.createdAt.localeCompare(b.createdAt) ||
            a.id.localeCompare(b.id),
        );
      }
      return mapped;
    },

    async listDefinitionsByProjectIds(
      projectIds: readonly ProjectId[],
      options?: { readonly includeDeleted?: boolean; readonly includeStatus?: boolean },
    ): Promise<CustomFieldDefinitionRecord[]> {
      const uniqueProjectIds = Array.from(new Set(projectIds));
      if (uniqueProjectIds.length === 0 || !(await hasCustomFieldTables(ctx))) {
        return [];
      }
      const mapped: CustomFieldDefinitionRecord[] = [];
      for (let i = 0; i < uniqueProjectIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueProjectIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () => {
            let query = executor
              .selectFrom("custom_field_definitions")
              .$if(!options?.includeStatus && statusFieldsEnabled(ctx), q => q.where("status_role", "=", 0))
              .selectAll()
              .where("project_id", "in", chunk);
            if (!options?.includeDeleted) {
              query = query.where("deleted_at", "is", null);
            }
            return query
              .orderBy("project_id", "asc")
              .orderBy("position", "asc")
              .orderBy("created_at", "asc")
              .orderBy("id", "asc")
              .execute();
          },
          mapError,
          assertActive,
        );
        for (const row of rows) {
          mapped.push(mapDefinitionRow(row));
        }
      }
      return mapped;
    },

    async findDefinitionById(
      fieldId: CustomFieldId,
      options?: { readonly forUpdate?: boolean; readonly includeDeleted?: boolean; readonly includeStatus?: boolean },
    ): Promise<CustomFieldDefinitionRecord | null> {
      if (!(await hasCustomFieldTables(ctx))) {
        return null;
      }
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("custom_field_definitions")
            .$if(!options?.includeStatus && statusFieldsEnabled(ctx), q => q.where("status_role", "=", 0))
            .selectAll()
            .where("id", "=", fieldId);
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
      return row ? mapDefinitionRow(row) : null;
    },

    async countActiveDefinitionsByProject(projectId: ProjectId): Promise<number> {
      if (!(await hasCustomFieldTables(ctx))) {
        return 0;
      }
      const row = await runQuery(
        () =>
          executor
            .selectFrom("custom_field_definitions")
            .select(sql<number>`count(*)`.as("cnt"))
            .where("project_id", "=", projectId)
            .where("deleted_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.cnt ?? 0);
    },

    async maxPositionByProject(projectId: ProjectId): Promise<number> {
      if (!(await hasCustomFieldTables(ctx))) {
        return -1;
      }
      const row = await runQuery(
        () =>
          executor
            .selectFrom("custom_field_definitions")
            .select(sql<number | null>`max(position)`.as("max_pos"))
            .where("project_id", "=", projectId)
            .where("deleted_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row?.max_pos === null || row?.max_pos === undefined
        ? -1
        : Number(row.max_pos);
    },

    async createDefinition(
      input: Omit<CustomFieldDefinitionRecord, "deletedAt">,
    ): Promise<CustomFieldDefinitionRecord | "duplicate_name"> {
      try {
        const row = await runQuery(
          () =>
            executor
              .insertInto("custom_field_definitions")
              .values({
                id: input.id,
                workspace_id: input.workspaceId,
                project_id: input.projectId,
                library_field_id: input.libraryFieldId ?? null,
                name: input.name,
                description: input.description,
                field_type: input.fieldType,
                unit: input.unit ?? null,
                required: input.required ? 1 : 0,
                options_json: JSON.stringify(input.options),
                position: input.position,
                version: input.version,
                deleted_at: null,
                created_at: input.createdAt,
                updated_at: input.updatedAt,
              })
              .returningAll()
              .executeTakeFirstOrThrow(),
          mapError,
          assertActive,
        );
        return mapDefinitionRow(row);
      } catch (error) {
        if (isPersistenceError(error) && error.code === "UNIQUE_VIOLATION") {
          return "duplicate_name";
        }
        throw error;
      }
    },

    async updateDefinition(
      fieldId: CustomFieldId,
      input: UpdateCustomFieldDefinitionInput,
    ): Promise<UpdateCustomFieldDefinitionResult> {
      try {
        const updated = await runQuery(
          () =>
            executor
              .updateTable("custom_field_definitions")
              .set({
                ...(input.name !== undefined ? { name: input.name } : {}),
                ...(input.description !== undefined
                  ? { description: input.description }
                  : {}),
                ...(input.unit !== undefined ? { unit: input.unit } : {}),
                ...(input.required !== undefined
                  ? { required: input.required ? 1 : 0 }
                  : {}),
                ...(input.options !== undefined
                  ? { options_json: JSON.stringify(input.options) }
                  : {}),
                version: input.expectedVersion + 1,
                updated_at: input.updatedAt,
              })
              .where("id", "=", fieldId)
              .where("version", "=", input.expectedVersion)
              .where("deleted_at", "is", null)
              .returningAll()
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (updated) {
          return { kind: "updated", definition: mapDefinitionRow(updated) };
        }
        const existing = await this.findDefinitionById(fieldId);
        return existing ? { kind: "version_conflict" } : { kind: "not_found" };
      } catch (error) {
        if (isPersistenceError(error) && error.code === "UNIQUE_VIOLATION") {
          return { kind: "duplicate_name" };
        }
        throw error;
      }
    },

    async softDeleteDefinition(
      fieldId: CustomFieldId,
      expectedVersion: number,
      deletedAt: string,
    ): Promise<UpdateCustomFieldDefinitionResult> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("custom_field_definitions")
            .set({
              deleted_at: deletedAt,
              version: expectedVersion + 1,
              updated_at: deletedAt,
            })
            .where("id", "=", fieldId)
            .where("version", "=", expectedVersion)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { kind: "updated", definition: mapDefinitionRow(updated) };
      }
      const existing = await this.findDefinitionById(fieldId);
      return existing ? { kind: "version_conflict" } : { kind: "not_found" };
    },

    async restoreDefinition(
      fieldId: CustomFieldId,
      expectedVersion: number,
      position: number,
      updatedAt: string,
      librarySync?:
        | {
            readonly name: string;
            readonly description: string;
            readonly unit: string | null;
            readonly options: readonly CustomFieldOptionDefinition[];
          }
        | { readonly unlink: true },
    ): Promise<UpdateCustomFieldDefinitionResult> {
      try {
        const updated = await runQuery(
          () =>
            executor
              .updateTable("custom_field_definitions")
              .set({
                deleted_at: null,
                position,
                version: expectedVersion + 1,
                updated_at: updatedAt,
                ...(librarySync
                  ? "unlink" in librarySync
                    ? { library_field_id: null }
                    : {
                        name: librarySync.name,
                        description: librarySync.description,
                        unit: librarySync.unit,
                        options_json: JSON.stringify(librarySync.options),
                      }
                  : {}),
              })
              .where("id", "=", fieldId)
              .where("version", "=", expectedVersion)
              .where("deleted_at", "is not", null)
              .returningAll()
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (updated) {
          return { kind: "updated", definition: mapDefinitionRow(updated) };
        }
        const existing = await this.findDefinitionById(fieldId, {
          includeDeleted: true,
        });
        if (!existing) {
          return { kind: "not_found" };
        }
        return { kind: "version_conflict" };
      } catch (error) {
        if (isPersistenceError(error) && error.code === "UNIQUE_VIOLATION") {
          return { kind: "duplicate_name" };
        }
        throw error;
      }
    },

    async reorderDefinitions(
      projectId: ProjectId,
      orderedIds: readonly CustomFieldId[],
      updatedAt: string,
    ): Promise<CustomFieldDefinitionRecord[]> {
      const updates = orderedIds
        .map((fieldId, position) =>
          fieldId ? { fieldId, position } : null,
        )
        .filter(
          (entry): entry is { fieldId: CustomFieldId; position: number } =>
            entry !== null,
        )
        .sort((a, b) => a.fieldId.localeCompare(b.fieldId));
      for (const { fieldId, position } of updates) {
        await runQuery(
          () =>
            executor
              .updateTable("custom_field_definitions")
              .set({
                position,
                version: sql<number>`version + 1`,
                updated_at: updatedAt,
              })
              .where("id", "=", fieldId)
              .where("project_id", "=", projectId)
              .where("deleted_at", "is", null)
              .execute(),
          mapError,
          assertActive,
        );
      }
      return this.listDefinitionsByProject(projectId);
    },

    async wasCreatedBy(fieldId, userId, since) {
      // The creation event commits with the definition. Fail closed if it
      // has already been pruned, or this is a migrated definition.
      const event = await runQuery(
        () => executor.selectFrom("outbox_events").select("id")
          .where("event_type", "=", "project.custom_field.created")
          .where("target_type", "=", "project")
          .where("target_id", "=", fieldId)
          .where("actor_user_id", "=", userId)
          .where("outcome", "=", "succeeded")
          .where("occurred_at", ">=", since)
          .executeTakeFirst(),
        mapError, assertActive,
      );
      return !!event;
    },

    async listFieldUsage(projectId, fieldId) {
      const rows = await runQuery(
        () => executor.selectFrom("task_custom_field_values as v")
          .innerJoin("tasks as t", "t.id", "v.task_id")
          .select(["t.id", "t.version", "v.updated_by"])
          .where("v.project_id", "=", projectId)
          .where("v.field_id", "=", fieldId)
          .where("t.deleted_at", "is", null)
          .execute(),
        mapError, assertActive,
      );
      return rows.map(row => ({ id: row.id as TaskPublicId, version: row.version, updatedBy: row.updated_by as UserId | null }));
    },

    async listValuesByTaskIds(
      taskIds: readonly TaskPublicId[],
      includeStatus = false,
    ): Promise<TaskCustomFieldValueRecord[]> {
      const uniqueIds = Array.from(new Set(taskIds));
      if (uniqueIds.length === 0 || !(await hasCustomFieldTables(ctx))) {
        return [];
      }
      const results: TaskCustomFieldValueRecord[] = [];
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("task_custom_field_values")
              .selectAll()
              .$if(!includeStatus && statusFieldsEnabled(ctx), q => q.where(eb => eb.not(isStatusValue)))
            .where("task_id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          results.push(mapValueRow(row));
        }
      }
      return results;
    },

    async upsertTaskFieldValue(
      input: UpsertTaskCustomFieldValueInput,
    ): Promise<TaskCustomFieldValueRecord> {
      const multiJson =
        input.multiOptionIds === null
          ? null
          : JSON.stringify(Array.from(new Set(input.multiOptionIds)));
      const boolVal =
        input.boolValue === null ? null : input.boolValue ? 1 : 0;

      const row = await runQuery(
        () =>
          executor
            .insertInto("task_custom_field_values")
            .values({
              task_id: input.taskId,
              field_id: input.fieldId,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              text_value: input.textValue,
              number_value: input.numberValue,
              date_value: input.dateValue,
              user_value: input.userValue,
              bool_value: boolVal,
              option_id: input.optionId,
              multi_option_ids_json: multiJson,
              updated_at: input.updatedAt,
              updated_by: input.updatedBy,
            })
            .onConflict((oc) =>
              oc.columns(["task_id", "field_id"]).doUpdateSet({
                workspace_id: input.workspaceId,
                project_id: input.projectId,
                text_value: input.textValue,
                number_value: input.numberValue,
                date_value: input.dateValue,
                user_value: input.userValue,
                bool_value: boolVal,
                option_id: input.optionId,
                multi_option_ids_json: multiJson,
                updated_at: input.updatedAt,
                updated_by: input.updatedBy,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );

      await runQuery(
        () =>
          executor
            .deleteFrom("task_custom_field_multi_options")
            .where("task_id", "=", input.taskId)
            .where("field_id", "=", input.fieldId)
            .execute(),
        mapError,
        assertActive,
      );

      if (input.multiOptionIds && input.multiOptionIds.length > 0) {
        const uniqueOpts = Array.from(new Set(input.multiOptionIds));
        await runQuery(
          () =>
            executor
              .insertInto("task_custom_field_multi_options")
              .values(
                uniqueOpts.map((optionId) => ({
                  task_id: input.taskId,
                  field_id: input.fieldId,
                  option_id: optionId,
                })),
              )
              .execute(),
          mapError,
          assertActive,
        );
      }

      return mapValueRow(row);
    },

    async deleteTaskFieldValue(
      taskId: TaskPublicId,
      fieldId: CustomFieldId,
    ): Promise<void> {
      await runQuery(
        () =>
          executor
            .deleteFrom("task_custom_field_multi_options")
            .where("task_id", "=", taskId)
            .where("field_id", "=", fieldId)
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .deleteFrom("task_custom_field_values")
            .where("task_id", "=", taskId)
            .where("field_id", "=", fieldId)
            .execute(),
        mapError,
        assertActive,
      );
    },

    async deleteAllValuesForTask(taskId: TaskPublicId): Promise<void> {
      if (!(await hasCustomFieldTables(ctx))) {
        return;
      }
      await runQuery(
        () =>
          executor
            .deleteFrom("task_custom_field_multi_options")
            .where("task_id", "=", taskId)
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .deleteFrom("task_custom_field_values")
            .$if(statusFieldsEnabled(ctx), q => q.where(eb => eb.not(isStatusValue)))
            .where("task_id", "=", taskId)
            .execute(),
        mapError,
        assertActive,
      );
    },

    async deleteOptionValuesForRemovedOptions(
      fieldId: CustomFieldId,
      removedOptionIds: readonly CustomFieldOptionId[],
      updatedAt: string,
    ): Promise<void> {
      const uniqueRemoved = Array.from(new Set(removedOptionIds));
      if (uniqueRemoved.length === 0) {
        return;
      }
      const removedSet = new Set<string>(uniqueRemoved);

      const affectedTaskIdSet = new Set<TaskPublicId>();
      for (let i = 0; i < uniqueRemoved.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueRemoved.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .deleteFrom("task_custom_field_values")
              .where("field_id", "=", fieldId)
              .where("option_id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        const deletedMulti = await runQuery(
          () =>
            executor
              .deleteFrom("task_custom_field_multi_options")
              .where("field_id", "=", fieldId)
              .where("option_id", "in", chunk)
              .returning("task_id")
              .execute(),
          mapError,
          assertActive,
        );
        for (const r of deletedMulti) {
          affectedTaskIdSet.add(r.task_id as TaskPublicId);
        }
      }

      const affectedTaskIds = Array.from(affectedTaskIdSet);
      if (affectedTaskIds.length === 0) {
        return;
      }

      const toDeleteTaskIds: TaskPublicId[] = [];
      for (let i = 0; i < affectedTaskIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = affectedTaskIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const multiRows = await runQuery(
          () =>
            executor
              .selectFrom("task_custom_field_values")
              .select(["task_id", "multi_option_ids_json"])
              .where("field_id", "=", fieldId)
              .where("task_id", "in", chunk)
              .where("multi_option_ids_json", "is not", null)
              .execute(),
          mapError,
          assertActive,
        );

        for (const row of multiRows) {
          const existing = parseMultiOptionIdsJson(row.multi_option_ids_json) ?? [];
          const remaining = existing.filter((id) => !removedSet.has(id));
          if (remaining.length === existing.length) {
            continue;
          }
          if (remaining.length === 0) {
            toDeleteTaskIds.push(row.task_id as TaskPublicId);
          } else {
            await runQuery(
              () =>
                executor
                  .updateTable("task_custom_field_values")
                  .set({
                    multi_option_ids_json: JSON.stringify(remaining),
                    updated_at: updatedAt,
                  })
                  .where("task_id", "=", row.task_id)
                  .where("field_id", "=", fieldId)
                  .execute(),
              mapError,
              assertActive,
            );
          }
        }
      }

      for (let i = 0; i < toDeleteTaskIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = toDeleteTaskIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        await runQuery(
          () =>
            executor
              .deleteFrom("task_custom_field_values")
              .where("field_id", "=", fieldId)
              .where("task_id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
      }
    },

    async listWorkspaceLibrary(
      workspaceId: WorkspaceId,
      options?: { readonly includeDeleted?: boolean },
    ): Promise<WorkspaceCustomFieldRecord[]> {
      if (!(await hasCustomFieldTables(ctx))) return [];
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("workspace_custom_fields")
            .selectAll()
            .where("workspace_id", "=", workspaceId);
          if (!options?.includeDeleted) {
            query = query.where("deleted_at", "is", null);
          }
          return query
            .orderBy("name", "asc")
            .orderBy("id", "asc")
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(mapWorkspaceLibraryRow);
    },

    async findWorkspaceLibraryById(
      libraryFieldId: WorkspaceCustomFieldId,
      options?: { readonly includeDeleted?: boolean; readonly forUpdate?: boolean },
    ): Promise<WorkspaceCustomFieldRecord | null> {
      if (!(await hasCustomFieldTables(ctx))) return null;
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("workspace_custom_fields")
            .selectAll()
            .where("id", "=", libraryFieldId);
          if (!options?.includeDeleted) {
            query = query.where("deleted_at", "is", null);
          }
          if (options?.forUpdate && driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapWorkspaceLibraryRow(row) : null;
    },

    async createWorkspaceLibrary(
      input: Omit<WorkspaceCustomFieldRecord, "deletedAt">,
    ): Promise<WorkspaceCustomFieldRecord | "duplicate_name"> {
      try {
        const row = await runQuery(
          () =>
            executor
              .insertInto("workspace_custom_fields")
              .values({
                id: input.id,
                workspace_id: input.workspaceId,
                name: input.name,
                description: input.description,
                field_type: input.fieldType,
                unit: input.unit,
                required: input.required ? 1 : 0,
                options_json: JSON.stringify(input.options),
                version: input.version,
                deleted_at: null,
                created_at: input.createdAt,
                updated_at: input.updatedAt,
              })
              .returningAll()
              .executeTakeFirstOrThrow(),
          mapError,
          assertActive,
        );
        return mapWorkspaceLibraryRow(row);
      } catch (error) {
        if (isPersistenceError(error) && error.code === "UNIQUE_VIOLATION") {
          return "duplicate_name";
        }
        throw error;
      }
    },

    async updateWorkspaceLibrary(
      libraryFieldId: WorkspaceCustomFieldId,
      input: UpdateWorkspaceCustomFieldInput,
    ): Promise<UpdateWorkspaceCustomFieldResult> {
      try {
        const updated = await runQuery(
          () =>
            executor
              .updateTable("workspace_custom_fields")
              .set({
                ...(input.name !== undefined ? { name: input.name } : {}),
                ...(input.description !== undefined
                  ? { description: input.description }
                  : {}),
                ...(input.unit !== undefined ? { unit: input.unit } : {}),
                ...(input.required !== undefined
                  ? { required: input.required ? 1 : 0 }
                  : {}),
                ...(input.options !== undefined
                  ? { options_json: JSON.stringify(input.options) }
                  : {}),
                version: input.expectedVersion + 1,
                updated_at: input.updatedAt,
              })
              .where("id", "=", libraryFieldId)
              .where("version", "=", input.expectedVersion)
              .where("deleted_at", "is", null)
              .returningAll()
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        if (updated) {
          return { kind: "updated", field: mapWorkspaceLibraryRow(updated) };
        }
        const existing = await this.findWorkspaceLibraryById(libraryFieldId);
        return existing ? { kind: "version_conflict" } : { kind: "not_found" };
      } catch (error) {
        if (isPersistenceError(error) && error.code === "UNIQUE_VIOLATION") {
          return { kind: "duplicate_name" };
        }
        throw error;
      }
    },

    async softDeleteWorkspaceLibrary(
      libraryFieldId: WorkspaceCustomFieldId,
      expectedVersion: number,
      deletedAt: string,
    ): Promise<UpdateWorkspaceCustomFieldResult> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("workspace_custom_fields")
            .set({
              deleted_at: deletedAt,
              version: expectedVersion + 1,
              updated_at: deletedAt,
            })
            .where("id", "=", libraryFieldId)
            .where("version", "=", expectedVersion)
            .where("deleted_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { kind: "updated", field: mapWorkspaceLibraryRow(updated) };
      }
      const existing = await this.findWorkspaceLibraryById(libraryFieldId);
      return existing ? { kind: "version_conflict" } : { kind: "not_found" };
    },

    async listProjectLinksByLibraryFieldId(
      libraryFieldId: WorkspaceCustomFieldId,
      options?: { readonly forUpdate?: boolean },
    ): Promise<CustomFieldDefinitionRecord[]> {
      if (!(await hasCustomFieldTables(ctx))) return [];
      const rows = await runQuery(
        () => {
          const query = executor
            .selectFrom("custom_field_definitions")
            .selectAll()
            .where("library_field_id", "=", libraryFieldId)
            .where("deleted_at", "is", null)
            .orderBy("project_id", "asc")
            .orderBy("id", "asc");
          return driver === "postgres" && options?.forUpdate
            ? query.forUpdate().execute()
            : query.execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(mapDefinitionRow);
    },

    async unlinkProjectDefinitionsByLibraryFieldId(
      libraryFieldId: WorkspaceCustomFieldId,
      updatedAt: string,
    ): Promise<number> {
      const res = await runQuery(
        () =>
          executor
            .updateTable("custom_field_definitions")
            .set({
              library_field_id: null,
              version: sql<number>`version + 1`,
              updated_at: updatedAt,
            })
            .where("library_field_id", "=", libraryFieldId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(res.numUpdatedRows ?? 0);
    },

    async syncProjectDefinitionsFromLibrary(
      libraryFieldId: WorkspaceCustomFieldId,
      patch: {
        readonly name: string;
        readonly description: string;
        readonly unit: string | null;
        readonly options: readonly CustomFieldOptionDefinition[];
      },
      updatedAt: string,
    ): Promise<number | "duplicate_name"> {
      try {
        const res = await runQuery(
          () =>
            executor
              .updateTable("custom_field_definitions")
              .set({
                name: patch.name,
                description: patch.description,
                unit: patch.unit,
                options_json: JSON.stringify(patch.options),
                version: sql<number>`version + 1`,
                updated_at: updatedAt,
              })
              .where("library_field_id", "=", libraryFieldId)
              .where("deleted_at", "is", null)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        return Number(res.numUpdatedRows ?? 0);
      } catch (error) {
        if (isPersistenceError(error) && error.code === "UNIQUE_VIOLATION") {
          return "duplicate_name";
        }
        throw error;
      }
    },

    async countValuesByFieldId(fieldId: CustomFieldId): Promise<number> {
      if (!(await hasCustomFieldTables(ctx))) return 0;
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_custom_field_values")
            .select(sql<number>`count(*)`.as("cnt"))
            .where("field_id", "=", fieldId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.cnt ?? 0);
    },
  };

  return { customFields };
}
