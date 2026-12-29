import {
  CONTRACT_VERSION,
  type CsvExportJobDto,
  type DownloadCsvExportRequest,
  type GenerateCsvExportRequest,
  type GenerateCsvExportResponse,
  type ImportTasksCsvResponse,
  type StartCsvExportRequest,
  type StartCsvExportResponse,
  type TaskDto,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  decodeCsvBytes,
  CSV_IMPORT_MAX_BYTES,
  isBuiltInCsvHeader,
  isValidEntityId,
  parseTasksCsv,
  serializeTasksCsv,
  type AuditActorContext,
  type CsvExportExtraColumn,
  type CsvExportId,
  type CsvExportTaskRow,
  type CsvImportRowError,
  type CustomFieldValue,
  type WorkspaceId,
} from "@prood/domain";
import type { CsvExportJobRecord } from "../persistence.js";
import { resolveActorProjectRole } from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  RebalanceRequiredRetryError,
  RollbackWorkResultError,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";
import type { CreateTaskInTxFn } from "./tasks-use-cases.js";

const CSV_EXPORT_TTL_MS = 5 * 60 * 1000;
const CSV_EXPORT_MAX_ROWS = 5000;

export interface DownloadedCsvPayload {
  filename: string;
  csvPayload: string;
  byteCount: number;
  rowCount: number;
  exportJob: CsvExportJobDto;
}

function generateExportToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

async function hashExportToken(token: string): Promise<string> {
  const encoded = new TextEncoder().encode(token);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", encoded);
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function timingSafeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i += 1) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

function toSafeCsvFilename(projectName: string): string {
  const cleaned = projectName
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return `${cleaned || "project"}-tasks.csv`;
}

function toCsvExportJobDto(record: CsvExportJobRecord): CsvExportJobDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    requestedByUserId: record.requestedByUserId,
    status: record.status,
    format: record.format,
    rowCount: record.rowCount,
    byteCount: record.byteCount,
    expiresAt: record.expiresAt,
    generatedAt: record.generatedAt,
    downloadedAt: record.downloadedAt,
    createdAt: record.createdAt,
  };
}

function indexByCaseAwareName<T extends { name: string }>(
  items: readonly T[],
): { exact: Map<string, T[]>; ci: Map<string, T[]> } {
  const exact = new Map<string, T[]>();
  const ci = new Map<string, T[]>();
  for (const item of items) {
    const trimmed = item.name.trim();
    const exactBucket = exact.get(trimmed);
    if (exactBucket) {
      exactBucket.push(item);
    } else {
      exact.set(trimmed, [item]);
    }
    const lower = trimmed.toLowerCase();
    const bucket = ci.get(lower);
    if (bucket) {
      bucket.push(item);
    } else {
      ci.set(lower, [item]);
    }
  }
  return { exact, ci };
}

function resolveUniqueByName<T extends { name: string }>(
  rawName: string,
  index: { exact: Map<string, T[]>; ci: Map<string, T[]> },
  kindLabel: string,
  row: number,
  field: string,
): { ok: true; match: T } | { ok: false; error: CsvImportRowError } {
  const trimmed = rawName.trim();
  const exactMatches = index.exact.get(trimmed) ?? [];
  if (exactMatches.length === 1) {
    return { ok: true, match: exactMatches[0]! };
  }
  if (exactMatches.length > 1) {
    return {
      ok: false,
      error: {
        row,
        field,
        message: `Ambiguous ${kindLabel}: ${rawName}`,
      },
    };
  }
  const candidates = index.ci.get(trimmed.toLowerCase()) ?? [];
  if (candidates.length === 1) {
    return { ok: true, match: candidates[0]! };
  }
  return {
    ok: false,
    error: {
      row,
      field,
      message:
        candidates.length > 1
          ? `Ambiguous ${kindLabel}: ${rawName}`
          : `Unknown ${kindLabel}: ${rawName}`,
    },
  };
}

