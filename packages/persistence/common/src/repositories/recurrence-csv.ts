import type {
  CsvExportJobRecord,
  CsvExportJobRepository,
  TaskRecurrenceRecord,
  TaskRecurrenceRepository,
  TaskRecurrenceRunRecord,
  UpdateTaskRecurrenceResult,
} from "@prood/application";
import type { CsvExportFormat, CsvExportJobStatus } from "@prood/contracts";
import type {
  CsvExportId,
  ProjectId,
  RecurrenceEndMode,
  RecurrenceFrequency,
  TaskPublicId,
  TaskRecurrenceId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { sql } from "kysely";
import type { ProodDatabase } from "../schema.js";
import { type KyselyRepoContext, runQuery } from "./shared.js";

function mapRecurrenceRow(
  row: ProodDatabase["task_recurrences"],
): TaskRecurrenceRecord {
  return {
    id: row.id as TaskRecurrenceId,
    taskId: row.task_id as TaskPublicId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    frequency: row.frequency as RecurrenceFrequency,
    interval: Number(row.interval),
    daysOfWeekJson: row.days_of_week_json,
    dayOfMonth: row.day_of_month === null ? null : Number(row.day_of_month),
    endMode: row.end_mode as RecurrenceEndMode,
    endDate: row.end_date,
    maxOccurrences:
      row.max_occurrences === null ? null : Number(row.max_occurrences),
    occurrencesCreated: Number(row.occurrences_created),
    enabled: Number(row.enabled) === 1,
    lastTriggeredAt: row.last_triggered_at,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function mapRecurrenceRunRow(
  row: ProodDatabase["task_recurrence_runs"],
): TaskRecurrenceRunRecord {
  return {
    id: row.id,
    recurrenceId: row.recurrence_id as TaskRecurrenceId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    slotKey: row.slot_key,
    sourceTaskId: row.source_task_id as TaskPublicId,
    spawnedTaskId: row.spawned_task_id
      ? (row.spawned_task_id as TaskPublicId)
      : null,
    createdAt: row.created_at,
  };
}

function mapCsvExportJobRow(
  row: ProodDatabase["csv_export_jobs"],
): CsvExportJobRecord {
  return {
    id: row.id as CsvExportId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    requestedByUserId: row.requested_by_user_id
      ? (row.requested_by_user_id as UserId)
      : null,
    tokenHash: row.token_hash,
    status: row.status as CsvExportJobStatus,
    format: row.format as CsvExportFormat,
    rowCount: Number(row.row_count),
    byteCount: Number(row.byte_count),
    csvPayload: row.csv_payload,
    expiresAt: row.expires_at,
    generatedAt: row.generated_at,
    downloadedAt: row.downloaded_at,
    createdAt: row.created_at,
  };
}

/**
 * Builds Kysely repositories for task recurrence rules/runs and 3-stage CSV export jobs.
 */
export function createRecurrenceCsvRepositories(ctx: KyselyRepoContext): {
  taskRecurrences: TaskRecurrenceRepository;
  csvExportJobs: CsvExportJobRepository;
} {
  const { executor, mapError, assertActive, driver } = ctx;

  const taskRecurrences: TaskRecurrenceRepository = {
    async findByTaskId(
      taskId: TaskPublicId,
    ): Promise<TaskRecurrenceRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_recurrences")
            .selectAll()
            .where("task_id", "=", taskId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapRecurrenceRow(row) : null;
    },

    async findByTaskIdForUpdate(
      taskId: TaskPublicId,
    ): Promise<TaskRecurrenceRecord | null> {
      const row = await runQuery(
        () => {
          const query = executor
            .selectFrom("task_recurrences")
            .selectAll()
            .where("task_id", "=", taskId);
          return driver === "postgres"
            ? query.forUpdate().executeTakeFirst()
            : query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapRecurrenceRow(row) : null;
    },

    async create(input): Promise<TaskRecurrenceRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_recurrences")
            .values({
              id: input.id,
              task_id: input.taskId,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              frequency: input.frequency,
              interval: input.interval,
              days_of_week_json: input.daysOfWeekJson,
              day_of_month: input.dayOfMonth,
              end_mode: input.endMode,
              end_date: input.endDate,
              max_occurrences: input.maxOccurrences,
              occurrences_created: 0,
              enabled: input.enabled ? 1 : 0,
              last_triggered_at: null,
              version: 1,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapRecurrenceRow(row);
    },

    async updateWithVersion(input): Promise<UpdateTaskRecurrenceResult> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("task_recurrences")
            .set({
              ...(input.projectId !== undefined
                ? { project_id: input.projectId }
                : {}),
              frequency: input.frequency,
              interval: input.interval,
              days_of_week_json: input.daysOfWeekJson,
              day_of_month: input.dayOfMonth,
              end_mode: input.endMode,
              end_date: input.endDate,
              max_occurrences: input.maxOccurrences,
              enabled: input.enabled ? 1 : 0,
              version: input.expectedVersion + 1,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: mapRecurrenceRow(updated) };
      }
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("task_recurrences")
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

    async transferToTask(input): Promise<TaskRecurrenceRecord | null> {
      const updated = await runQuery(
        () =>
          executor
            .updateTable("task_recurrences")
            .set({
              task_id: input.nextTaskId,
              ...(input.projectId !== undefined
                ? { project_id: input.projectId }
                : {}),
              occurrences_created: input.occurrencesCreated,
              last_triggered_at: input.lastTriggeredAt,
              version: input.expectedVersion + 1,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return updated ? mapRecurrenceRow(updated) : null;
    },

    async updateProjectForTaskIds(
      taskIds: readonly TaskPublicId[],
      projectId: ProjectId,
      updatedAt: string,
    ): Promise<void> {
      const uniqueIds = Array.from(new Set(taskIds));
      if (uniqueIds.length === 0) {
        return;
      }
      const CHUNK_SIZE = 200;
      for (let i = 0; i < uniqueIds.length; i += CHUNK_SIZE) {
        const chunk = uniqueIds.slice(i, i + CHUNK_SIZE);
        await runQuery(
          () =>
            executor
              .updateTable("task_recurrences")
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

    async deleteByTaskId(taskId: TaskPublicId): Promise<boolean> {
      const deleted = await runQuery(
        () =>
          executor
            .deleteFrom("task_recurrences")
            .where("task_id", "=", taskId)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Boolean(deleted);
    },

    async findRunBySlot(
      recurrenceId: TaskRecurrenceId,
      slotKey: string,
    ): Promise<TaskRecurrenceRunRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("task_recurrence_runs")
            .selectAll()
            .where("recurrence_id", "=", recurrenceId)
            .where("slot_key", "=", slotKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapRecurrenceRunRow(row) : null;
    },

    async recordRun(input): Promise<TaskRecurrenceRunRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("task_recurrence_runs")
            .values({
              id: input.id,
              recurrence_id: input.recurrenceId,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              slot_key: input.slotKey,
              source_task_id: input.sourceTaskId,
              spawned_task_id: input.spawnedTaskId,
              created_at: input.createdAt,
            })
            .onConflict((oc) =>
              oc.columns(["recurrence_id", "slot_key"]).doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapRecurrenceRunRow(row) : null;
    },

    async purgeHistoricalRunsBefore(
      beforeIso: string,
      limit = 500,
    ): Promise<number> {
      const bounded = Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return 0;
      }
      // Keep dedupe slots for recurrences still attached to source_task_id so
      // uncomplete -> recomplete cannot spawn a duplicate occurrence.
      const res = await runQuery(
        () => sql<{ id: string }>`
          DELETE FROM task_recurrence_runs
          WHERE created_at < ${beforeIso}
            AND NOT EXISTS (
              SELECT 1
              FROM task_recurrences tr
              WHERE tr.id = task_recurrence_runs.recurrence_id
                AND tr.task_id = task_recurrence_runs.source_task_id
            )
            AND id IN (
              SELECT r.id
              FROM task_recurrence_runs r
              WHERE r.created_at < ${beforeIso}
                AND NOT EXISTS (
                  SELECT 1
                  FROM task_recurrences tr
                  WHERE tr.id = r.recurrence_id
                    AND tr.task_id = r.source_task_id
                )
              ORDER BY r.created_at ASC, r.id ASC
              LIMIT ${bounded}
            )
          RETURNING id
        `.execute(executor),
        mapError,
        assertActive,
      );
      return res.rows.length;
    },
  };

  const csvExportJobs: CsvExportJobRepository = {
    async create(input): Promise<CsvExportJobRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("csv_export_jobs")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              requested_by_user_id: input.requestedByUserId,
              token_hash: input.tokenHash,
              status: "pending",
              format: input.format,
              row_count: 0,
              byte_count: 0,
              csv_payload: null,
              expires_at: input.expiresAt,
              generated_at: null,
              downloaded_at: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapCsvExportJobRow(row);
    },

    async findById(id: CsvExportId): Promise<CsvExportJobRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("csv_export_jobs")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapCsvExportJobRow(row) : null;
    },

    async findByIdForUpdate(id: CsvExportId): Promise<CsvExportJobRecord | null> {
      const row = await runQuery(
        () => {
          const query = executor
            .selectFrom("csv_export_jobs")
            .selectAll()
            .where("id", "=", id);
          return driver === "postgres"
            ? query.forUpdate().executeTakeFirst()
            : query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapCsvExportJobRow(row) : null;
    },

    async markReady(input): Promise<CsvExportJobRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("csv_export_jobs")
            .set({
              status: "ready",
              row_count: input.rowCount,
              byte_count: input.byteCount,
              csv_payload: input.csvPayload,
              generated_at: input.generatedAt,
            })
            .where("id", "=", input.id)
            .where("status", "=", "pending")
            .where("expires_at", ">", input.nowIso)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapCsvExportJobRow(row) : null;
    },

    async consumeForDelivery(input): Promise<CsvExportJobRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("csv_export_jobs")
            .set({
              status: "delivered",
              downloaded_at: input.downloadedAt,
              csv_payload: null,
            })
            .where("id", "=", input.id)
            .where("status", "=", "ready")
            .where("downloaded_at", "is", null)
            .where("expires_at", ">", input.nowIso)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapCsvExportJobRow(row) : null;
    },

    async purgeExpiredBefore(
      beforeIso: string,
      limit: number,
      options?: { projectId?: ProjectId },
    ): Promise<number> {
      if (limit <= 0) {
        return 0;
      }
      const candidates = await runQuery(
        () => {
          let query = executor
            .selectFrom("csv_export_jobs")
            .select(["id"])
            .where("expires_at", "<=", beforeIso);
          if (options?.projectId !== undefined) {
            query = query.where("project_id", "=", options.projectId);
          }
          query = query
            .orderBy("expires_at", "asc")
            .orderBy("id", "asc")
            .limit(limit);
          return driver === "postgres"
            ? query.forUpdate().skipLocked().execute()
            : query.execute();
        },
        mapError,
        assertActive,
      );
      if (candidates.length === 0) {
        return 0;
      }
      const ids = candidates.map((row) => row.id);
      const deletedRows = await runQuery(
        () =>
          executor
            .deleteFrom("csv_export_jobs")
            .where("id", "in", ids)
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return deletedRows.length;
    },
  };

  return { taskRecurrences, csvExportJobs };
}
