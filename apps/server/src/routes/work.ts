import { readSubmissionKey } from "../submission-key.js";
import { selectContentEncoding } from "../content-encoding.js";
import type { Hono, MiddlewareHandler } from "hono";
import type { createWorkUseCases } from "@prood/application";
import type {
  BulkTaskEditRequest,
  CloneProjectRequest,
  CopyTaskRequest,
  CreateProjectRequest,
  CreateProjectSectionRequest,
  CreateProjectTemplateRequest,
  CreateTaskDependencyRequest,
  CreateTaskRequest,
  CreateTaskTemplateRequest,
  DeleteProjectSectionRequest,
  DeleteProjectStatusRequest,
  DownloadCsvExportRequest,
  EnableDevProjectRequest,
  GenerateCsvExportRequest,
  MoveSidebarProjectRequest,
  MoveTaskRequest,
  ProjectLifecycleRequest,
  RecordUserRecentRequest,
  ReorderProjectSectionRequest,
  ReorderTaskRequest,
  StartCsvExportRequest,
  StartTaskRequest,
  UpdateDevProjectSettingsRequest,
  UpdateProjectRequest,
  UpdateProjectSectionRequest,
  UpdateProjectStatusRequest,
  UpdateProjectTemplateRequest,
  UpdateTaskRequest,
  UpdateTaskTemplateRequest,
  UpdateWorkspaceSettingsRequest,
  UpsertTaskRecurrenceRequest,
  UpsertUserFavoriteRequest,
  ApplyProjectTemplateRequest,
  ApplyTaskTemplateRequest,
} from "@prood/contracts";
import {
  CSV_IMPORT_MAX_BYTES,
  isValidEntityId,
  workLogInputFields,
  type ProjectId,
  type RawTaskFilterInput,
  type StatusId,
  type WorkspaceId,
} from "@prood/domain";
import {
  errorBody,
  checkInputFields,
  UnknownInputFields,
  parseJsonBody,
  parseOptionalJsonBody,
  parseWorkspaceQueryParam,
  readBoundedRawBytes,
  sendWorkResult,
  type AppContext,
  type AppEnv,
  type createActorResolver,
  requireNoInputFields,
} from "../middleware.js";

const TASK_LIST_GZIP_MIN_BYTES = 4096;

function checkOptionFields(options: unknown, updating: boolean): void {
  if (!Array.isArray(options)) return;
  const allowed = updating ? ["id", "label", "color", "archived"] : ["label", "color"];
  for (const option of options) {
    if (option && typeof option === "object" && !Array.isArray(option)) {
      checkInputFields(Object.keys(option), allowed);
    }
  }
}

function checkCustomFieldIds(values: unknown): void {
  if (!values || typeof values !== "object" || Array.isArray(values)) return;
  const invalid = Object.keys(values).filter(key => !isValidEntityId("cfd", key));
  if (invalid.length) throw new UnknownInputFields(invalid);
}

export interface WorkRouteDeps {
  workUseCases: ReturnType<typeof createWorkUseCases> | null;
  requireSessionWithCore: MiddlewareHandler<AppEnv>;
  resolveActorOrRespond: ReturnType<typeof createActorResolver>;
  bulkRateLimit?: MiddlewareHandler<AppEnv>;
  sectionRateLimit?: MiddlewareHandler<AppEnv>;
}