/**
 * Builds 3-stage re-authorized CSV export (`SEC-08`/`AC-13`) and bounded atomic
 * CSV import (`SEC-12`/`AC-18`) use cases.
 */
export function createCsvUseCases(
  runtime: WorkRuntime,
  createTaskInTx: CreateTaskInTxFn,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    rebalanceSiblingsInOwnTx,
    resolveReadableProjectRefInTx,
    buildProjectTaskListInTx,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  async function startCsvExport(
    actor: AuditActorContext,
    projectRef: string,
    rawInput: StartCsvExportRequest | Record<string, unknown> | undefined,
    options?: { workspaceId?: WorkspaceId },
  ): Promise<WorkUseCaseResult<StartCsvExportResponse>> {
    if (rawInput !== undefined) {
      if (!isPlainObject(rawInput)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      for (const key of Object.keys(rawInput)) {
        if (key !== "format") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      if (rawInput.format !== undefined && rawInput.format !== "csv") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
    }

    const blocked =
      await checkAuditBackpressure<StartCsvExportResponse>("csv.export.start");
    if (blocked) return blocked;

    const downloadToken = generateExportToken();
    const tokenHash = await hashExportToken(downloadToken);

    return trackedUow.run(async (repos) => {
      const resolved = await resolveReadableProjectRefInTx<StartCsvExportResponse>(
        repos,
        actor,
        projectRef,
        { ...options, resourceType: "task", action: "export" },
      );
      if (!resolved.found) {
        if (resolved.deniedProject && actor.userId !== null) {
          await appendOutbox(repos, {
            workspaceId: resolved.deniedProject.workspaceId,
            projectId: resolved.deniedProject.id,
            eventType: "csv_export.denied",
            action: "csv_export.start",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: resolved.deniedProject.id,
            reasonCode: resolved.dualDenyInfo
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: {
              stage: "start",
              ...(resolved.dualDenyInfo ?? {}),
            },
          });
        }
        return resolved.failure;
      }

      const { project } = resolved;
      if (project.deletedAt !== null) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (actor.userId === null) {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      const now = deps.clock.now();
      const nowIso = now.toISOString();
      await repos.csvExportJobs.purgeExpiredBefore?.(nowIso, 50, {
        projectId: project.id,
      });
      const expiresAt = new Date(now.getTime() + CSV_EXPORT_TTL_MS).toISOString();
      const job = await repos.csvExportJobs.create({
        id: deps.idGenerator.next("cex"),
        workspaceId: project.workspaceId,
        projectId: project.id,
        requestedByUserId: actor.userId,
        tokenHash,
        format: "csv",
        expiresAt,
        createdAt: nowIso,
      });

      await appendOutbox(repos, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: "csv_export.started",
        action: "csv_export.start",
        outcome: "succeeded",
        actor,
        targetType: "csv_export",
        targetId: job.id,
        reasonCode: null,
        payload: { exportId: job.id, expiresAt },
      });

      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          exportJob: toCsvExportJobDto(job),
          downloadToken,
          generatePath: `/api/v1/projects/${project.id}/csv-exports/${job.id}/generate`,
          downloadPath: `/api/v1/projects/${project.id}/csv-exports/${job.id}/download`,
        },
      };
    });
  }

  async function generateCsvExport(
    actor: AuditActorContext,
    projectRef: string,
    exportId: string,
    rawInput: GenerateCsvExportRequest & Record<string, unknown>,
    options?: { workspaceId?: WorkspaceId },
  ): Promise<WorkUseCaseResult<GenerateCsvExportResponse>> {
    if (!isValidEntityId("cex", exportId)) {
      return fail(404, "NOT_FOUND", "error.notFound");
    }
    if (
      !isPlainObject(rawInput) ||
      typeof rawInput.downloadToken !== "string" ||
      rawInput.downloadToken.trim().length === 0
    ) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }

    const columns = rawInput.sourceColumns === undefined ? [] : rawInput.sourceColumns;
    if (!Array.isArray(columns) || columns.length > 3 || new Set(columns).size !== columns.length ||
        columns.some(key => !["appName", "recordLabel", "url"].includes(key))) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    const blocked = await checkAuditBackpressure<GenerateCsvExportResponse>(
      "csv.export.generate",
    );
    if (blocked) return blocked;

    const providedHash = await hashExportToken(rawInput.downloadToken.trim());

    return trackedUow.run(async (repos) => {
      const resolved =
        await resolveReadableProjectRefInTx<GenerateCsvExportResponse>(
          repos,
          actor,
          projectRef,
          { ...options, resourceType: "task", action: "export" },
        );
      if (!resolved.found) {
        if (resolved.deniedProject && actor.userId !== null) {
          const deniedJob = await repos.csvExportJobs.findByIdForUpdate(
            exportId as CsvExportId,
          );
          if (
            deniedJob &&
            deniedJob.projectId === resolved.deniedProject.id &&
            deniedJob.requestedByUserId === actor.userId
          ) {
            await appendOutbox(repos, {
              workspaceId: resolved.deniedProject.workspaceId,
              projectId: resolved.deniedProject.id,
              eventType: "csv_export.denied",
              action: "csv_export.generate",
              outcome: "denied",
              actor,
              targetType: "csv_export",
              targetId: deniedJob.id,
              reasonCode: resolved.dualDenyInfo
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                stage: "generate",
                ...(resolved.dualDenyInfo ?? {}),
              },
            });
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      const { project } = resolved;
      if (project.deletedAt !== null) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      const job = await repos.csvExportJobs.findByIdForUpdate(
        exportId as CsvExportId,
      );
      if (!job || job.projectId !== project.id) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      if (actor.userId === null || job.requestedByUserId !== actor.userId) {
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "csv_export.denied",
          action: "csv_export.generate",
          outcome: "denied",
          actor,
          targetType: "csv_export",
          targetId: job.id,
          reasonCode: "FORBIDDEN",
          payload: { stage: "generate", reason: "actor_mismatch" },
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      if (!timingSafeEqualHex(job.tokenHash, providedHash)) {
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "csv_export.denied",
          action: "csv_export.generate",
          outcome: "denied",
          actor,
          targetType: "csv_export",
          targetId: job.id,
          reasonCode: "FORBIDDEN",
          payload: { stage: "generate", reason: "invalid_token" },
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      const nowIso = deps.clock.now().toISOString();
      if (job.expiresAt <= nowIso || job.status !== "pending") {
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "csv_export.denied",
          action: "csv_export.generate",
          outcome: "denied",
          actor,
          targetType: "csv_export",
          targetId: job.id,
          reasonCode: "CONFLICT",
          payload: { stage: "generate", status: job.status },
        });
        return fail(409, "CONFLICT", "error.conflict");
      }

      const [taskList, statuses, sections, customFieldDefs] = await Promise.all([
        buildProjectTaskListInTx(repos, project),
        repos.statuses.listByProject(project.id),
        repos.sections.listByProject(project.id),
        repos.customFields.listDefinitionsByProject(project.id),
      ]);

      const statusNameById = new Map(statuses.map((s) => [s.id, s.name]));
      const sectionNameById = new Map(
        sections.filter((s) => s.deletedAt === null).map((s) => [s.id, s.name]),
      );

      if (taskList.tasks.length > CSV_EXPORT_MAX_ROWS) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const activeDefs = customFieldDefs.filter((d) => d.deletedAt === null);
      const userFieldIds = new Set<string>();
      for (const task of taskList.tasks) {
        for (const def of activeDefs) {
          if (def.fieldType === "user") {
            const val = task.customFields?.[def.id];
            if (typeof val === "string" && val.length > 0) {
              userFieldIds.add(val);
            }
          }
        }
      }
      const userMap =
        userFieldIds.size > 0
          ? await repos.users.findByIds(Array.from(userFieldIds) as import("@prood/domain").UserId[])
          : new Map();
      const extraColumns: CsvExportExtraColumn[] = activeDefs.map((def) => {
        const rawHeader = def.unit ? `${def.name} (${def.unit})` : def.name;
        return {
          key: def.id,
          header: isBuiltInCsvHeader(rawHeader) ? `cf: ${rawHeader}` : rawHeader,
        };
      });
      const formatExportFieldValue = (
        def: (typeof activeDefs)[number],
        raw: CustomFieldValue | undefined,
      ): string | number => {
        if (raw === undefined || raw === null) return "";
        if (def.fieldType === "boolean") return raw ? "true" : "false";
        if (def.fieldType === "number") {
          return typeof raw === "number" && Number.isFinite(raw) ? raw : String(raw);
        }
        if (def.fieldType === "single_select" && typeof raw === "string") {
          return def.options.find((o) => o.id === raw)?.label ?? raw;
        }
        if (def.fieldType === "multi_select" && Array.isArray(raw)) {
          return raw
            .map((id) => def.options.find((o) => o.id === id)?.label ?? id)
            .join("; ");
        }
        if (def.fieldType === "user" && typeof raw === "string") {
          return userMap.get(raw as import("@prood/domain").UserId)?.displayName ?? raw;
        }
        return String(raw);
      };

      const sources: Record<string, import("@prood/domain").TaskSourceLink[]> = {};
      for (const column of columns) extraColumns.push({key: column, header: "source." + column});
      for (let i = 0; columns.length && i < taskList.tasks.length; i += 500) {
        Object.assign(sources, await repos.businessApps.listTaskSources(project.workspaceId,
          taskList.tasks.slice(i, i + 500).map(task => task.id), deps.sourceUrlPolicy));
      }
      const exportRows: CsvExportTaskRow[] = taskList.tasks.map((task) => {
        const cfRow: Record<string, string | number> = {};
        for (const column of columns) cfRow[column] = (sources[task.id] ?? []).map(link => link[column] ?? "").join("; ");
        for (const def of activeDefs) {
          cfRow[def.id] = formatExportFieldValue(def, task.customFields?.[def.id]);
        }
        return {
          issueKey: task.issueKey,
          title: task.title,
          description: task.description,
          status: task.statusId ? (statusNameById.get(task.statusId) ?? "") : "",
          section: task.sectionId
            ? (sectionNameById.get(task.sectionId) ?? "")
            : "",
          taskKind: task.taskKind,
          progress: task.progress,
          assignee: task.assigneeDisplayName ?? "",
          startOn: task.startOn,
          dueOn: task.dueOn,
          completedAt: task.completedAt,
          createdAt: task.createdAt,
          ...(extraColumns.length > 0 ? { customFields: cfRow } : {}),
        };
      });

      const csvPayload = "\uFEFF" + serializeTasksCsv(exportRows, extraColumns);
      const byteCount = new TextEncoder().encode(csvPayload).byteLength;
      const readyJob = await repos.csvExportJobs.markReady({
        id: job.id,
        rowCount: exportRows.length,
        byteCount,
        csvPayload,
        generatedAt: nowIso,
        nowIso,
      });
      if (!readyJob) {
        return fail(409, "CONFLICT", "error.conflict");
      }

      await appendOutbox(repos, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: "csv_export.generated",
        action: "csv_export.generate",
        outcome: "succeeded",
        actor,
        targetType: "csv_export",
        targetId: readyJob.id,
        reasonCode: null,
        payload: {
          exportId: readyJob.id,
          rowCount: readyJob.rowCount,
          byteCount: readyJob.byteCount,
        },
      });

      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          exportJob: toCsvExportJobDto(readyJob),
        },
      };
    });
  }

  async function downloadCsvExport(
    actor: AuditActorContext,
    projectRef: string,
    exportId: string,
    rawInput: DownloadCsvExportRequest & Record<string, unknown>,
    options?: { workspaceId?: WorkspaceId },
  ): Promise<WorkUseCaseResult<DownloadedCsvPayload>> {
    if (!isValidEntityId("cex", exportId)) {
      return fail(404, "NOT_FOUND", "error.notFound");
    }
    if (
      !isPlainObject(rawInput) ||
      typeof rawInput.downloadToken !== "string" ||
      rawInput.downloadToken.trim().length === 0
    ) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }

    const blocked = await checkAuditBackpressure<GenerateCsvExportResponse>(
      "csv.export.generate",
    );
    if (blocked) return blocked;

    const providedHash = await hashExportToken(rawInput.downloadToken.trim());

    return trackedUow.run(async (repos) => {
      const resolved = await resolveReadableProjectRefInTx<DownloadedCsvPayload>(
        repos,
        actor,
        projectRef,
        { ...options, resourceType: "task", action: "export" },
      );
      if (!resolved.found) {
        if (resolved.deniedProject && actor.userId !== null) {
          const deniedJob = await repos.csvExportJobs.findByIdForUpdate(
            exportId as CsvExportId,
          );
          if (
            deniedJob &&
            deniedJob.projectId === resolved.deniedProject.id &&
            deniedJob.requestedByUserId === actor.userId
          ) {
            await appendOutbox(repos, {
              workspaceId: resolved.deniedProject.workspaceId,
              projectId: resolved.deniedProject.id,
              eventType: "csv_export.denied",
              action: "csv_export.deliver",
              outcome: "denied",
              actor,
              targetType: "csv_export",
              targetId: deniedJob.id,
              reasonCode: resolved.dualDenyInfo
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                stage: "deliver",
                ...(resolved.dualDenyInfo ?? {}),
              },
            });
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      const { project } = resolved;
      if (project.deletedAt !== null) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      const job = await repos.csvExportJobs.findByIdForUpdate(
        exportId as CsvExportId,
      );
      if (!job || job.projectId !== project.id) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      if (actor.userId === null || job.requestedByUserId !== actor.userId) {
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "csv_export.denied",
          action: "csv_export.deliver",
          outcome: "denied",
          actor,
          targetType: "csv_export",
          targetId: job.id,
          reasonCode: "FORBIDDEN",
          payload: { stage: "deliver", reason: "actor_mismatch" },
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      if (!timingSafeEqualHex(job.tokenHash, providedHash)) {
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "csv_export.denied",
          action: "csv_export.deliver",
          outcome: "denied",
          actor,
          targetType: "csv_export",
          targetId: job.id,
          reasonCode: "FORBIDDEN",
          payload: { stage: "deliver", reason: "invalid_token" },
        });
        return fail(403, "FORBIDDEN", "error.forbidden");
      }

      const nowIso = deps.clock.now().toISOString();
      if (
        job.expiresAt <= nowIso ||
        job.status !== "ready" ||
        job.downloadedAt !== null ||
        job.csvPayload === null
      ) {
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "csv_export.denied",
          action: "csv_export.deliver",
          outcome: "denied",
          actor,
          targetType: "csv_export",
          targetId: job.id,
          reasonCode: "CONFLICT",
          payload: { stage: "deliver", status: job.status },
        });
        return fail(409, "CONFLICT", "error.conflict");
      }

      const delivered = await repos.csvExportJobs.consumeForDelivery({
        id: job.id,
        downloadedAt: nowIso,
        nowIso,
      });
      if (!delivered) {
        return fail(409, "CONFLICT", "error.conflict");
      }

      await appendOutbox(repos, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: "csv_export.delivered",
        action: "csv_export.deliver",
        outcome: "succeeded",
        actor,
        targetType: "csv_export",
        targetId: delivered.id,
        reasonCode: null,
        payload: {
          exportId: delivered.id,
          rowCount: delivered.rowCount,
          byteCount: delivered.byteCount,
        },
      });

      return {
        ok: true,
        data: {
          filename: toSafeCsvFilename(project.name),
          csvPayload: job.csvPayload,
          byteCount: delivered.byteCount,
          rowCount: delivered.rowCount,
          exportJob: toCsvExportJobDto(delivered),
        },
      };
    });
  }

  async function importProjectTasksCsv(
    actor: AuditActorContext,
    projectRef: string,
    rawBytes: Uint8Array,
    options?: { workspaceId?: WorkspaceId },
  ): Promise<WorkUseCaseResult<ImportTasksCsvResponse>> {
    if (rawBytes.byteLength === 0) {
      return fail(400, "VALIDATION_ERROR", "error.validation");
    }
    if (rawBytes.byteLength > CSV_IMPORT_MAX_BYTES) {
      return fail(413, "PAYLOAD_TOO_LARGE", "error.payloadTooLarge");
    }

    let decodedText: string;
    try {
      decodedText = decodeCsvBytes(rawBytes);
    } catch {
      return fail(400, "VALIDATION_ERROR", "error.validation", {
        details: {
          errors: [
            { row: 1, field: "file", message: "CSV payload must be valid UTF-8 or Shift_JIS" },
          ],
        },
      });
    }
    if (decodedText.startsWith("\uFEFF")) {
      decodedText = decodedText.slice(1);
    }

    const preCheck = await trackedUow.runReadOnly(async (repos) => {
      const resolved = await resolveReadableProjectRefInTx<{
        allowedExtraHeaders: string[];
      }>(repos, actor, projectRef, {
        ...options,
        resourceType: "task",
        action: "read",
      });
      if (!resolved.found) return { ok: false as const, failure: resolved.failure };
      const defs = await repos.customFields.listDefinitionsByProject(resolved.project.id);
      const allowedExtraHeaders = defs
        .filter((d) => d.deletedAt === null)
        .flatMap((d) => {
          const base = d.unit ? `${d.name} (${d.unit})` : d.name;
          return [base, `cf: ${base}`];
        });
      return { ok: true as const, allowedExtraHeaders };
    });
    const parsed = parseTasksCsv(
      decodedText,
      preCheck.ok ? { allowedExtraHeaders: preCheck.allowedExtraHeaders } : undefined,
    );
    if (!parsed.ok) {
      return fail(400, "VALIDATION_ERROR", "error.validation", {
        details: { errors: parsed.errors },
      });
    }
    const blocked =
      await checkAuditBackpressure<ImportTasksCsvResponse>("csv.import");
    if (blocked) return blocked;

    let didRebalance = false;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await trackedUow.run(async (repos) => {
          const resolved =
            await resolveReadableProjectRefInTx<ImportTasksCsvResponse>(
              repos,
              actor,
              projectRef,
              options,
            );
          if (!resolved.found) {
            if (resolved.deniedProject && actor.userId !== null) {
              await appendOutbox(repos, {
                workspaceId: resolved.deniedProject.workspaceId,
                projectId: resolved.deniedProject.id,
                eventType: "task.csv_import.denied",
                action: "task.csv_import",
                outcome: "denied",
                actor,
                targetType: "project",
                targetId: resolved.deniedProject.id,
                reasonCode: "FORBIDDEN",
                payload: {},
              });
            }
            return resolved.failure;
          }

          const { project, role } = resolved;
          if (project.deletedAt !== null) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const csvImportWriteAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            project,
            {
              resourceType: "task",
              resourceId: project.id,
              resourceVersion: project.version,
              action: "write",
              legacyAllowed: canWriteProjectTasks(role),
            },
          );
          if (!csvImportWriteAuthz.allowed) {
            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId: project.id,
              eventType: "task.csv_import.denied",
              action: "task.csv_import",
              outcome: "denied",
              actor,
              targetType: "project",
              targetId: project.id,
              reasonCode: csvImportWriteAuthz.deniedByDualEnforcement
                ? "ACCESSKIT_DUAL_DENY"
                : "FORBIDDEN",
              payload: {
                rowCount: parsed.rows.length,
                ...(csvImportWriteAuthz.deniedByDualEnforcement
                  ? {
                      accessKitReasonCode: csvImportWriteAuthz.reasonCode,
                      policyRevision: csvImportWriteAuthz.policyRevision,
                    }
                  : {}),
              },
            });
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          if (project.archivedAt !== null) {
            return fail(409, "CONFLICT", "error.projectArchived");
          }

          await repos.projects.lockForTaskWrite(project.id);
          const [statuses, sections] = await Promise.all([
            repos.statuses.listByProject(project.id),
            repos.sections.listByProject(project.id),
          ]);
          const statusIndex = indexByCaseAwareName(statuses);
          const sectionIndex = indexByCaseAwareName(
            sections.filter((s) => s.deletedAt === null),
          );

          const resolutionErrors: CsvImportRowError[] = [];
          const resolvedRows: Array<{
            row: (typeof parsed.rows)[number];
            statusId?: (typeof statuses)[number]["id"];
            sectionId?: (typeof sections)[number]["id"];
          }> = [];
          for (const row of parsed.rows) {
            let statusId: (typeof statuses)[number]["id"] | undefined;
            if (row.statusName !== null) {
              const res = resolveUniqueByName(
                row.statusName,
                statusIndex,
                "project status",
                row.rowNumber,
                "status",
              );
              if (!res.ok) {
                resolutionErrors.push(res.error);
                continue;
              }
              statusId = res.match.id;
            }
            let sectionId: (typeof sections)[number]["id"] | undefined;
            if (row.sectionName !== null) {
              const res = resolveUniqueByName(
                row.sectionName,
                sectionIndex,
                "project section",
                row.rowNumber,
                "section",
              );
              if (!res.ok) {
                resolutionErrors.push(res.error);
                continue;
              }
              sectionId = res.match.id;
            }
            resolvedRows.push({ row, statusId, sectionId });
          }
          if (resolutionErrors.length > 0) {
            return fail(400, "VALIDATION_ERROR", "error.validation", {
              details: { errors: resolutionErrors },
            });
          }

          const createdTasks: TaskDto[] = [];
          for (const { row, statusId, sectionId } of resolvedRows) {
            const createRes = await createTaskInTx(
              repos,
              actor,
              { kind: "projectId", projectId: project.id },
              {
                title: row.title,
                description: row.description,
                ...(statusId ? { statusId } : {}),
                ...(sectionId ? { sectionId } : {}),
                taskKind: row.taskKind,
                progress: row.progress,
                startOn: row.startOn,
                dueOn: row.dueOn,
              },
              { didRebalance, skipRequiredCustomFields: true },
            );
            if (!createRes.ok) {
              throw new RollbackWorkResultError(createRes);
            }
            createdTasks.push(createRes.data.task);
          }

          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "task.csv_imported",
            action: "task.csv_import",
            outcome: "succeeded",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: null,
            payload: {
              projectId: project.id,
              importedCount: createdTasks.length,
            },
          });

          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              projectId: project.id,
              importedCount: createdTasks.length,
              tasks: createdTasks,
            },
          };
        });
      } catch (error) {
        if (error instanceof RollbackWorkResultError) {
          return error.result as WorkUseCaseResult<ImportTasksCsvResponse>;
        }
        if (error instanceof RebalanceRequiredRetryError) {
          didRebalance = true;
          await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
          continue;
        }
        throw error;
      }
    }

    throw new Error("CSV task import rebalance retry budget exceeded");
  }

  return {
    startCsvExport,
    generateCsvExport,
    downloadCsvExport,
    importProjectTasksCsv,
  };
}