export function registerWorkRoutes(
  app: Hono<AppEnv>,
  deps: WorkRouteDeps,
): void {
  const {
    workUseCases,
    requireSessionWithCore,
    resolveActorOrRespond,
    bulkRateLimit = async (_c, next) => next(),
    sectionRateLimit = async (_c, next) => next(),
  } = deps;

  function parseTaskFilterQuery(c: AppContext): RawTaskFilterInput | undefined {
    const status = c.req.queries("status");
    const assignee = c.req.queries("assignee");
    const createdBy = c.req.queries("createdBy");
    const dueBucket = c.req.queries("dueBucket");
    const taskKind = c.req.queries("taskKind");
    const section = c.req.queries("section");
    const cycle = c.req.queries("cycle");
    const triage = c.req.queries("triage");
    const asOfDate = c.req.queries("asOfDate");
    const completion = c.req.queries("completion");
    const includeSubtasks = c.req.queries("includeSubtasks");
    const cf = c.req.queries("cf");
    const filter: RawTaskFilterInput = {
      ...(status !== undefined ? { status } : {}),
      ...(assignee !== undefined ? { assignee } : {}),
      ...(c.req.query("source") && { source: c.req.query("source") }),
      ...(createdBy !== undefined ? { createdBy } : {}),
      ...(dueBucket !== undefined ? { dueBucket } : {}),
      ...(taskKind !== undefined ? { taskKind } : {}),
      ...(section !== undefined ? { section } : {}),
      ...(cycle !== undefined ? { cycle } : {}),
      ...(triage !== undefined ? { triage } : {}),
      ...(asOfDate !== undefined ? { asOfDate } : {}),
      ...(completion !== undefined ? { completion } : {}),
      ...(includeSubtasks !== undefined ? { includeSubtasks } : {}),
      ...(cf !== undefined ? { cf } : {}),
    };
    return Object.keys(filter).length > 0 ? filter : undefined;
  }

  app.post(
    "/api/v1/workspaces/:workspaceId/projects",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        CreateProjectRequest & Record<string, unknown>
      >(c, ["name", "description", "kind", "visibility", "color", "icon", "projectStatus", "locale"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.createProject(
        actorResult.actor,
        workspaceId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/projects",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const includeArchivedRaw = c.req.query("includeArchived");
      const includeDeletedRaw = c.req.query("includeDeleted");
      if (
        (includeArchivedRaw !== undefined &&
          includeArchivedRaw !== "true" &&
          includeArchivedRaw !== "false") ||
        (includeDeletedRaw !== undefined &&
          includeDeletedRaw !== "true" &&
          includeDeletedRaw !== "false")
      ) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listProjects(
        actorResult.actor,
        workspaceId,
        {
          includeArchived: includeArchivedRaw === "true",
          includeDeleted: includeDeletedRaw === "true",
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/tasks",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        CreateTaskRequest & Record<string, unknown>
      >(c, [
        "completed", "insertBeforeTaskId", "title", "description", "parentTaskId",
        "parentTaskRef", "inheritParentProject", "statusId", "sectionId", "cycleId",
        "triageState", "assigneeId", "estimateHours", "startOn", "dueOn",
        "taskKind", "progress", "customFields", "idempotencyKey",
      ]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      checkCustomFieldIds(body.customFields);
      if (!readSubmissionKey(body, c.req.header("idempotency-key"), "required")) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.createTask(
        actorResult.actor,
        projectId,
        body,
      );
      if (!result.ok) {
        return sendWorkResult(c, result);
      }
      return c.json(result.data, result.data.idempotentReplay ? 200 : 201);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/tasks",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listProjectTasks(
        actorResult.actor,
        projectId,
        parseTaskFilterQuery(c),
        { includePlacements: true, includeStatus: c.req.query("includeStatus") === "1" },
      );
      if (!result.ok) return sendWorkResult(c, result);

      // Only successful task collections are eligible. Keep the session's
      // no-store policy, the complete DTOs and all SSE/streaming routes intact.
      c.header("Vary", "Accept-Encoding", { append: true });
      if (
        typeof CompressionStream === "undefined" ||
        selectContentEncoding(c.req.header("accept-encoding"), "gzip-only") !== "gzip"
      ) {
        return sendWorkResult(c, result);
      }
      const json = new TextEncoder().encode(JSON.stringify(result.data));
      c.header("Content-Type", "application/json");
      if (json.byteLength >= TASK_LIST_GZIP_MIN_BYTES) {
        const body = new Response(json).body!;
        c.header("Content-Encoding", "gzip");
        return c.body(body.pipeThrough(new CompressionStream("gzip")));
      }
      return c.body(json);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/tasks/bulk",
    requireSessionWithCore,
    bulkRateLimit,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        BulkTaskEditRequest & Record<string, unknown>
      >(c, ["action", "taskIds", "expectedVersions", "scheduleShift", "sectionId", "statusId", "assigneeId", "idempotencyKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      if (body.scheduleShift && typeof body.scheduleShift === "object") {
        checkInputFields(Object.keys(body.scheduleShift), ["days", "dueOn", "expectedVersions"]);
      }
      for (const versions of [body.expectedVersions, body.scheduleShift?.expectedVersions]) {
        if (versions && typeof versions === "object" && Array.isArray(body.taskIds)) {
          const targets = new Set<string>(body.taskIds);
          const extra = Object.keys(versions).filter(id => !targets.has(id));
          if (extra.length) throw new UnknownInputFields(extra);
        }
      }
      if (!readSubmissionKey(body, c.req.header("idempotency-key"))) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.bulkEditTasks(
        actorResult.actor,
        projectId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  function resolveExplicitOrQueryWorkspace(
    c: AppContext,
    explicitWorkspaceId?: WorkspaceId,
  ): { ok: true; workspaceId?: WorkspaceId } | { ok: false; response: Response } {
    if (explicitWorkspaceId === undefined) {
      return parseWorkspaceQueryParam(c);
    }
    if (!isValidEntityId("wks", explicitWorkspaceId)) {
      return {
        ok: false,
        response: c.json(errorBody("NOT_FOUND", "error.notFound"), 404),
      };
    }
    return { ok: true, workspaceId: explicitWorkspaceId };
  }

  async function handleTaskRead(
    c: AppContext,
    explicitWorkspaceId?: WorkspaceId,
  ): Promise<Response> {
    const resolvedWs = resolveExplicitOrQueryWorkspace(c, explicitWorkspaceId);
    if (!resolvedWs.ok) {
      return resolvedWs.response;
    }
    const taskRef = c.req.param("taskRef") ?? "";
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    // A task detail response can contain the requesting assignee’s personal priority.
    c.header("Cache-Control", "private, no-store");
    const result = await workUseCases!.getTask(actorResult.actor, taskRef, {
      includeSourceLinks: true,
      includeMemberships: true,
      includePersonalPriority: true,
      includeWorkLogs: c.req.query("workLogs") === "true",
      includeStatus: c.req.query("includeStatus") === "1",
      ...(resolvedWs.workspaceId ? { workspaceId: resolvedWs.workspaceId } : {}),
    });
    return sendWorkResult(c, result);
  }

  async function handleTaskUpdate(
    c: AppContext,
    explicitWorkspaceId?: WorkspaceId,
  ): Promise<Response> {
    const resolvedWs = resolveExplicitOrQueryWorkspace(c, explicitWorkspaceId);
    if (!resolvedWs.ok) {
      return resolvedWs.response;
    }
    const taskRef = c.req.param("taskRef") ?? "";
    const body = await parseJsonBody<
      UpdateTaskRequest & Record<string, unknown>
    >(c, [
        "parentTaskId", "title", "description", "projectId", "statusId",
        "sectionId", "cycleId", "assigneeId", "workLog", "actualHours",
        "estimateHours", "startOn", "dueOn", "completedAt", "taskKind",
        "progress", "customFields", "expectedVersion",
      ]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    checkCustomFieldIds(body.customFields);
    const entry = body.workLog;
    if (entry && typeof entry === "object" && !Array.isArray(entry)) {
      checkInputFields(Object.keys(entry), workLogInputFields(entry.action));
    }
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const result = await workUseCases!.updateTask(
      actorResult.actor,
      taskRef,
      body,
      {
        ...(resolvedWs.workspaceId
          ? { workspaceId: resolvedWs.workspaceId }
          : {}),
        requireExpectedVersion: true,
      },
    );
    return sendWorkResult(c, result);
  }

  async function handleTaskMove(
    c: AppContext,
    explicitWorkspaceId?: WorkspaceId,
  ): Promise<Response> {
    const resolvedWs = resolveExplicitOrQueryWorkspace(c, explicitWorkspaceId);
    if (!resolvedWs.ok) {
      return resolvedWs.response;
    }
    const taskRef = c.req.param("taskRef") ?? "";
    const body = await parseJsonBody<MoveTaskRequest & Record<string, unknown>>(
      c, ["customFieldGuard", "projectId", "statusId", "sectionId", "expectedVersion"],
    );
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const result = await workUseCases!.moveTask(
      actorResult.actor,
      taskRef,
      body,
      {
        ...(resolvedWs.workspaceId
          ? { workspaceId: resolvedWs.workspaceId }
          : {}),
        requireExpectedVersion: true,
      },
    );
    return sendWorkResult(c, result);
  }

  async function handleTaskReorder(
    c: AppContext,
    explicitWorkspaceId?: WorkspaceId,
  ): Promise<Response> {
    const resolvedWs = resolveExplicitOrQueryWorkspace(c, explicitWorkspaceId);
    if (!resolvedWs.ok) {
      return resolvedWs.response;
    }
    const taskRef = c.req.param("taskRef") ?? "";
    const body = await parseOptionalJsonBody<
      ReorderTaskRequest & Record<string, unknown>
    >(c, ["expectedVersion", "expectedUpdatedAt", "expectedBefore", "expectedAfter", "beforeTaskId", "afterTaskId", "sectionId"]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    for (const anchor of [body.expectedBefore, body.expectedAfter]) {
      if (anchor && typeof anchor === "object" && !Array.isArray(anchor)) {
        checkInputFields(Object.keys(anchor), ["version", "updatedAt", "sortOrder"]);
      }
    }
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const result = await workUseCases!.reorderTask(
      actorResult.actor,
      taskRef,
      body,
      {
        ...(resolvedWs.workspaceId
          ? { workspaceId: resolvedWs.workspaceId }
          : {}),
      },
    );
    return sendWorkResult(c, result);
  }

  async function handleTaskStart(
    c: AppContext,
    explicitWorkspaceId?: WorkspaceId,
  ): Promise<Response> {
    const resolvedWs = resolveExplicitOrQueryWorkspace(c, explicitWorkspaceId);
    if (!resolvedWs.ok) {
      return resolvedWs.response;
    }
    const taskRef = c.req.param("taskRef") ?? "";
    const body = await parseOptionalJsonBody<
      StartTaskRequest & Record<string, unknown>
    >(c, ["reopen"]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const result = await workUseCases!.startTask(
      actorResult.actor,
      taskRef,
      body,
      {
        ...(resolvedWs.workspaceId
          ? { workspaceId: resolvedWs.workspaceId }
          : {}),
      },
    );
    return sendWorkResult(c, result);
  }

  app.get("/api/v1/tasks/:taskRef", requireSessionWithCore, (c) =>
    handleTaskRead(c),
  );
  app.patch("/api/v1/tasks/:taskRef", requireSessionWithCore, (c) =>
    handleTaskUpdate(c),
  );
  app.post("/api/v1/tasks/:taskRef/placements", requireSessionWithCore, async (c) => {
    const actor = await resolveActorOrRespond(c, c.get("session"));
    if (!actor.ok) return actor.response;
    return sendWorkResult(c, await workUseCases!.changeTaskPlacement(
      actor.actor, c.req.param("taskRef"), await parseJsonBody(c, ["projectId", "action", "expectedVersion", "sectionId", "createdAt", "previousSectionId"]),
    ));
  });
  app.post("/api/v1/tasks/:taskRef/move", requireSessionWithCore, (c) =>
    handleTaskMove(c),
  );
  app.post("/api/v1/tasks/:taskRef/reorder", requireSessionWithCore, (c) =>
    handleTaskReorder(c),
  );
  app.post("/api/v1/tasks/:taskRef/start", requireSessionWithCore, (c) =>
    handleTaskStart(c),
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/projects/:projectRef",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const projectRef = c.req.param("projectRef");
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.getProject(
        actorResult.actor,
        workspaceId,
        projectRef,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/search",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const limitParam = c.req.query("limit");
      const parsedLimit =
        limitParam !== undefined && limitParam !== ""
          ? Number(limitParam)
          : undefined;
      if (
        parsedLimit !== undefined &&
        (!Number.isInteger(parsedLimit) || parsedLimit < 1)
      ) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const typesParam = c.req.query("types");
      const types =
        typesParam !== undefined && typesParam !== ""
          ? typesParam
              .split(",")
              .map((entry) => entry.trim())
              .filter((entry) => entry !== "")
          : undefined;
      const projectIdRaw = c.req.query("projectId");
      const projectFilter =
        projectIdRaw === undefined || projectIdRaw === ""
          ? undefined
          : projectIdRaw === "null" || projectIdRaw === "workspace"
            ? null
            : projectIdRaw;
      const cfFiltersParam = c.req.query("cfFilters");
      let cfFilters: unknown;
      if (cfFiltersParam !== undefined && cfFiltersParam !== "") {
        try {
          cfFilters = JSON.parse(cfFiltersParam) as unknown;
        } catch {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
      }
      const result = await workUseCases!.searchWorkspace(
        actorResult.actor,
        workspaceId,
        {
          query: c.req.query("q") ?? "",
          offset: Number(c.req.query("offset") ?? 0),
          assignee: c.req.query("assignee"),
          source: c.req.query("source"), includeSourceTags: true,
          completion: c.req.query("completion"),
          due: c.req.query("due"),
          ...(cfFilters !== undefined ? { cfFilters } : {}),
          ...(types !== undefined ? { types } : {}),
          ...(projectFilter !== undefined ? { projectId: projectFilter } : {}),
          ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/tasks/search",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const query = c.req.query("q") ?? "";
      const projectRef = c.req.query("projectId") ?? c.req.query("project");
      const limitParam = c.req.query("limit");
      const parsedLimit =
        limitParam !== undefined && limitParam !== ""
          ? Number(limitParam)
          : undefined;
      if (
        parsedLimit !== undefined &&
        (!Number.isInteger(parsedLimit) || parsedLimit < 1)
      ) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const result = await workUseCases!.searchTasks(
        actorResult.actor,
        workspaceId,
        {
          query,
          ...(projectRef ? { projectRef } : {}),
          ...(parsedLimit !== undefined ? { limit: parsedLimit } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/tasks/:taskRef",
    requireSessionWithCore,
    (c) => handleTaskRead(c, c.req.param("workspaceId") as WorkspaceId),
  );
  app.patch(
    "/api/v1/workspaces/:workspaceId/tasks/:taskRef",
    requireSessionWithCore,
    (c) => handleTaskUpdate(c, c.req.param("workspaceId") as WorkspaceId),
  );
  app.post(
    "/api/v1/workspaces/:workspaceId/tasks/:taskRef/move",
    requireSessionWithCore,
    (c) => handleTaskMove(c, c.req.param("workspaceId") as WorkspaceId),
  );
  app.post(
    "/api/v1/workspaces/:workspaceId/tasks/:taskRef/reorder",
    requireSessionWithCore,
    (c) => handleTaskReorder(c, c.req.param("workspaceId") as WorkspaceId),
  );
  app.post(
    "/api/v1/workspaces/:workspaceId/tasks/:taskRef/start",
    requireSessionWithCore,
    (c) => handleTaskStart(c, c.req.param("workspaceId") as WorkspaceId),
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/settings",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.getWorkspaceSettings(
        actorResult.actor,
        workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/workspaces/:workspaceId/settings",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateWorkspaceSettingsRequest & Record<string, unknown>
      >(c, ["expectedUpdatedAt", "devProjectsEnabled", "defaultLocale", "timezone"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateWorkspaceSettings(
        actorResult.actor,
        workspaceId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/dev-settings",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.getProjectDevSettings(
        actorResult.actor,
        projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/dev-settings/enable",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        EnableDevProjectRequest & Record<string, unknown>
      >(c, ["prefix", "startStatusId"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.enableDevProject(
        actorResult.actor,
        projectId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/dev-settings",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateDevProjectSettingsRequest & Record<string, unknown>
      >(c, ["prefix", "startStatusId", "expectedUpdatedAt"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateDevProjectSettings(
        actorResult.actor,
        projectId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/statuses/:statusId",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      const statusId = c.req.param("statusId");
      if (!isValidEntityId("prj", projectId) || !isValidEntityId("sts", statusId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateProjectStatusRequest & Record<string, unknown>
      >(c, ["expectedFieldId", "color", "expectedFieldVersion", "moveToIndex", "name", "position"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateProjectStatus(
        actorResult.actor,
        projectId,
        statusId as StatusId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/statuses/:statusId",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      const statusId = c.req.param("statusId");
      if (!isValidEntityId("prj", projectId) || !isValidEntityId("sts", statusId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        DeleteProjectStatusRequest & Record<string, unknown>
      >(c, ["expectedFieldId", "expectedFieldVersion", "replacementStatusId"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.deleteProjectStatus(
        actorResult.actor,
        projectId,
        statusId as StatusId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/copy",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const taskRef = c.req.param("taskRef");
      const body = await parseOptionalJsonBody<
        CopyTaskRequest & Record<string, unknown>
      >(c, ["title", "projectId", "parentTaskId", "inheritParentProject", "sectionId"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.copyTask(
        actorResult.actor,
        taskRef,
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.delete("/api/v1/tasks/:taskRef", requireSessionWithCore, requireNoInputFields, async (c) => {
    const parsedWs = parseWorkspaceQueryParam(c);
    if (!parsedWs.ok) {
      return parsedWs.response;
    }
    const taskRef = c.req.param("taskRef");
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) {
      return actorResult.response;
    }
    const version = c.req.query("expectedVersion");
    if (version !== undefined && !/^[1-9]\d*$/.test(version)) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const result = await workUseCases!.deleteTask(actorResult.actor, taskRef, {
      ...(version !== undefined ? { expectedVersion: Number(version) } : {}),
      ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
    });
    return sendWorkResult(c, result);
  });

  app.get(
    "/api/v1/projects/:projectId/dependencies",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listProjectDependencies(
        actorResult.actor,
        projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/tasks/:taskRef/dependencies",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const taskRef = c.req.param("taskRef");
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listTaskDependencies(
        actorResult.actor,
        taskRef,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/tasks/:taskRef/dependencies",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const taskRef = c.req.param("taskRef");
      const body = await parseJsonBody<
        CreateTaskDependencyRequest & Record<string, unknown>
      >(c, ["targetTaskId", "type", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const idempotencyKey = c.req.header("idempotency-key") ?? null;
      const result = await workUseCases!.createTaskDependency(
        actorResult.actor,
        taskRef,
        body,
        {
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
          ...(idempotencyKey !== null ? { idempotencyKey } : {}),
        },
      );
      const status =
        result.ok && result.data.idempotentReplay ? 200 : 201;
      return sendWorkResult(c, result, status);
    },
  );

  app.delete(
    "/api/v1/tasks/:taskRef/dependencies/:dependencyId",
    requireSessionWithCore,
    async (c) => {
      const parsedWs = parseWorkspaceQueryParam(c);
      if (!parsedWs.ok) {
        return parsedWs.response;
      }
      const taskRef = c.req.param("taskRef");
      const dependencyId = c.req.param("dependencyId");
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const idempotencyKey = c.req.header("idempotency-key") ?? null;
      const body = await parseOptionalJsonBody<{ expectedVersion?: number }>(c, ["expectedVersion"]);
      if (!body) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      const result = await workUseCases!.deleteTaskDependency(
        actorResult.actor,
        taskRef,
        dependencyId,
        {
          expectedVersion: body.expectedVersion,
          ...(parsedWs.workspaceId ? { workspaceId: parsedWs.workspaceId } : {}),
          ...(idempotencyKey !== null ? { idempotencyKey } : {}),
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/sections",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listProjectSections(
        actorResult.actor,
        projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/sections",
    requireSessionWithCore,
    sectionRateLimit,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        CreateProjectSectionRequest & Record<string, unknown>
      >(c, ["name", "beforeSectionId", "afterSectionId", "idempotencyKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      if (!readSubmissionKey(body, c.req.header("idempotency-key"), "required")) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.createProjectSection(
        actorResult.actor,
        projectId,
        body,
      );
      const status = result.ok && result.data.idempotentReplay ? 200 : 201;
      return sendWorkResult(c, result, status);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/sections/:sectionId",
    requireSessionWithCore,
    sectionRateLimit,
    async (c) => {
      const projectId = c.req.param("projectId");
      const sectionId = c.req.param("sectionId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("sec", sectionId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateProjectSectionRequest & Record<string, unknown>
      >(c, ["name", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateProjectSection(
        actorResult.actor,
        projectId,
        sectionId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/sections/:sectionId/reorder",
    requireSessionWithCore,
    sectionRateLimit,
    async (c) => {
      const projectId = c.req.param("projectId");
      const sectionId = c.req.param("sectionId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("sec", sectionId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        ReorderProjectSectionRequest & Record<string, unknown>
      >(c, ["beforeSectionId", "afterSectionId", "expectedVersion", "expectedBeforeVersion", "expectedAfterVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.reorderProjectSection(
        actorResult.actor,
        projectId,
        sectionId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/sections/:sectionId",
    requireSessionWithCore,
    sectionRateLimit,
    async (c) => {
      const projectId = c.req.param("projectId");
      const sectionId = c.req.param("sectionId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("sec", sectionId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        DeleteProjectSectionRequest & Record<string, unknown>
      >(c, ["fallbackSectionId", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const queryVersion = c.req.query("expectedVersion");
      if (queryVersion !== undefined && queryVersion !== "") {
        const parsedVersion = Number(queryVersion);
        if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 1) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        if (
          body.expectedVersion !== undefined &&
          body.expectedVersion !== parsedVersion
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.expectedVersion = parsedVersion;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.deleteProjectSection(
        actorResult.actor,
        projectId,
        sectionId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  // Stage 5A PR 34 — Project lifecycle & user favorites/recents --------------

  app.patch(
    "/api/v1/projects/:projectId",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateProjectRequest & Record<string, unknown>
      >(c, ["name", "description", "visibility", "color", "icon", "projectStatus", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateProject(
        actorResult.actor,
        projectId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/archive",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        ProjectLifecycleRequest & Record<string, unknown>
      >(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.archiveProject(
        actorResult.actor,
        projectId,
        Object.keys(body).length > 0 ? body : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/restore",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        ProjectLifecycleRequest & Record<string, unknown>
      >(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.restoreProject(
        actorResult.actor,
        projectId,
        Object.keys(body).length > 0 ? body : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        ProjectLifecycleRequest & Record<string, unknown>
      >(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const queryVersion = c.req.query("expectedVersion");
      if (queryVersion !== undefined && queryVersion !== "") {
        const parsedVersion = Number(queryVersion);
        if (!Number.isSafeInteger(parsedVersion) || parsedVersion < 1) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        if (
          body.expectedVersion !== undefined &&
          body.expectedVersion !== parsedVersion
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        body.expectedVersion = parsedVersion;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.deleteProject(
        actorResult.actor,
        projectId,
        Object.keys(body).length > 0 ? body : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/clone-preview",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.previewCloneProject(
        actorResult.actor,
        projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/template-preview",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.previewProjectTemplateFromProject(
        actorResult.actor,
        projectId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/clone",
    requireSessionWithCore,
    bulkRateLimit,
    async (c) => {
      const projectId = c.req.param("projectId");
      if (!isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        CloneProjectRequest & Record<string, unknown>
      >(c, [
        "name", "description", "visibility", "includeSections", "includeTasks",
        "includeViewTabs", "includeCustomFields", "includeDependencies", "includeAutomations", "baseDate",
      ]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.cloneProject(
        actorResult.actor,
        projectId,
        Object.keys(body).length > 0 ? body : undefined,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/me/sidebar-project-order",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const body = await parseJsonBody<MoveSidebarProjectRequest & Record<string, unknown>>(c, ["projectId", "targetId", "placement", "scope", "expectedOrder"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      return sendWorkResult(c, await workUseCases!.moveSidebarProject(
        actorResult.actor,
        workspaceId,
        body,
      ));
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/me/favorites",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listUserFavorites(
        actorResult.actor,
        workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.put(
    "/api/v1/workspaces/:workspaceId/me/favorites",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const body = await parseJsonBody<
        UpsertUserFavoriteRequest & Record<string, unknown>
      >(c, ["targetType", "targetId"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.addUserFavorite(
        actorResult.actor,
        workspaceId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const targetType = c.req.param("targetType");
      const targetId = c.req.param("targetId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.removeUserFavorite(
        actorResult.actor,
        workspaceId,
        targetType,
        targetId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/me/recents",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const limitRaw = c.req.query("limit");
      let limit: number | undefined;
      if (limitRaw !== undefined && limitRaw !== "") {
        const parsed = Number(limitRaw);
        if (!Number.isFinite(parsed) || parsed < 1) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        limit = parsed;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listUserRecents(
        actorResult.actor,
        workspaceId,
        limit !== undefined ? { limit } : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/me/recents",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const body = await parseJsonBody<
        RecordUserRecentRequest & Record<string, unknown>
      >(c, ["targetType", "targetId"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.recordUserRecent(
        actorResult.actor,
        workspaceId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/task-templates",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const projectId = c.req.query("projectId");
      if (projectId !== undefined && projectId !== "" && !isValidEntityId("prj", projectId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listTaskTemplates(
        actorResult.actor,
        workspaceId,
        projectId ? { projectId: projectId as ProjectId } : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/task-templates",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const body = await parseJsonBody<
        CreateTaskTemplateRequest & Record<string, unknown>
      >(c, ["projectId", "name", "description", "payload"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.createTaskTemplate(
        actorResult.actor,
        workspaceId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.patch(
    "/api/v1/task-templates/:templateId",
    requireSessionWithCore,
    async (c) => {
      const templateId = c.req.param("templateId");
      if (!isValidEntityId("ttm", templateId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateTaskTemplateRequest & Record<string, unknown>
      >(c, ["name", "description", "payload", "expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateTaskTemplate(
        actorResult.actor,
        templateId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/task-templates/:templateId",
    requireSessionWithCore,
    async (c) => {
      const templateId = c.req.param("templateId");
      if (!isValidEntityId("ttm", templateId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        { expectedVersion?: number } & Record<string, unknown>
      >(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.deleteTaskTemplate(
        actorResult.actor,
        templateId,
        Object.keys(body).length > 0 ? body : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/task-templates/:templateId/apply",
    requireSessionWithCore,
    async (c) => {
      const projectId = c.req.param("projectId");
      const templateId = c.req.param("templateId");
      if (
        !isValidEntityId("prj", projectId) ||
        !isValidEntityId("ttm", templateId)
      ) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        ApplyTaskTemplateRequest & Record<string, unknown>
      >(c, ["title", "sectionId", "statusId", "assigneeId", "parentTaskId", "baseDate", "idempotencyKey"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      if (!readSubmissionKey(body, c.req.header("idempotency-key"), "required")) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.applyTaskTemplate(
        actorResult.actor,
        projectId,
        templateId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/project-templates",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listProjectTemplates(
        actorResult.actor,
        workspaceId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/project-templates",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      const body = await parseJsonBody<
        CreateProjectTemplateRequest & Record<string, unknown>
      >(c, [
        "name", "description", "visibility", "payload", "sourceProjectId",
        "includeTasks", "includeCustomFields", "includeViewTabs", "includeDependencies", "includeAutomations",
        "changeNote",
      ]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.createProjectTemplate(
        actorResult.actor,
        workspaceId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/project-templates/:templateId/versions",
    requireSessionWithCore,
    async (c) => {
      const templateId = c.req.param("templateId");
      if (!isValidEntityId("ptm", templateId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.listProjectTemplateVersions(
        actorResult.actor,
        templateId,
      );
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/project-templates/:templateId",
    requireSessionWithCore,
    async (c) => {
      const templateId = c.req.param("templateId");
      if (!isValidEntityId("ptm", templateId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        UpdateProjectTemplateRequest & Record<string, unknown>
      >(c, [
        "name", "description", "visibility", "payload", "sourceProjectId",
        "includeTasks", "includeCustomFields", "includeViewTabs", "includeDependencies", "includeAutomations",
        "changeNote", "expectedVersion",
      ]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.updateProjectTemplate(
        actorResult.actor,
        templateId,
        body,
      );
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/project-templates/:templateId",
    requireSessionWithCore,
    async (c) => {
      const templateId = c.req.param("templateId");
      if (!isValidEntityId("ptm", templateId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseOptionalJsonBody<
        { expectedVersion?: number } & Record<string, unknown>
      >(c, ["expectedVersion"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.deleteProjectTemplate(
        actorResult.actor,
        templateId,
        Object.keys(body).length > 0 ? body : undefined,
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/project-templates/:templateId/apply",
    requireSessionWithCore,
    async (c) => {
      const workspaceId = c.req.param("workspaceId");
      const templateId = c.req.param("templateId");
      if (!isValidEntityId("wks", workspaceId)) {
        return c.json(errorBody("FORBIDDEN", "error.forbidden"), 403);
      }
      if (!isValidEntityId("ptm", templateId)) {
        return c.json(errorBody("NOT_FOUND", "error.notFound"), 404);
      }
      const body = await parseJsonBody<
        ApplyProjectTemplateRequest & Record<string, unknown>
      >(c, [
        "name", "description", "visibility", "color", "icon",
        "projectStatus", "baseDate", "templateVersion", "includeCustomFields", "includeViewTabs",
        "includeDependencies", "includeAutomations",
      ]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) {
        return actorResult.response;
      }
      const result = await workUseCases!.applyProjectTemplate(
        actorResult.actor,
        workspaceId,
        templateId,
        body,
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get("/api/v1/tasks/:taskId/recurrence", requireSessionWithCore, async (c) => {
    const ws = parseWorkspaceQueryParam(c);
    if (!ws.ok) return ws.response;
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) return actorResult.response;
    const result = await workUseCases!.getTaskRecurrence(
      actorResult.actor,
      c.req.param("taskId"),
      { workspaceId: ws.workspaceId },
    );
    return sendWorkResult(c, result);
  });

  app.put("/api/v1/tasks/:taskId/recurrence", requireSessionWithCore, async (c) => {
    const ws = parseWorkspaceQueryParam(c);
    if (!ws.ok) return ws.response;
    const body = await parseJsonBody<
      UpsertTaskRecurrenceRequest & Record<string, unknown>
    >(c, [
        "frequency", "interval", "daysOfWeek", "dayOfMonth", "endMode",
        "endDate", "maxOccurrences", "enabled", "expectedVersion", "expectedRecurrenceId",
      ]);
    if (!body) {
      return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
    }
    const actorResult = await resolveActorOrRespond(c, c.get("session"));
    if (!actorResult.ok) return actorResult.response;
    const result = await workUseCases!.upsertTaskRecurrence(
      actorResult.actor,
      c.req.param("taskId"),
      body,
      { workspaceId: ws.workspaceId },
    );
    return sendWorkResult(c, result);
  });

  app.delete(
    "/api/v1/tasks/:taskId/recurrence",
    requireSessionWithCore,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const body = await parseOptionalJsonBody<{
        expectedVersion?: number;
        expectedRecurrenceId?: string;
      }>(c, ["expectedVersion", "expectedRecurrenceId"]);
      if (!body) return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      const result = await workUseCases!.deleteTaskRecurrence(
        actorResult.actor,
        c.req.param("taskId"),
        {
          workspaceId: ws.workspaceId,
          expectedVersion: body.expectedVersion,
          expectedRecurrenceId: body.expectedRecurrenceId,
        },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/csv-exports",
    requireSessionWithCore,
    bulkRateLimit,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseOptionalJsonBody<
        StartCsvExportRequest & Record<string, unknown>
      >(c, ["format"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.startCsvExport(
        actorResult.actor,
        c.req.param("projectId"),
        body,
        { workspaceId: ws.workspaceId },
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/csv-exports/:exportId/generate",
    requireSessionWithCore,
    bulkRateLimit,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseJsonBody<
        GenerateCsvExportRequest & Record<string, unknown>
      >(c, ["downloadToken", "sourceColumns"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.generateCsvExport(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("exportId"),
        body,
        { workspaceId: ws.workspaceId },
      );
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/csv-exports/:exportId/download",
    requireSessionWithCore,
    bulkRateLimit,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseJsonBody<
        DownloadCsvExportRequest & Record<string, unknown>
      >(c, ["downloadToken"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.downloadCsvExport(
        actorResult.actor,
        c.req.param("projectId"),
        c.req.param("exportId"),
        body,
        { workspaceId: ws.workspaceId },
      );
      if (!result.ok) {
        return sendWorkResult(c, result);
      }
      c.header("Content-Type", "text/csv; charset=utf-8");
      c.header(
        "Content-Disposition",
        `attachment; filename="${result.data.filename}"`,
      );
      c.header("X-Content-Type-Options", "nosniff");
      c.header("Cache-Control", "no-store");
      return c.body(result.data.csvPayload, 200);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/tasks/import-csv",
    requireSessionWithCore,
    bulkRateLimit,
    async (c) => {
      const rawContentType = c.req.header("content-type") ?? "";
      const mediaType =
        rawContentType.split(";")[0]?.trim().toLowerCase() ?? "";
      if (
        mediaType !== "text/csv" ||
        c.req.header("x-prood-upload")?.trim() !== "1"
      ) {
        c.header("Cache-Control", "no-store");
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const bounded = await readBoundedRawBytes(c, CSV_IMPORT_MAX_BYTES);
      if (!bounded.ok) {
        return bounded.response;
      }
      const result = await workUseCases!.importProjectTasksCsv(
        actorResult.actor,
        c.req.param("projectId"),
        bounded.bytes,
        { workspaceId: ws.workspaceId },
      );
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/custom-fields",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.listWorkspaceCustomFields({
        actor: actorResult.actor,
        workspaceId: c.req.param("workspaceId"),
      });
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/workspaces/:workspaceId/custom-fields",
    requireSessionWithCore,
    async (c) => {
      const body = await parseJsonBody<Record<string, unknown>>(c, ["description", "fieldType", "name", "options", "required", "unit"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      checkOptionFields(body.options, false);
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.createWorkspaceCustomField({
        actor: actorResult.actor,
        workspaceId: c.req.param("workspaceId"),
        input: body,
      });
      return sendWorkResult(c, result, 201);
    },
  );

  app.get(
    "/api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId/impact",
    requireSessionWithCore,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.getWorkspaceCustomFieldImpact({
        actor: actorResult.actor,
        workspaceId: c.req.param("workspaceId"),
        libraryFieldId: c.req.param("libraryFieldId"),
      });
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId",
    requireSessionWithCore,
    async (c) => {
      const body = await parseJsonBody<Record<string, unknown>>(c, ["description", "expectedVersion", "name", "options", "required", "unit"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      checkOptionFields(body.options, true);
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.updateWorkspaceCustomField({
        actor: actorResult.actor,
        workspaceId: c.req.param("workspaceId"),
        libraryFieldId: c.req.param("libraryFieldId"),
        input: body,
      });
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId",
    requireSessionWithCore,
    requireNoInputFields,
    async (c) => {
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const expectedVersionRaw = c.req.query("expectedVersion");
      const expectedVersion =
        expectedVersionRaw !== undefined && expectedVersionRaw !== ""
          ? Number(expectedVersionRaw)
          : undefined;
      if (
        expectedVersion !== undefined &&
        (!Number.isInteger(expectedVersion) || expectedVersion < 1)
      ) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const unlinkProjects =
        c.req.query("unlinkProjects") === "1" ||
        c.req.query("unlinkProjects") === "true";
      const result = await workUseCases!.deleteWorkspaceCustomField({
        actor: actorResult.actor,
        workspaceId: c.req.param("workspaceId"),
        libraryFieldId: c.req.param("libraryFieldId"),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
        unlinkProjects,
      });
      return sendWorkResult(c, result);
    },
  );

  app.get(
    "/api/v1/projects/:projectId/custom-fields",
    requireSessionWithCore,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const rawIncludeDeleted = c.req.query("includeDeleted");
      const includeDeleted =
        rawIncludeDeleted === "1" || rawIncludeDeleted === "true";
      const result = await workUseCases!.listCustomFields({
        usageFor: c.req.query("usageFor"),
        includeStatus: c.req.query("includeStatus") === "1",
        actor: actorResult.actor,
        workspaceId: ws.workspaceId,
        projectId: c.req.param("projectId"),
        includeDeleted,
      });
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/custom-fields",
    requireSessionWithCore,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseJsonBody<Record<string, unknown>>(c, ["description", "fieldType", "libraryFieldId", "name", "options", "required", "unit"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      checkOptionFields(body.options, false);
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.createCustomField({
        actor: actorResult.actor,
        workspaceId: ws.workspaceId,
        projectId: c.req.param("projectId"),
        input: body,
      });
      return sendWorkResult(c, result, 201);
    },
  );

  app.put(
    "/api/v1/projects/:projectId/custom-fields/reorder",
    requireSessionWithCore,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseJsonBody<Record<string, unknown>>(c, ["fieldIds", "expectedOrder"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.reorderCustomFields({
        actor: actorResult.actor,
        workspaceId: ws.workspaceId,
        projectId: c.req.param("projectId"),
        input: body,
      });
      return sendWorkResult(c, result);
    },
  );

  app.patch(
    "/api/v1/projects/:projectId/custom-fields/:fieldId",
    requireSessionWithCore,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseJsonBody<Record<string, unknown>>(c, ["description", "expectedVersion", "name", "options", "required", "unit"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      checkOptionFields(body.options, true);
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.updateCustomField({
        actor: actorResult.actor,
        workspaceId: ws.workspaceId,
        projectId: c.req.param("projectId"),
        fieldId: c.req.param("fieldId"),
        input: body,
      });
      return sendWorkResult(c, result);
    },
  );

  app.delete(
    "/api/v1/projects/:projectId/custom-fields/:fieldId",
    requireSessionWithCore,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseOptionalJsonBody<{ expectedVersion?: unknown }>(c, ["expectedVersion"]);
      if (body === null) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      const rawQueryVersion = c.req.query("expectedVersion");
      let expectedVersion: number | undefined;
      if (body?.expectedVersion !== undefined) {
        if (
          rawQueryVersion !== undefined ||
          typeof body.expectedVersion !== "number" ||
          !Number.isSafeInteger(body.expectedVersion) ||
          body.expectedVersion < 1
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        expectedVersion = body.expectedVersion;
      } else if (rawQueryVersion !== undefined) {
        const parsed = Number(rawQueryVersion);
        if (!Number.isInteger(parsed) || parsed < 1) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        expectedVersion = parsed;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.deleteCustomField({
        removalGuard: c.req.query("removalGuard"),
        undoCreation: c.req.query("undoCreation") === "1",
        clearViewFilters: c.req.query("clearViewFilters") === "1",
        actor: actorResult.actor,
        workspaceId: ws.workspaceId,
        projectId: c.req.param("projectId"),
        fieldId: c.req.param("fieldId"),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return sendWorkResult(c, result);
    },
  );

  app.post(
    "/api/v1/projects/:projectId/custom-fields/:fieldId/restore",
    requireSessionWithCore,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseOptionalJsonBody<{ expectedVersion?: unknown }>(c, ["expectedVersion"]);
      if (body === null) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      let expectedVersion: number | undefined;
      if (body?.expectedVersion !== undefined) {
        if (
          typeof body.expectedVersion !== "number" ||
          !Number.isInteger(body.expectedVersion) ||
          body.expectedVersion < 1
        ) {
          return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
        }
        expectedVersion = body.expectedVersion;
      }
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.restoreCustomField({
        actor: actorResult.actor,
        workspaceId: ws.workspaceId,
        projectId: c.req.param("projectId"),
        fieldId: c.req.param("fieldId"),
        ...(expectedVersion !== undefined ? { expectedVersion } : {}),
      });
      return sendWorkResult(c, result);
    },
  );

  app.put(
    "/api/v1/tasks/:taskId/custom-fields",
    requireSessionWithCore,
    async (c) => {
      const ws = parseWorkspaceQueryParam(c);
      if (!ws.ok) return ws.response;
      const body = await parseJsonBody<Record<string, unknown>>(c, ["expectedTaskVersion", "values"]);
      if (!body) {
        return c.json(errorBody("VALIDATION_ERROR", "error.validation"), 400);
      }
      checkCustomFieldIds(body.values);
      const actorResult = await resolveActorOrRespond(c, c.get("session"));
      if (!actorResult.ok) return actorResult.response;
      const result = await workUseCases!.setTaskCustomFieldValues({
        actor: actorResult.actor,
        workspaceId: ws.workspaceId,
        taskId: c.req.param("taskId"),
        input: body,
      });
      return sendWorkResult(c, result);
    },
  );
}
