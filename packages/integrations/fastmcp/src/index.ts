import { FastMCP, UserError, type FastMCPSession } from "fastmcp";
import { WebStreamableHTTPServerTransport } from "fastmcp/edge";
import { z } from "zod";
import {
  createMcpIdentityUseCase,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  isEmailVerificationRequiredError,
  isUserDisabledError,
  type AuthorizationEvaluatorPort,
  type Clock,
  type IdGenerator,
  type McpHttpHandler,
  type McpTokenVerifier,
  type McpVerifiedToken,
  type RealtimeHub,
  type TelemetryPort,
  type TelemetrySpanHandle,
  type UnitOfWork,
  type WorkflowApprovalUseCases,
  type WorkUseCaseResult,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type ApiErrorCode,
  type CreateNoteRequest,
  type DeleteNoteRequest,
  type DeleteNoteResponse,
  type ListAttachmentsResponse,
  type ListNoteRevisionsResponse,
  type ListNotesResponse,
  type McpToolErrorPayload,
  type NoteResponse,
  type ProjectViewLayoutDto,
  type ProjectViewTabFilterDto,
  type RestoreNoteRevisionRequest,
  type UpdateNoteRequest,
} from "@prood/contracts";
import {
  CUSTOM_FIELD_OPTION_COLORS,
  CUSTOM_FIELD_TYPES,
  isValidEntityId,
  MAX_RECURRENCE_INTERVAL,
  MAX_RECURRENCE_OCCURRENCES,
  PROJECT_COLORS,
  PROJECT_HEALTH_STATUSES,
  RECURRENCE_END_MODES,
  RECURRENCE_FREQUENCIES,
  type AuditActorContext,
  type ProjectId,
  type ProjectTemplateId,
  type ProjectViewKind,
  type ProjectViewTabId,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type TaskTemplateId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";

const DEFAULT_SESSION_IDLE_TTL_MS = 30 * 60 * 1000;
const DEFAULT_MAX_ACTIVE_SESSIONS = 1000;
const DEFAULT_MAX_SESSIONS_PER_PRINCIPAL = 20;

export type McpPortResult<T> =
  | { ok: true; status?: number; data: T }
  | {
      ok: false;
      status: number;
      code: ApiErrorCode;
      messageKey: string;
      currentVersion?: number;
    };

export interface KnowledgeMcpPort {
  listNotes(
    actor: AuditActorContext,
    workspaceId: string,
    options?: { projectId?: string | null; limit?: number },
  ): Promise<McpPortResult<ListNotesResponse>>;
  getNote(
    actor: AuditActorContext,
    noteId: string,
  ): Promise<McpPortResult<NoteResponse>>;
  createNote(
    actor: AuditActorContext,
    workspaceId: string,
    input: CreateNoteRequest,
    idempotencyKey?: string | null,
  ): Promise<McpPortResult<NoteResponse>>;
  updateNote(
    actor: AuditActorContext,
    noteId: string,
    input: UpdateNoteRequest,
    idempotencyKey?: string | null,
  ): Promise<McpPortResult<NoteResponse>>;
  deleteNote(
    actor: AuditActorContext,
    noteId: string,
    input?: DeleteNoteRequest,
    idempotencyKey?: string | null,
  ): Promise<McpPortResult<DeleteNoteResponse>>;
  listRevisions(
    actor: AuditActorContext,
    noteId: string,
    limit?: number,
  ): Promise<McpPortResult<ListNoteRevisionsResponse>>;
  restoreRevision(
    actor: AuditActorContext,
    noteId: string,
    input: RestoreNoteRevisionRequest,
    idempotencyKey?: string | null,
  ): Promise<McpPortResult<NoteResponse>>;
}

export interface AttachmentMcpPort {
  listOwnerAttachments(
    actor: AuditActorContext,
    input: { ownerType: string; ownerId: string },
  ): Promise<McpPortResult<ListAttachmentsResponse>>;
}

export interface ProodMcpServerDeps {
  resource: string;
  tokenVerifier: McpTokenVerifier;
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock: Clock;
  realtimeHub?: RealtimeHub;
  authzEvaluator?: AuthorizationEvaluatorPort;
  knowledgeUseCases?: KnowledgeMcpPort;
  attachmentUseCases?: AttachmentMcpPort;
  workflowApprovals?: WorkflowApprovalUseCases;
  telemetry?: TelemetryPort;
  onWhoamiExecuted?: () => void;
  onAuthFailure?: (info: {
    path: string;
    reasonCode: string;
    detail?: string;
  }) => Promise<void> | void;
  sessionIdleTtlMs?: number;
  maxActiveSessions?: number;
  maxSessionsPerPrincipal?: number;
  trustedOrigins?: string[];
}

type ProodMcpSessionAuth = McpVerifiedToken & Record<string, unknown>;

interface ActiveSessionEntry {
  ownerSubject: string;
  ownerClientId: string;
  transport: WebStreamableHTTPServerTransport;
  session: FastMCPSession<ProodMcpSessionAuth>;
  lastActivityAtMs: number;
  tokenExpiresAtMs: number;
  closed: boolean;
  queue: Promise<void>;
}

const TOOL_REQUIRED_SCOPES = new Map<string, readonly string[]>([
  ["whoami", [MCP_REQUIRED_WHOAMI_SCOPE]],
  ["list_projects", [MCP_READ_SCOPE]],
  ["get_project", [MCP_READ_SCOPE]],
  ["list_project_views", [MCP_READ_SCOPE]],
  ["create_project_view", [MCP_WRITE_SCOPE]],
  ["update_project_view", [MCP_WRITE_SCOPE]],
  ["reorder_project_views", [MCP_WRITE_SCOPE]],
  ["delete_project_view", [MCP_WRITE_SCOPE]],
  ["update_project", [MCP_WRITE_SCOPE]],
  ["list_project_sections", [MCP_READ_SCOPE]],
  ["create_project_section", [MCP_WRITE_SCOPE]],
  ["update_project_section", [MCP_WRITE_SCOPE]],
  ["reorder_project_section", [MCP_WRITE_SCOPE]],
  ["delete_project_section", [MCP_WRITE_SCOPE]],
  ["list_tasks", [MCP_READ_SCOPE]],
  ["get_task", [MCP_READ_SCOPE]],
  ["search_tasks", [MCP_READ_SCOPE]],
  ["search_workspace", [MCP_READ_SCOPE]],
  ["search_notes", [MCP_READ_SCOPE]],
  ["create_task", [MCP_WRITE_SCOPE]],
  ["update_task", [MCP_WRITE_SCOPE]],
  ["start_task", [MCP_WRITE_SCOPE]],
  ["list_task_dependencies", [MCP_READ_SCOPE]],
  ["create_task_dependency", [MCP_WRITE_SCOPE]],
  ["delete_task_dependency", [MCP_WRITE_SCOPE]],
  ["list_task_comments", [MCP_READ_SCOPE]],
  ["create_task_comment", [MCP_WRITE_SCOPE]],
  ["update_task_comment", [MCP_WRITE_SCOPE]],
  ["delete_task_comment", [MCP_WRITE_SCOPE]],
  ["list_task_approvals", [MCP_READ_SCOPE]],
  ["request_task_approval", [MCP_WRITE_SCOPE]],
  ["decide_task_approval", [MCP_WRITE_SCOPE]],
  ["request_task_change_set", [MCP_WRITE_SCOPE]],
  ["complete_task", [MCP_WRITE_SCOPE]],
  ["move_task", [MCP_WRITE_SCOPE]],
  ["list_trash", [MCP_READ_SCOPE]],
  ["restore_trash_item", [MCP_WRITE_SCOPE]],
  ["purge_trash_item", [MCP_WRITE_SCOPE]],
  ["list_workspace_members", [MCP_READ_SCOPE]],
  ["list_project_members", [MCP_READ_SCOPE]],
  ["list_inbox", [MCP_READ_SCOPE]],
  ["mark_inbox_read", [MCP_WRITE_SCOPE]],
  ["list_task_activity", [MCP_READ_SCOPE]],
  ["list_notes", [MCP_READ_SCOPE]],
  ["get_note", [MCP_READ_SCOPE]],
  ["create_note", [MCP_WRITE_SCOPE]],
  ["update_note", [MCP_WRITE_SCOPE]],
  ["delete_note", [MCP_WRITE_SCOPE]],
  ["list_note_revisions", [MCP_READ_SCOPE]],
  ["restore_note_revision", [MCP_WRITE_SCOPE]],
  ["list_attachments", [MCP_READ_SCOPE]],
  ["list_templates", [MCP_READ_SCOPE]],
  ["apply_task_template", [MCP_WRITE_SCOPE]],
  ["apply_project_template", [MCP_WRITE_SCOPE]],
  ["get_task_recurrence", [MCP_READ_SCOPE]],
  ["upsert_task_recurrence", [MCP_WRITE_SCOPE]],
  ["delete_task_recurrence", [MCP_WRITE_SCOPE]],
  ["list_custom_fields", [MCP_READ_SCOPE]],
  ["create_custom_field", [MCP_WRITE_SCOPE]],
  ["update_custom_field", [MCP_WRITE_SCOPE]],
  ["set_task_custom_fields", [MCP_WRITE_SCOPE]],
  ["list_portfolios", [MCP_READ_SCOPE]],
  ["create_portfolio", [MCP_WRITE_SCOPE]],
  ["set_portfolio_projects", [MCP_WRITE_SCOPE]],
  ["get_portfolio_rollup", [MCP_READ_SCOPE]],
  ["get_workspace_workload", [MCP_READ_SCOPE]],
  ["upsert_user_capacity", [MCP_WRITE_SCOPE]],
  ["list_project_cycles", [MCP_READ_SCOPE]],
  ["create_project_cycle", [MCP_WRITE_SCOPE]],
  ["complete_project_cycle", [MCP_WRITE_SCOPE]],
  ["list_triage_tasks", [MCP_READ_SCOPE]],
  ["decide_triage_task", [MCP_WRITE_SCOPE]],
  ["find_similar_tasks", [MCP_READ_SCOPE]],
  ["list_task_github_links", [MCP_READ_SCOPE]],
  ["get_my_profile", [MCP_READ_SCOPE]],
  ["get_workspace_member_availability", [MCP_READ_SCOPE]],
]);

export const MCP_TOOL_REQUIRED_SCOPES: ReadonlyMap<string, readonly string[]> =
  TOOL_REQUIRED_SCOPES;

const PROJECT_VIEW_KIND_SCHEMA = z.enum([
  "list",
  "board",
  "timeline",
  "calendar",
  "dashboard",
  "notes",
]);

const PROJECT_VIEW_TAB_FILTER_SCHEMA = z
  .object({
    status: z.array(z.string().min(1)).optional(),
    section: z.array(z.string().min(1)).optional(),
    assignee: z.array(z.string().min(1)).optional(),
    createdBy: z.array(z.string().min(1)).optional(),
    dueBucket: z
      .array(z.enum(["overdue", "today", "next_7_days", "later", "none"]))
      .optional(),
    taskKind: z.array(z.enum(["task", "milestone"])).optional(),
    completion: z.enum(["all", "incomplete", "completed"]).optional(),
    includeSubtasks: z.boolean().optional(),
    cf: z.array(z.string().min(1)).max(10).optional(),
  })
  .strict();

const PROJECT_VIEW_COLUMN_SCHEMA = z.enum([
  "issueKey",
  "status",
  "section",
  "assignee",
  "startOn",
  "dueOn",
  "progress",
  "createdBy",
  "createdAt",
  "updatedAt",
  "completedAt",
]);

const PROJECT_VIEW_LAYOUT_SCHEMA = z
  .object({
    groupBy: z.enum(["section", "status", "assignee", "due", "none"]).optional(),
    subGroupBy: z.enum(["none", "status", "assignee", "due"]).optional(),
    sortBy: z
      .enum([
        "manual",
        "due",
        "start",
        "assignee",
        "status",
        "progress",
        "title",
        "createdAt",
        "updatedAt",
        "completedAt",
      ])
      .optional(),
    sortDir: z.enum(["asc", "desc"]).optional(),
    hiddenColumns: z.array(PROJECT_VIEW_COLUMN_SCHEMA).optional(),
    columnOrder: z.array(PROJECT_VIEW_COLUMN_SCHEMA).optional(),
    subtasksExpanded: z.boolean().optional(),
    showEmptyGroups: z.boolean().optional(),
  })
  .strict();

function sanitizeHeaderValue(value: string): string {
  return value
    .replace(/[\r\n\t\x00-\x1f\x7f]+/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "'")
    .trim();
}

function buildUnauthorizedResponse(
  status: 401 | 403,
  error: "invalid_token" | "insufficient_scope",
  description: string,
  resourceMetadataUrl: string,
  requiredScope?: string,
): Response {
  const safeDesc = sanitizeHeaderValue(description);
  const parts = [
    `Bearer resource_metadata="${sanitizeHeaderValue(resourceMetadataUrl)}"`,
    `error="${error}"`,
    `error_description="${safeDesc}"`,
  ];
  if (requiredScope) {
    parts.push(`scope="${sanitizeHeaderValue(requiredScope)}"`);
  }
  return new Response(
    JSON.stringify({
      error,
      error_description: description,
      ...(requiredScope ? { scope: requiredScope } : {}),
    }),
    {
      status,
      headers: {
        "content-type": "application/json",
        "www-authenticate": parts.join(", "),
      },
    },
  );
}

function jsonRpcErrorResponse(
  status: number,
  code: number,
  message: string,
): Response {
  return new Response(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
    {
      status,
      headers: { "content-type": "application/json" },
    },
  );
}

/**
 * Creates a FastMCP server exposing Prood tools over Web-Standard Streamable HTTP,
 * verifying Origin headers, OAuth bearer tokens, per-tool scopes, principal isolation,
 * and bounded session retention.
 */
export function createProodMcpServer(deps: ProodMcpServerDeps): McpHttpHandler {
  const identityUseCase = createMcpIdentityUseCase({
    uow: deps.uow,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
  });
  const workUseCases = createWorkUseCases({
    uow: deps.uow,
    idGenerator: deps.idGenerator,
    clock: deps.clock,
    realtimeHub: deps.realtimeHub,
    ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
  });
  const workflowApprovals =
    deps.workflowApprovals ??
    createWorkflowApprovalUseCases({
      uow: deps.uow,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      realtimeHub: deps.realtimeHub,
      ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
    });

  function throwMcpToolError(
    status: number,
    code: ApiErrorCode,
    messageKey: string,
    extra?: { currentVersion?: number },
  ): never {
    const payload: McpToolErrorPayload = {
      contractVersion: CONTRACT_VERSION,
      error: {
        code,
        status,
        messageKey,
        ...(extra?.currentVersion !== undefined
          ? { currentVersion: extra.currentVersion }
          : {}),
      },
    };
    throw new UserError(JSON.stringify(payload));
  }

  async function resolveMcpToolActor(
    sessionAuth: ProodMcpSessionAuth | undefined,
    requiredScope: string,
  ): Promise<AuditActorContext> {
    if (
      !sessionAuth ||
      !Array.isArray(sessionAuth.scopes) ||
      !sessionAuth.scopes.includes(requiredScope)
    ) {
      throw new Error(`Insufficient scope: ${requiredScope} is required`);
    }
    try {
      return await identityUseCase.resolveActor(sessionAuth);
    } catch (error) {
      if (isUserDisabledError(error)) {
        throwMcpToolError(401, "UNAUTHORIZED", "error.userDisabled");
      }
      if (isEmailVerificationRequiredError(error)) {
        throwMcpToolError(403, "FORBIDDEN", "error.emailVerificationRequired");
      }
      throw error;
    }
  }

  function unwrapWorkResult<T>(
    result: WorkUseCaseResult<T> | McpPortResult<T>,
  ): string {
    if (!result.ok) {
      throwMcpToolError(result.status, result.code, result.messageKey, {
        currentVersion: result.currentVersion,
      });
    }
    return JSON.stringify(result.data);
  }

  const sessionIdleTtlMs = Math.max(
    1,
    Math.trunc(deps.sessionIdleTtlMs ?? DEFAULT_SESSION_IDLE_TTL_MS),
  );
  const maxActiveSessions = Math.max(
    1,
    Math.trunc(deps.maxActiveSessions ?? DEFAULT_MAX_ACTIVE_SESSIONS),
  );
  const maxSessionsPerPrincipal = Math.min(
    maxActiveSessions,
    Math.max(
      1,
      Math.trunc(deps.maxSessionsPerPrincipal ?? DEFAULT_MAX_SESSIONS_PER_PRINCIPAL),
    ),
  );

  const trustedOriginSet = deps.trustedOrigins
    ? new Set(
        deps.trustedOrigins
          .map((origin) => {
            try {
              return new URL(origin).origin;
            } catch {
              return origin.replace(/\/+$/, "");
            }
          })
          .filter(Boolean),
      )
    : null;

  const resourceUrl = new URL(deps.resource);
  const resourceMetadataUrl = `${resourceUrl.origin}/.well-known/oauth-protected-resource`;

  const server = new FastMCP<ProodMcpSessionAuth>({
    name: "Prood MCP",
    version: "0.0.1",
    // Enables FastMCP's authRequired enforcement for `scopes` checks.
    authenticate: async () => undefined,
  });

  server.addTool({
    name: "whoami",
    description:
      "Return the authenticated Prood user identity and workspace memberships for this OAuth token.",
    parameters: z.object({}),
    scopes: [MCP_REQUIRED_WHOAMI_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Who am I",
    },
    execute: async (_args, context) => {
      const sessionAuth = context.session;
      if (
        !sessionAuth ||
        !Array.isArray(sessionAuth.scopes) ||
        !sessionAuth.scopes.includes(MCP_REQUIRED_WHOAMI_SCOPE)
      ) {
        throw new Error(
          `Insufficient scope: ${MCP_REQUIRED_WHOAMI_SCOPE} is required`,
        );
      }

      deps.onWhoamiExecuted?.();
      try {
        const profile = await identityUseCase.whoami(sessionAuth, deps.resource);
        return JSON.stringify(profile);
      } catch (error) {
        if (isUserDisabledError(error)) {
          throwMcpToolError(401, "UNAUTHORIZED", "error.userDisabled");
        }
        if (isEmailVerificationRequiredError(error)) {
          throwMcpToolError(403, "FORBIDDEN", "error.emailVerificationRequired");
        }
        throw error;
      }
    },
  });

  server.addTool({
    name: "list_projects",
    description:
      "List projects accessible to the authenticated user, optionally filtered by workspace ID and/or archived status.",
    parameters: z.object({
      workspaceId: z.string().optional(),
      includeArchived: z.boolean().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List projects",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listAccessibleProjects(actor, {
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
        ...(args.includeArchived !== undefined
          ? { includeArchived: args.includeArchived }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "get_project",
    description:
      "Get a project by project ID (prj_...) or issue key prefix (e.g. PRD, APP), optionally scoped by workspace ID.",
    parameters: z.object({
      projectRef: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Get project",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.getProjectByRef(
        actor,
        args.projectRef,
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_project_views",
    description: "List saved view tabs for a readable project.",
    parameters: z
      .object({
        projectId: z.string().min(1),
      })
      .strict(),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List project views",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      if (!isValidEntityId("prj", args.projectId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.listProjectViewTabs(
        actor,
        args.projectId as ProjectId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "create_project_view",
    description:
      "Create a saved project view tab with an optional list filter and default flag.",
    parameters: z
      .object({
        projectId: z.string().min(1),
        name: z.string().min(1).max(80),
        viewKind: PROJECT_VIEW_KIND_SCHEMA,
        filters: PROJECT_VIEW_TAB_FILTER_SCHEMA.optional(),
        icon: z.string().min(1).max(32).nullable().optional(),
        layout: PROJECT_VIEW_LAYOUT_SCHEMA.optional(),
        isDefault: z.boolean().optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create project view",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (!isValidEntityId("prj", args.projectId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.createProjectViewTab(
        actor,
        args.projectId as ProjectId,
        {
          name: args.name,
          viewKind: args.viewKind as ProjectViewKind,
          ...(args.filters !== undefined
            ? { filters: args.filters as ProjectViewTabFilterDto }
            : {}),
          ...(args.icon !== undefined ? { icon: args.icon } : {}),
          ...(args.layout !== undefined
            ? { layout: args.layout as ProjectViewLayoutDto }
            : {}),
          ...(args.isDefault !== undefined
            ? { isDefault: args.isDefault }
            : {}),
          ...(args.idempotencyKey !== undefined
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "update_project_view",
    description:
      "Update a saved project view tab using optimistic concurrency (expectedVersion).",
    parameters: z
      .object({
        projectId: z.string().min(1),
        tabId: z.string().min(1),
        name: z.string().min(1).max(80).optional(),
        viewKind: PROJECT_VIEW_KIND_SCHEMA.optional(),
        filters: PROJECT_VIEW_TAB_FILTER_SCHEMA.optional(),
        icon: z.string().min(1).max(32).nullable().optional(),
        layout: PROJECT_VIEW_LAYOUT_SCHEMA.optional(),
        isDefault: z.boolean().optional(),
        expectedVersion: z.number().int().positive(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Update project view",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("prj", args.projectId) ||
        !isValidEntityId("vtb", args.tabId)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.updateProjectViewTab(
        actor,
        args.projectId as ProjectId,
        args.tabId as ProjectViewTabId,
        {
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.viewKind !== undefined
            ? { viewKind: args.viewKind as ProjectViewKind }
            : {}),
          ...(args.filters !== undefined
            ? { filters: args.filters as ProjectViewTabFilterDto }
            : {}),
          ...(args.icon !== undefined ? { icon: args.icon } : {}),
          ...(args.layout !== undefined
            ? { layout: args.layout as ProjectViewLayoutDto }
            : {}),
          ...(args.isDefault !== undefined
            ? { isDefault: args.isDefault }
            : {}),
          expectedVersion: args.expectedVersion,
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "reorder_project_views",
    description:
      "Reorder all saved view tabs in a project by supplying the complete ordered tab ID list.",
    parameters: z.object({
      projectId: z.string().min(1),
      tabIds: z.array(z.string().min(1)).max(20),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Reorder project views",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("prj", args.projectId) ||
        args.tabIds.some((tabId) => !isValidEntityId("vtb", tabId))
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.reorderProjectViewTabs(
        actor,
        args.projectId as ProjectId,
        { tabIds: args.tabIds as ProjectViewTabId[] },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "delete_project_view",
    description:
      "Delete a saved project view tab, optionally guarded by expectedVersion.",
    parameters: z.object({
      projectId: z.string().min(1),
      tabId: z.string().min(1),
      expectedVersion: z.number().int().positive().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Delete project view",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("prj", args.projectId) ||
        !isValidEntityId("vtb", args.tabId)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.deleteProjectViewTab(
        actor,
        args.projectId as ProjectId,
        args.tabId as ProjectViewTabId,
        args.expectedVersion,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_project_sections",
    description: "List ordered sections for a readable project.",
    parameters: z
      .object({
        projectId: z.string().min(1),
      })
      .strict(),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List project sections",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      if (!isValidEntityId("prj", args.projectId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.listProjectSections(
        actor,
        args.projectId as ProjectId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "update_project",
    description:
      "Update a project's metadata (name, description, color, icon, projectStatus) with optional optimistic concurrency.",
    parameters: z
      .object({
        projectId: z.string().min(1),
        name: z.string().min(1).max(120).optional(),
        description: z.string().max(4000).optional(),
        color: z.enum(PROJECT_COLORS).nullable().optional(),
        icon: z.string().max(32).nullable().optional(),
        projectStatus: z.enum(PROJECT_HEALTH_STATUSES).nullable().optional(),
        expectedVersion: z.number().int().positive().optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Update project metadata",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (!isValidEntityId("prj", args.projectId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.updateProject(
        actor,
        args.projectId as ProjectId,
        {
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.description !== undefined
            ? { description: args.description }
            : {}),
          ...(args.color !== undefined ? { color: args.color } : {}),
          ...(args.icon !== undefined ? { icon: args.icon } : {}),
          ...(args.projectStatus !== undefined
            ? { projectStatus: args.projectStatus }
            : {}),
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_templates",
    description:
      "List task and/or project templates available in a workspace (optionally filtered with projectId for task templates).",
    parameters: z
      .object({
        workspaceId: z.string().min(1),
        kind: z.enum(["all", "task", "project"]).optional(),
        projectId: z.string().min(1).optional(),
      })
      .strict(),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List workspace templates",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      if (!isValidEntityId("wks", args.workspaceId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      if (args.projectId !== undefined && !isValidEntityId("prj", args.projectId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const wantKind = args.kind ?? "all";
      let taskTemplates: unknown[] = [];
      let projectTemplates: unknown[] = [];
      if (wantKind === "all" || wantKind === "task") {
        const res = await workUseCases.listTaskTemplates(
          actor,
          args.workspaceId as WorkspaceId,
          args.projectId ? { projectId: args.projectId as ProjectId } : undefined,
        );
        if (!res.ok) unwrapWorkResult(res);
        taskTemplates = res.ok ? res.data.templates : [];
      }
      if (wantKind === "all" || wantKind === "project") {
        const res = await workUseCases.listProjectTemplates(
          actor,
          args.workspaceId as WorkspaceId,
        );
        if (!res.ok) unwrapWorkResult(res);
        projectTemplates = res.ok ? res.data.templates : [];
      }
      return JSON.stringify({
        contractVersion: CONTRACT_VERSION,
        taskTemplates,
        projectTemplates,
      });
    },
  });

  server.addTool({
    name: "apply_task_template",
    description:
      "Instantiate a task (and its template subtasks) inside a project from a saved task template via shared createTask semantics.",
    parameters: z
      .object({
        projectId: z.string().min(1),
        templateId: z.string().min(1),
        title: z.string().min(1).max(500).optional(),
        sectionId: z.string().min(1).nullable().optional(),
        statusId: z.string().min(1).nullable().optional(),
        assigneeId: z.string().min(1).nullable().optional(),
        parentTaskId: z.string().min(1).nullable().optional(),
        baseDate: z.string().min(1).optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Apply task template",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("prj", args.projectId) ||
        !isValidEntityId("ttm", args.templateId)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.applyTaskTemplate(
        actor,
        args.projectId as ProjectId,
        args.templateId as TaskTemplateId,
        {
          ...(args.title !== undefined ? { title: args.title } : {}),
          ...(args.sectionId !== undefined
            ? { sectionId: args.sectionId as SectionId | null }
            : {}),
          ...(args.statusId !== undefined
            ? { statusId: args.statusId as StatusId | null }
            : {}),
          ...(args.assigneeId !== undefined
            ? { assigneeId: args.assigneeId as UserId | null }
            : {}),
          ...(args.parentTaskId !== undefined
            ? { parentTaskId: args.parentTaskId as TaskPublicId | null }
            : {}),
          ...(args.baseDate !== undefined ? { baseDate: args.baseDate } : {}),
          ...(args.idempotencyKey !== undefined
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "apply_project_template",
    description:
      "Create a new project (with statuses, sections, and tasks/subtasks) from a saved workspace project template.",
    parameters: z
      .object({
        workspaceId: z.string().min(1),
        templateId: z.string().min(1),
        name: z.string().min(1).max(120),
        description: z.string().max(4000).optional(),
        visibility: z.enum(["workspace", "private"]).optional(),
        color: z.enum(PROJECT_COLORS).nullable().optional(),
        icon: z.string().max(32).nullable().optional(),
        projectStatus: z.enum(PROJECT_HEALTH_STATUSES).nullable().optional(),
        baseDate: z.string().min(1).optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Apply project template",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("wks", args.workspaceId) ||
        !isValidEntityId("ptm", args.templateId)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.applyProjectTemplate(
        actor,
        args.workspaceId as WorkspaceId,
        args.templateId as ProjectTemplateId,
        {
          name: args.name,
          ...(args.description !== undefined
            ? { description: args.description }
            : {}),
          ...(args.visibility !== undefined
            ? { visibility: args.visibility }
            : {}),
          ...(args.color !== undefined ? { color: args.color } : {}),
          ...(args.icon !== undefined ? { icon: args.icon } : {}),
          ...(args.projectStatus !== undefined
            ? { projectStatus: args.projectStatus }
            : {}),
          ...(args.baseDate !== undefined ? { baseDate: args.baseDate } : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "get_task_recurrence",
    description:
      "Read the completion-triggered recurrence rule configured for a single task (or null if none).",
    parameters: z
      .object({
        taskRef: z.string().min(1).max(64),
        workspaceId: z.string().optional(),
      })
      .strict(),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Get task recurrence",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      if (
        args.workspaceId !== undefined &&
        !isValidEntityId("wks", args.workspaceId)
      ) {
        throwMcpToolError(404, "NOT_FOUND", "error.notFound");
      }
      const result = await workUseCases.getTaskRecurrence(
        actor,
        args.taskRef,
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "upsert_task_recurrence",
    description:
      "Create or update a single-task completion-triggered recurrence rule with optional optimistic expectedVersion.",
    parameters: z
      .object({
        taskRef: z.string().min(1).max(64),
        workspaceId: z.string().optional(),
        frequency: z.enum(RECURRENCE_FREQUENCIES),
        interval: z.number().int().min(1).max(MAX_RECURRENCE_INTERVAL).optional(),
        daysOfWeek: z.array(z.number().int().min(0).max(6)).max(7).optional(),
        dayOfMonth: z.number().int().min(1).max(31).nullable().optional(),
        endMode: z.enum(RECURRENCE_END_MODES).optional(),
        endDate: z.string().nullable().optional(),
        maxOccurrences: z
          .number()
          .int()
          .min(1)
          .max(MAX_RECURRENCE_OCCURRENCES)
          .nullable()
          .optional(),
        enabled: z.boolean().optional(),
        expectedVersion: z.number().int().min(1).optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      destructiveHint: false,
      idempotentHint: true,
      title: "Upsert task recurrence",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        args.workspaceId !== undefined &&
        !isValidEntityId("wks", args.workspaceId)
      ) {
        throwMcpToolError(404, "NOT_FOUND", "error.notFound");
      }
      const result = await workUseCases.upsertTaskRecurrence(
        actor,
        args.taskRef,
        {
          frequency: args.frequency,
          ...(args.interval !== undefined ? { interval: args.interval } : {}),
          ...(args.daysOfWeek !== undefined
            ? { daysOfWeek: args.daysOfWeek }
            : {}),
          ...(args.dayOfMonth !== undefined
            ? { dayOfMonth: args.dayOfMonth }
            : {}),
          ...(args.endMode !== undefined ? { endMode: args.endMode } : {}),
          ...(args.endDate !== undefined ? { endDate: args.endDate } : {}),
          ...(args.maxOccurrences !== undefined
            ? { maxOccurrences: args.maxOccurrences }
            : {}),
          ...(args.enabled !== undefined ? { enabled: args.enabled } : {}),
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "delete_task_recurrence",
    description:
      "Remove the single-task recurrence rule configured on a task.",
    parameters: z
      .object({
        taskRef: z.string().min(1).max(64),
        workspaceId: z.string().optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      destructiveHint: true,
      idempotentHint: true,
      title: "Delete task recurrence",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        args.workspaceId !== undefined &&
        !isValidEntityId("wks", args.workspaceId)
      ) {
        throwMcpToolError(404, "NOT_FOUND", "error.notFound");
      }
      const result = await workUseCases.deleteTaskRecurrence(
        actor,
        args.taskRef,
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "create_project_section",
    description:
      "Create a project section at the end or between neighboring sections, with an optional idempotencyKey.",
    parameters: z
      .object({
        projectId: z.string().min(1),
        name: z.string().min(1).max(80),
        beforeSectionId: z.string().min(1).nullable().optional(),
        afterSectionId: z.string().min(1).nullable().optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create project section",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (!isValidEntityId("prj", args.projectId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.createProjectSection(
        actor,
        args.projectId as ProjectId,
        {
          name: args.name,
          ...(args.beforeSectionId !== undefined
            ? { beforeSectionId: args.beforeSectionId as SectionId | null }
            : {}),
          ...(args.afterSectionId !== undefined
            ? { afterSectionId: args.afterSectionId as SectionId | null }
            : {}),
          ...(args.idempotencyKey !== undefined
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "update_project_section",
    description:
      "Rename a project section using optimistic concurrency (expectedVersion).",
    parameters: z
      .object({
        projectId: z.string().min(1),
        sectionId: z.string().min(1),
        name: z.string().min(1).max(80),
        expectedVersion: z.number().int().positive(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Update project section",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("prj", args.projectId) ||
        !isValidEntityId("sec", args.sectionId)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.updateProjectSection(
        actor,
        args.projectId as ProjectId,
        args.sectionId,
        {
          name: args.name,
          expectedVersion: args.expectedVersion,
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "reorder_project_section",
    description:
      "Reorder a project section relative to neighboring sections in the same project.",
    parameters: z
      .object({
        projectId: z.string().min(1),
        sectionId: z.string().min(1),
        beforeSectionId: z.string().min(1).nullable().optional(),
        afterSectionId: z.string().min(1).nullable().optional(),
        expectedVersion: z.number().int().positive().optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Reorder project section",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("prj", args.projectId) ||
        !isValidEntityId("sec", args.sectionId)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.reorderProjectSection(
        actor,
        args.projectId as ProjectId,
        args.sectionId,
        {
          ...(args.beforeSectionId !== undefined
            ? { beforeSectionId: args.beforeSectionId as SectionId | null }
            : {}),
          ...(args.afterSectionId !== undefined
            ? { afterSectionId: args.afterSectionId as SectionId | null }
            : {}),
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "delete_project_section",
    description:
      "Delete a project section, optionally reassigning tasks to fallbackSectionId or unsectioned (null).",
    parameters: z
      .object({
        projectId: z.string().min(1),
        sectionId: z.string().min(1),
        fallbackSectionId: z.string().min(1).nullable().optional(),
        expectedVersion: z.number().int().positive().optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Delete project section",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("prj", args.projectId) ||
        !isValidEntityId("sec", args.sectionId)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.deleteProjectSection(
        actor,
        args.projectId as ProjectId,
        args.sectionId,
        {
          ...(args.fallbackSectionId !== undefined
            ? {
                fallbackSectionId:
                  args.fallbackSectionId as SectionId | null,
              }
            : {}),
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_tasks",
    description:
      "List tasks in a project (including inherited subtasks) by project ID or issue key prefix, with optional section filter.",
    parameters: z
      .object({
        projectRef: z.string().min(1),
        workspaceId: z.string().optional(),
        section: z.union([z.string(), z.array(z.string())]).optional(),
        createdBy: z.union([z.string(), z.array(z.string())]).optional(),
        taskKind: z.union([z.string(), z.array(z.string())]).optional(),
      })
      .strict(),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List tasks",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const filterInput =
        args.section !== undefined ||
        args.createdBy !== undefined ||
        args.taskKind !== undefined
          ? {
              ...(args.section !== undefined ? { section: args.section } : {}),
              ...(args.createdBy !== undefined
                ? { createdBy: args.createdBy }
                : {}),
              ...(args.taskKind !== undefined
                ? { taskKind: args.taskKind }
                : {}),
            }
          : undefined;
      const result = await workUseCases.listProjectTasksByRef(
        actor,
        args.projectRef,
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
          ...(filterInput !== undefined ? { filter: filterInput } : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "get_task",
    description:
      "Get a task by immutable public ID (tsk_...) or issue key (current or historical, e.g. PRD-1 or APP-1).",
    parameters: z.object({
      taskRef: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Get task",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.getTask(actor, args.taskRef, {
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "search_tasks",
    description:
      "Search readable tasks by public ID, issue key, or title/description keyword across accessible workspaces or a scoped workspace/project.",
    parameters: z.object({
      query: z.string().min(1),
      workspaceId: z.string().optional(),
      projectRef: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Search tasks",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.searchTasksByRef(actor, {
        query: args.query,
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
        ...(args.projectRef !== undefined
          ? { projectRef: args.projectRef }
          : {}),
        ...(args.limit !== undefined ? { limit: args.limit } : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "search_workspace",
    description:
      "Search readable tasks and notes across a workspace by public ID, issue key, title, or body keyword. Results use deterministic exact ID > exact key > title exact/prefix/match > body ranking.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      query: z.string().min(1),
      types: z.array(z.enum(["task", "note"])).optional(),
      projectId: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Search workspace",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.searchWorkspace(
        actor,
        args.workspaceId as WorkspaceId,
        {
          query: args.query,
          ...(args.types !== undefined ? { types: args.types } : {}),
          ...(args.projectId !== undefined
            ? { projectId: args.projectId as ProjectId }
            : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "search_notes",
    description:
      "Search readable notes in a workspace by title or body keyword (knowledge page search).",
    parameters: z.object({
      workspaceId: z.string().min(1),
      query: z.string().min(1),
      projectId: z.string().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Search notes",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.searchWorkspaceNotes(
        actor,
        args.workspaceId as WorkspaceId,
        {
          query: args.query,
          ...(args.projectId !== undefined
            ? { projectId: args.projectId as ProjectId }
            : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "create_task",
    description:
      "Idempotently create a task in a project (by prj_... ID or issue key prefix) using a caller-supplied idempotencyKey.",
    parameters: z
      .object({
        projectRef: z.string().min(1),
        title: z.string().min(1),
        idempotencyKey: z.string().min(1).max(128),
        workspaceId: z.string().optional(),
        description: z.string().optional(),
        parentTaskRef: z.string().min(1).nullable().optional(),
        inheritParentProject: z.boolean().optional(),
        statusId: z.string().nullable().optional(),
        sectionId: z.string().nullable().optional(),
        assigneeId: z.string().nullable().optional(),
        startOn: z.string().nullable().optional(),
        dueOn: z.string().nullable().optional(),
        taskKind: z.enum(["task", "milestone"]).optional(),
        progress: z.number().int().min(0).max(100).optional(),
        customFields: z.record(z.string(), z.unknown()).optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create task",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.createTaskByProjectRef(
        actor,
        args.projectRef,
        {
          title: args.title,
          idempotencyKey: args.idempotencyKey,
          description: args.description,
          parentTaskRef: args.parentTaskRef,
          inheritParentProject: args.inheritParentProject,
          statusId: args.statusId as StatusId | null | undefined,
          ...(args.sectionId !== undefined
            ? { sectionId: args.sectionId as SectionId | null }
            : {}),
          assigneeId: args.assigneeId as UserId | null | undefined,
          startOn: args.startOn,
          dueOn: args.dueOn,
          ...(args.taskKind !== undefined ? { taskKind: args.taskKind } : {}),
          ...(args.progress !== undefined ? { progress: args.progress } : {}),
          ...(args.customFields !== undefined
            ? {
                customFields:
                  args.customFields as Record<
                    string,
                    import("@prood/domain").CustomFieldValue | null
                  >,
              }
            : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "update_task",
    description:
      "Update a task's status, section, assignee, start date, or due date.",
    parameters: z
      .object({
        taskId: z.string().min(1),
        statusId: z.string().nullable().optional(),
        sectionId: z.string().nullable().optional(),
        assigneeId: z.string().nullable().optional(),
        startOn: z.string().nullable().optional(),
        dueOn: z.string().nullable().optional(),
        taskKind: z.enum(["task", "milestone"]).optional(),
        progress: z.number().int().min(0).max(100).optional(),
        customFields: z.record(z.string(), z.unknown()).optional(),
        expectedVersion: z.number().int().positive().optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Update task",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      if (
        !isValidEntityId("tsk", args.taskId) ||
        (args.statusId === undefined &&
          args.sectionId === undefined &&
          args.assigneeId === undefined &&
          args.startOn === undefined &&
          args.dueOn === undefined &&
          args.taskKind === undefined &&
          args.progress === undefined &&
          args.customFields === undefined)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.updateTask(actor, args.taskId, {
        ...(args.statusId !== undefined
          ? { statusId: args.statusId as StatusId | null }
          : {}),
        ...(args.sectionId !== undefined
          ? { sectionId: args.sectionId as SectionId | null }
          : {}),
        ...(args.assigneeId !== undefined
          ? { assigneeId: args.assigneeId as UserId | null }
          : {}),
        ...(args.startOn !== undefined ? { startOn: args.startOn } : {}),
        ...(args.dueOn !== undefined ? { dueOn: args.dueOn } : {}),
        ...(args.taskKind !== undefined ? { taskKind: args.taskKind } : {}),
        ...(args.progress !== undefined ? { progress: args.progress } : {}),
        ...(args.customFields !== undefined
          ? {
              customFields:
                args.customFields as Record<
                  string,
                  import("@prood/domain").CustomFieldValue | null
                >,
            }
          : {}),
        ...(args.expectedVersion !== undefined
          ? { expectedVersion: args.expectedVersion }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_task_dependencies",
    description: "List viewer-authorized blocker and blocking dependencies for a task.",
    parameters: z.object({
      taskRef: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List task dependencies",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listTaskDependencies(
        actor,
        args.taskRef,
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "create_task_dependency",
    description:
      "Create a cycle-checked same-workspace dependency (blocks or blocked_by) between two tasks.",
    parameters: z.object({
      taskRef: z.string().min(1),
      targetTaskId: z.string().min(1),
      type: z.enum(["blocks", "blocked_by"]),
      idempotencyKey: z.string().min(1).max(128).optional(),
      expectedVersion: z.number().int().positive().optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create task dependency",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.createTaskDependency(
        actor,
        args.taskRef,
        {
          targetTaskId: args.targetTaskId as import("@prood/domain").TaskPublicId,
          type: args.type,
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
          ...(args.idempotencyKey !== undefined
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "delete_task_dependency",
    description: "Remove a dependency attached to a task.",
    parameters: z.object({
      taskRef: z.string().min(1),
      dependencyId: z.string().min(1),
      idempotencyKey: z.string().min(1).max(128).optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Delete task dependency",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.deleteTaskDependency(
        actor,
        args.taskRef,
        args.dependencyId,
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
          ...(args.idempotencyKey !== undefined
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "start_task",
    description:
      "Atomically start a task by public ID (tsk_...) or issue key (current or historical): assigns the actor if unassigned, transitions status without regressing, requires reopen=true for completed tasks, and returns the immutable Git branch name.",
    parameters: z.object({
      taskRef: z.string().min(1),
      workspaceId: z.string().optional(),
      reopen: z.boolean().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Start task",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.startTask(
        actor,
        args.taskRef,
        {
          ...(args.reopen !== undefined ? { reopen: args.reopen } : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_task_comments",
    description:
      "List viewer-authorized comments on a task by public ID or issue key.",
    parameters: z.object({
      taskRef: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List task comments",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listTaskComments(actor, args.taskRef, {
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "create_task_comment",
    description:
      "Create a comment on a task. Mentions of workspace members with project read access create inbox notifications.",
    parameters: z.object({
      taskRef: z.string().min(1),
      body: z.string().min(1),
      idempotencyKey: z.string().min(1).max(128).optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create task comment",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.createTaskComment(
        actor,
        args.taskRef,
        {
          body: args.body,
          ...(args.idempotencyKey !== undefined
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "update_task_comment",
    description:
      "Update a comment's body. Only the author or a workspace admin may update it; expectedVersion prevents lost updates.",
    parameters: z
      .object({
        taskRef: z.string().min(1),
        commentId: z.string().min(1),
        body: z.string().min(1),
        expectedVersion: z.number().int().positive(),
        workspaceId: z.string().optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Update task comment",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.updateTaskComment(
        actor,
        args.taskRef,
        args.commentId,
        { body: args.body, expectedVersion: args.expectedVersion },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "delete_task_comment",
    description:
      "Soft-delete a comment. Only the author or a workspace admin may delete it.",
    parameters: z.object({
      taskRef: z.string().min(1),
      commentId: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Delete task comment",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.deleteTaskComment(
        actor,
        args.taskRef,
        args.commentId,
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_task_approvals",
    description:
      "List normal task approvals (not portfolio/budget approvals) for a task.",
    parameters: z.object({
      taskRef: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List task approvals",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listTaskApprovals(actor, args.taskRef, {
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "request_task_approval",
    description:
      "Idempotently request approval for a normal task, optionally designating an approver with project write access.",
    parameters: z.object({
      taskRef: z.string().min(1),
      approverUserId: z.string().nullable().optional(),
      note: z.string().optional(),
      idempotencyKey: z.string().min(1).max(128).optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Request task approval",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.requestTaskApproval(
        actor,
        args.taskRef,
        {
          ...(args.approverUserId !== undefined
            ? { approverUserId: args.approverUserId as UserId | null }
            : {}),
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.idempotencyKey !== undefined
            ? { idempotencyKey: args.idempotencyKey }
            : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "request_task_change_set",
    description:
      "Request approval for an atomic change set of 1 to 20 tasks (status, assignee, or due date). All changes are held pending until approved.",
    parameters: z
      .object({
        workspaceId: z.string().min(1),
        changes: z
          .array(
            z
              .object({
                taskId: z.string().min(1),
                statusId: z.string().nullable().optional(),
                assigneeId: z.string().nullable().optional(),
                dueOn: z.string().nullable().optional(),
              })
              .strict(),
          )
          .min(1)
          .max(20),
        reason: z.string().max(2000).optional(),
        idempotencyKey: z.string().min(1).max(128).optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Request task change set",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const agentId = actor.clientId ?? context.session?.clientId ?? "mcp-agent";
      const result = await workflowApprovals.requestAgentTaskChangeSet(actor, {
        workspaceId: args.workspaceId as WorkspaceId,
        agentId,
        changes: args.changes.map((entry) => ({
          taskRef: entry.taskId,
          ...(entry.statusId !== undefined
            ? { statusId: entry.statusId as StatusId | null }
            : {}),
          ...(entry.assigneeId !== undefined
            ? { assigneeId: entry.assigneeId as UserId | null }
            : {}),
          ...(entry.dueOn !== undefined ? { dueOn: entry.dueOn } : {}),
        })),
        ...(args.reason !== undefined ? { reason: args.reason } : {}),
        ...(args.idempotencyKey !== undefined
          ? { idempotencyKey: args.idempotencyKey }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "decide_task_approval",
    description:
      "Approve or reject a pending task approval. The designated approver or a workspace admin may decide.",
    parameters: z.object({
      taskRef: z.string().min(1),
      approvalId: z.string().min(1),
      decision: z.enum(["approved", "rejected"]),
      note: z.string().optional(),
      expectedVersion: z.number().int().positive().optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Decide task approval",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.decideTaskApproval(
        actor,
        args.taskRef,
        args.approvalId,
        {
          decision: args.decision,
          ...(args.note !== undefined ? { note: args.note } : {}),
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "complete_task",
    description:
      "Mark a task complete by setting completedAt to the current clock time.",
    parameters: z.object({
      taskRef: z.string().min(1).optional(),
      taskId: z.string().min(1).optional(),
      expectedVersion: z.number().int().positive().optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Complete task",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const taskRef = args.taskRef ?? args.taskId;
      if (!taskRef || (args.taskRef !== undefined && args.taskId !== undefined)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.updateTask(
        actor,
        taskRef,
        {
          completedAt: deps.clock.now().toISOString(),
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "move_task",
    description:
      "Move a task to another project, optionally changing status with an expected version.",
    parameters: z
      .object({
        taskRef: z.string().min(1).optional(),
        taskId: z.string().min(1).optional(),
        projectId: z.string().min(1),
        statusId: z.string().nullable().optional(),
        sectionId: z.string().nullable().optional(),
        expectedVersion: z.number().int().positive().optional(),
        workspaceId: z.string().optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Move task",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const taskRef = args.taskRef ?? args.taskId;
      if (
        !taskRef ||
        (args.taskRef !== undefined && args.taskId !== undefined) ||
        !isValidEntityId("prj", args.projectId)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.moveTask(
        actor,
        taskRef,
        {
          projectId: args.projectId as ProjectId,
          ...(args.statusId !== undefined
            ? { statusId: args.statusId as StatusId | null }
            : {}),
          ...(args.sectionId !== undefined
            ? { sectionId: args.sectionId as SectionId | null }
            : {}),
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
        {
          ...(args.workspaceId !== undefined
            ? { workspaceId: args.workspaceId as WorkspaceId }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_trash",
    description:
      "List deleted tasks and notes in a workspace that the caller may currently read.",
    parameters: z.object({ workspaceId: z.string().min(1) }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List trash",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listTrash(
        actor,
        args.workspaceId as WorkspaceId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "restore_trash_item",
    description:
      "Restore a deleted task or note when the caller currently has project write access.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      itemType: z.enum(["task", "note"]),
      itemId: z.string().min(1),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Restore trash item",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.restoreTrashItem(
        actor,
        args.workspaceId as WorkspaceId,
        args.itemType,
        args.itemId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "purge_trash_item",
    description:
      "Permanently delete an already-trashed task or note. Active items are rejected with CONFLICT.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      itemType: z.enum(["task", "note"]),
      itemId: z.string().min(1),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Purge trash item",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.purgeTrashItem(
        actor,
        args.workspaceId as WorkspaceId,
        args.itemType,
        args.itemId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_workspace_members",
    description: "List members of a workspace the caller belongs to.",
    parameters: z.object({ workspaceId: z.string().min(1) }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List workspace members",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listWorkspaceMembers(
        actor,
        args.workspaceId as WorkspaceId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_project_members",
    description: "List members with access to a readable project.",
    parameters: z.object({
      projectId: z.string().min(1).optional(),
      projectRef: z.string().min(1).optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List project members",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      let projectId = args.projectId;
      if (!projectId && args.projectRef) {
        const project = await workUseCases.getProjectByRef(
          actor,
          args.projectRef,
          {
            ...(args.workspaceId !== undefined
              ? { workspaceId: args.workspaceId as WorkspaceId }
              : {}),
          },
        );
        if (!project.ok) {
          throwMcpToolError(project.status, project.code, project.messageKey, {
            currentVersion: project.currentVersion,
          });
        }
        projectId = project.data.project.id;
      }
      if (
        !projectId ||
        !isValidEntityId("prj", projectId) ||
        (args.projectId !== undefined && args.projectRef !== undefined)
      ) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.listProjectMembers(
        actor,
        projectId as ProjectId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_inbox",
    description:
      "List the caller's inbox notifications, excluding revoked or deleted targets.",
    parameters: z.object({ workspaceId: z.string().min(1) }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List inbox",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listInbox(
        actor,
        args.workspaceId as WorkspaceId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "mark_inbox_read",
    description: "Mark one of the caller's inbox items as read.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      inboxItemId: z.string().min(1),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Mark inbox item read",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.markInboxRead(
        actor,
        args.workspaceId as WorkspaceId,
        args.inboxItemId,
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_task_activity",
    description:
      "List sanitized audit activity for a task, including comments and approvals.",
    parameters: z.object({
      taskRef: z.string().min(1),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List task activity",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listTaskActivity(actor, args.taskRef, {
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  if (deps.knowledgeUseCases) {
    const knowledge = deps.knowledgeUseCases;

    server.addTool({
      name: "list_notes",
      description:
        "List active knowledge notes visible to the caller in a workspace, optionally scoped to a project or workspace root (projectId: null).",
      parameters: z.object({
        workspaceId: z.string().min(1),
        projectId: z.string().min(1).nullable().optional(),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      scopes: [MCP_READ_SCOPE],
      annotations: {
        readOnlyHint: true,
        title: "List notes",
      },
      execute: async (args, context) => {
        const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
        const result = await knowledge.listNotes(actor, args.workspaceId, {
          ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return unwrapWorkResult(result);
      },
    });

    server.addTool({
      name: "get_note",
      description:
        "Get a knowledge note with its viewer-sanitized Nobita document JSON and current version.",
      parameters: z.object({
        noteId: z.string().min(1),
      }),
      scopes: [MCP_READ_SCOPE],
      annotations: {
        readOnlyHint: true,
        title: "Get note",
      },
      execute: async (args, context) => {
        const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
        const result = await knowledge.getNote(actor, args.noteId);
        return unwrapWorkResult(result);
      },
    });

    server.addTool({
      name: "create_note",
      description:
        "Create a new knowledge note in a workspace or readable/writable project. Supports optional idempotencyKey.",
      parameters: z.object({
        workspaceId: z.string().min(1),
        projectId: z.string().min(1).nullable().optional(),
        title: z.string().max(500).optional(),
        icon: z.string().max(32).nullable().optional(),
        docJson: z.string().optional(),
        idempotencyKey: z.string().min(1).max(255).optional(),
      }),
      scopes: [MCP_WRITE_SCOPE],
      annotations: {
        readOnlyHint: false,
        title: "Create note",
      },
      execute: async (args, context) => {
        const actor = await resolveMcpToolActor(
          context.session,
          MCP_WRITE_SCOPE,
        );
        const result = await knowledge.createNote(
          actor,
          args.workspaceId,
          {
            ...(args.projectId !== undefined
              ? { projectId: args.projectId as ProjectId | null }
              : {}),
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.icon !== undefined ? { icon: args.icon } : {}),
            ...(args.docJson !== undefined ? { docJson: args.docJson } : {}),
          },
          args.idempotencyKey ?? null,
        );
        return unwrapWorkResult(result);
      },
    });

    server.addTool({
      name: "update_note",
      description:
        "Update a knowledge note using optimistic concurrency (expectedVersion). External image URLs are rejected per ADR-0004.",
      parameters: z.object({
        noteId: z.string().min(1),
        expectedVersion: z.number().int().min(1),
        title: z.string().max(500).optional(),
        icon: z.string().max(32).nullable().optional(),
        docJson: z.string().optional(),
        idempotencyKey: z.string().min(1).max(255).optional(),
      }),
      scopes: [MCP_WRITE_SCOPE],
      annotations: {
        readOnlyHint: false,
        title: "Update note",
      },
      execute: async (args, context) => {
        const actor = await resolveMcpToolActor(
          context.session,
          MCP_WRITE_SCOPE,
        );
        const result = await knowledge.updateNote(
          actor,
          args.noteId,
          {
            expectedVersion: args.expectedVersion,
            ...(args.title !== undefined ? { title: args.title } : {}),
            ...(args.icon !== undefined ? { icon: args.icon } : {}),
            ...(args.docJson !== undefined ? { docJson: args.docJson } : {}),
          },
          args.idempotencyKey ?? null,
        );
        return unwrapWorkResult(result);
      },
    });

    server.addTool({
      name: "delete_note",
      description:
        "Soft-delete a knowledge note into Trash. Supports optional expectedVersion and idempotencyKey.",
      parameters: z.object({
        noteId: z.string().min(1),
        expectedVersion: z.number().int().min(1).optional(),
        idempotencyKey: z.string().min(1).max(255).optional(),
      }),
      scopes: [MCP_WRITE_SCOPE],
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        title: "Delete note",
      },
      execute: async (args, context) => {
        const actor = await resolveMcpToolActor(
          context.session,
          MCP_WRITE_SCOPE,
        );
        const result = await knowledge.deleteNote(
          actor,
          args.noteId,
          {
            ...(args.expectedVersion !== undefined
              ? { expectedVersion: args.expectedVersion }
              : {}),
          },
          args.idempotencyKey ?? null,
        );
        return unwrapWorkResult(result);
      },
    });

    server.addTool({
      name: "list_note_revisions",
      description: "List saved revision history entries for a readable note.",
      parameters: z.object({
        noteId: z.string().min(1),
        limit: z.number().int().min(1).max(200).optional(),
      }),
      scopes: [MCP_READ_SCOPE],
      annotations: {
        readOnlyHint: true,
        title: "List note revisions",
      },
      execute: async (args, context) => {
        const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
        const result = await knowledge.listRevisions(
          actor,
          args.noteId,
          args.limit,
        );
        return unwrapWorkResult(result);
      },
    });

    server.addTool({
      name: "restore_note_revision",
      description:
        "Restore a note to a prior revision while enforcing expectedVersion optimistic concurrency.",
      parameters: z.object({
        noteId: z.string().min(1),
        revisionId: z.string().min(1),
        expectedVersion: z.number().int().min(1),
        idempotencyKey: z.string().min(1).max(255).optional(),
      }),
      scopes: [MCP_WRITE_SCOPE],
      annotations: {
        readOnlyHint: false,
        title: "Restore note revision",
      },
      execute: async (args, context) => {
        const actor = await resolveMcpToolActor(
          context.session,
          MCP_WRITE_SCOPE,
        );
        const result = await knowledge.restoreRevision(
          actor,
          args.noteId,
          {
            revisionId: args.revisionId as RestoreNoteRevisionRequest["revisionId"],
            expectedVersion: args.expectedVersion,
          },
          args.idempotencyKey ?? null,
        );
        return unwrapWorkResult(result);
      },
    });
  }

  server.addTool({
    name: "list_custom_fields",
    description:
      "List custom field definitions for a readable project (`includeDeleted=true` includes soft-deleted definitions).",
    parameters: z.object({
      projectId: z.string().min(1),
      includeDeleted: z.boolean().optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List custom fields",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listCustomFields({
        actor,
        projectId: args.projectId,
        includeDeleted: args.includeDeleted,
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "create_custom_field",
    description:
      "Create a typed custom field definition on a project (`text`, `number`, `single_select`, `multi_select`, `date`, `user`, `boolean`). Requires project admin permission.",
    parameters: z.object({
      projectId: z.string().min(1),
      name: z.string().min(1).max(80),
      description: z.string().max(400).optional(),
      fieldType: z.enum(CUSTOM_FIELD_TYPES),
      required: z.boolean().optional(),
      options: z
        .array(
          z.object({
            label: z.string().min(1).max(60),
            color: z.enum(CUSTOM_FIELD_OPTION_COLORS).optional(),
          }),
        )
        .optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Create custom field",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.createCustomField({
        actor,
        projectId: args.projectId,
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
        input: {
          name: args.name,
          ...(args.description !== undefined
            ? { description: args.description }
            : {}),
          fieldType: args.fieldType,
          ...(args.required !== undefined ? { required: args.required } : {}),
          ...(args.options !== undefined ? { options: args.options } : {}),
        },
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "update_custom_field",
    description:
      "Update a project custom field definition with optimistic concurrency (`expectedVersion`). Requires project admin permission.",
    parameters: z.object({
      projectId: z.string().min(1),
      fieldId: z.string().min(1),
      expectedVersion: z.number().int().positive(),
      name: z.string().min(1).max(80).optional(),
      description: z.string().max(400).optional(),
      required: z.boolean().optional(),
      options: z
        .array(
          z.object({
            id: z.string().optional(),
            label: z.string().min(1).max(60),
            color: z.enum(CUSTOM_FIELD_OPTION_COLORS).optional(),
            archived: z.boolean().optional(),
          }),
        )
        .optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Update custom field",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.updateCustomField({
        actor,
        projectId: args.projectId,
        fieldId: args.fieldId,
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
        input: {
          expectedVersion: args.expectedVersion,
          ...(args.name !== undefined ? { name: args.name } : {}),
          ...(args.description !== undefined
            ? { description: args.description }
            : {}),
          ...(args.required !== undefined ? { required: args.required } : {}),
          ...(args.options !== undefined ? { options: args.options } : {}),
        },
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "set_task_custom_fields",
    description:
      "Set or clear typed custom field values on a task (`values` keyed by `cfd_*` field ID; pass `null` to clear a value).",
    parameters: z.object({
      taskRef: z.string().min(1),
      values: z.record(z.string(), z.unknown()),
      expectedTaskVersion: z.number().int().positive().optional(),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Set task custom fields",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.setTaskCustomFieldValues({
        actor,
        taskId: args.taskRef,
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
        input: {
          values: args.values,
          ...(args.expectedTaskVersion !== undefined
            ? { expectedTaskVersion: args.expectedTaskVersion }
            : {}),
        },
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_portfolios",
    description:
      "List workspace portfolios with readable project IDs (never discloses inaccessible private projects).",
    parameters: z.object({
      workspaceId: z.string().min(1),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List portfolios",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listPortfolios({
        actor,
        workspaceId: args.workspaceId,
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "create_portfolio",
    description:
      "Create a workspace portfolio optionally linked to initial readable project IDs.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      name: z.string().min(1),
      description: z.string().optional(),
      color: z
        .enum(["slate", "red", "amber", "green", "blue", "indigo", "purple", "pink"])
        .optional(),
      ownerUserId: z.string().nullable().optional(),
      projectIds: z.array(z.string().min(1)).optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Create portfolio",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.createPortfolio({
        actor,
        workspaceId: args.workspaceId,
        input: {
          name: args.name,
          ...(args.description !== undefined
            ? { description: args.description }
            : {}),
          ...(args.color !== undefined ? { color: args.color } : {}),
          ...(args.ownerUserId !== undefined
            ? { ownerUserId: args.ownerUserId }
            : {}),
          ...(args.projectIds !== undefined
            ? { projectIds: args.projectIds }
            : {}),
        },
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "set_portfolio_projects",
    description:
      "Replace the ordered set of readable projects assigned to a portfolio with optimistic expectedVersion.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      portfolioId: z.string().min(1),
      expectedVersion: z.number().int().positive(),
      projectIds: z.array(z.string().min(1)),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Set portfolio projects",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.setPortfolioProjects({
        actor,
        workspaceId: args.workspaceId,
        portfolioId: args.portfolioId,
        input: {
          expectedVersion: args.expectedVersion,
          projectIds: args.projectIds,
        },
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "get_portfolio_rollup",
    description:
      "Compute multi-project portfolio summary and per-project task counts with Dashboard parity.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      portfolioId: z.string().min(1),
      asOfDate: z.string().optional(),
      includeSubtasks: z.boolean().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Get portfolio rollup",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.getPortfolioRollup({
        actor,
        workspaceId: args.workspaceId,
        portfolioId: args.portfolioId,
        query: {
          ...(args.asOfDate !== undefined ? { asOfDate: [args.asOfDate] } : {}),
          ...(args.includeSubtasks !== undefined
            ? { includeSubtasks: [String(args.includeSubtasks)] }
            : {}),
        },
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "get_workspace_workload",
    description:
      "Compute workspace or portfolio member workload, hours utilization, and overload status.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      portfolioId: z.string().optional(),
      asOfDate: z.string().optional(),
      includeSubtasks: z.boolean().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Get workspace workload",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.getWorkspaceWorkload({
        actor,
        workspaceId: args.workspaceId,
        query: {
          ...(args.portfolioId !== undefined
            ? { portfolioId: args.portfolioId }
            : {}),
          ...(args.asOfDate !== undefined ? { asOfDate: [args.asOfDate] } : {}),
          ...(args.includeSubtasks !== undefined
            ? { includeSubtasks: [String(args.includeSubtasks)] }
            : {}),
        },
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "upsert_user_capacity",
    description:
      "Update a workspace member's weekly capacity limits (tasks, hours, default hours per task).",
    parameters: z.object({
      workspaceId: z.string().min(1),
      userId: z.string().min(1),
      weeklyCapacityTasks: z.number().int().min(1).max(500),
      weeklyCapacityHours: z.number().min(1).max(168),
      defaultTaskHours: z.number().min(0.25).max(40).optional(),
      expectedVersion: z.number().int().min(0).optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Upsert user capacity",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.upsertUserCapacity({
        actor,
        workspaceId: args.workspaceId,
        targetUserId: args.userId,
        input: {
          weeklyCapacityTasks: args.weeklyCapacityTasks,
          weeklyCapacityHours: args.weeklyCapacityHours,
          ...(args.defaultTaskHours !== undefined
            ? { defaultTaskHours: args.defaultTaskHours }
            : {}),
          ...(args.expectedVersion !== undefined
            ? { expectedVersion: args.expectedVersion }
            : {}),
        },
      });
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_project_cycles",
    description:
      "List sprints/cycles for a project along with task progress metrics.",
    parameters: z.object({
      projectId: z.string().min(1),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List project cycles",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listProjectCycles(actor, args.projectId);
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "create_project_cycle",
    description:
      "Create a new sprint/cycle in a project with start/end ISO dates.",
    parameters: z.object({
      projectId: z.string().min(1),
      name: z.string().min(1).max(120),
      description: z.string().max(2000).optional(),
      startsOn: z.string().min(10).max(10),
      endsOn: z.string().min(10).max(10),
      status: z.enum(["upcoming", "active"]).optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Create project cycle",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.createProjectCycle(
        actor,
        args.projectId,
        {
          name: args.name,
          ...(args.description !== undefined
            ? { description: args.description }
            : {}),
          startsOn: args.startsOn,
          endsOn: args.endsOn,
          ...(args.status !== undefined ? { status: args.status } : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "complete_project_cycle",
    description:
      "Complete an active/upcoming cycle and optionally carry over incomplete tasks to another cycle.",
    parameters: z.object({
      projectId: z.string().min(1),
      cycleId: z.string().min(1),
      expectedVersion: z.number().int().min(1),
      carryOverCycleId: z.string().nullable().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Complete project cycle",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.completeProjectCycle(
        actor,
        args.projectId,
        args.cycleId,
        {
          expectedVersion: args.expectedVersion,
          ...(args.carryOverCycleId !== undefined
            ? { carryOverCycleId: args.carryOverCycleId as never }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_triage_tasks",
    description:
      "List incoming or snoozed triage tasks in a project along with queue counts.",
    parameters: z.object({
      projectId: z.string().min(1),
      state: z
        .enum(["pending", "snoozed", "accepted", "declined", "merged", "all"])
        .optional(),
      limit: z.number().int().min(1).max(200).optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List triage tasks",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listProjectTriageTasks(
        actor,
        args.projectId,
        {
          ...(args.state !== undefined ? { state: args.state } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "decide_triage_task",
    description:
      "Decide on a triaged task (accept, decline, snooze, merge as duplicate, or reopen).",
    parameters: z.object({
      projectId: z.string().min(1),
      taskId: z.string().min(1),
      expectedVersion: z.number().int().min(1),
      decision: z.enum(["accept", "decline", "snooze", "merge", "reopen"]),
      statusId: z.string().nullable().optional(),
      sectionId: z.string().nullable().optional(),
      assigneeId: z.string().nullable().optional(),
      cycleId: z.string().nullable().optional(),
      dueOn: z.string().nullable().optional(),
      snoozedUntil: z.string().optional(),
      duplicateOfTaskId: z.string().optional(),
      markCompleted: z.boolean().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Decide triage task",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_WRITE_SCOPE);
      const result = await workUseCases.decideTriageTask(
        actor,
        args.projectId,
        args.taskId,
        {
          expectedVersion: args.expectedVersion,
          decision: args.decision,
          ...(args.statusId !== undefined ? { statusId: args.statusId as never } : {}),
          ...(args.sectionId !== undefined ? { sectionId: args.sectionId as never } : {}),
          ...(args.assigneeId !== undefined ? { assigneeId: args.assigneeId as never } : {}),
          ...(args.cycleId !== undefined ? { cycleId: args.cycleId as never } : {}),
          ...(args.dueOn !== undefined ? { dueOn: args.dueOn } : {}),
          ...(args.snoozedUntil !== undefined ? { snoozedUntil: args.snoozedUntil } : {}),
          ...(args.duplicateOfTaskId !== undefined
            ? { duplicateOfTaskId: args.duplicateOfTaskId as never }
            : {}),
          ...(args.markCompleted !== undefined
            ? { markCompleted: args.markCompleted }
            : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "find_similar_tasks",
    description:
      "Find lexically similar tasks within a project or readable workspace projects for duplicate detection.",
    parameters: z.object({
      taskRef: z.string().min(1),
      scope: z.enum(["project", "workspace"]).optional(),
      limit: z.number().int().min(1).max(20).optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Find similar tasks",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.findSimilarTasksForTask(
        actor,
        args.taskRef,
        {
          ...(args.scope !== undefined ? { scope: args.scope } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        },
      );
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "list_task_github_links",
    description:
      "List GitHub pull requests and issues linked to a task via webhook deliveries.",
    parameters: z.object({
      taskRef: z.string().min(1),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List task GitHub links",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      const result = await workUseCases.listTaskGithubLinks(actor, args.taskRef);
      return unwrapWorkResult(result);
    },
  });

  server.addTool({
    name: "get_my_profile",
    description:
      "Read the caller's profile metadata and current Out-of-Office status.",
    parameters: z.object({
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Get my profile",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      let span: TelemetrySpanHandle | undefined;
      try {
        span = deps.telemetry?.startSpan({
          name: "mcp.tool.get_my_profile",
          kind: "server",
          attributes: { "prood.channel": "mcp" },
        });
      } catch {
        span = undefined;
      }
      try {
        const result = await workUseCases.getMyProfile(
          actor,
          args.workspaceId as WorkspaceId | undefined,
        );
        span?.end(result.ok ? "ok" : "error");
        return unwrapWorkResult(result);
      } catch (err) {
        span?.recordException(err);
        span?.end("error");
        throw err;
      }
    },
  });

  server.addTool({
    name: "get_workspace_member_availability",
    description:
      "Inspect workspace member Out-of-Office availability and active H2-P1 approval delegation state within the workspace.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      userId: z.string().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Get workspace member availability",
    },
    execute: async (args, context) => {
      const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
      if (args.userId !== undefined && !isValidEntityId("usr", args.userId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.listWorkspaceMembers(
        actor,
        args.workspaceId as WorkspaceId,
      );
      if (!result.ok) {
        throwMcpToolError(result.status, result.code, result.messageKey, {
          currentVersion: result.currentVersion,
        });
      }
      const data = result.data;
      const filtered = args.userId
        ? data.members.filter((m) => m.userId === args.userId)
        : data.members;
      return JSON.stringify({
        contractVersion: CONTRACT_VERSION,
        workspaceId: data.workspaceId,
        members: filtered.map((m) => ({
          userId: m.userId,
          displayName: m.displayName,
          title: m.title ?? null,
          department: m.department ?? null,
          timezone: m.timezone ?? null,
          avatarColor: m.avatarColor ?? null,
          outOfOffice: m.outOfOffice ?? null,
        })),
      });
    },
  });
  if (deps.attachmentUseCases) {
    const attachments = deps.attachmentUseCases;

    server.addTool({
      name: "list_attachments",
      description:
        "List ready attachment metadata for a readable task or note (never returns presigned storage URLs).",
      parameters: z.object({
        ownerType: z.enum(["task", "note"]),
        ownerId: z.string().min(1),
      }),
      scopes: [MCP_READ_SCOPE],
      annotations: {
        readOnlyHint: true,
        title: "List attachments",
      },
      execute: async (args, context) => {
        const actor = await resolveMcpToolActor(context.session, MCP_READ_SCOPE);
        const result = await attachments.listOwnerAttachments(actor, {
          ownerType: args.ownerType,
          ownerId: args.ownerId,
        });
        return unwrapWorkResult(result);
      },
    });
  }

  const activeSessions = new Map<string, ActiveSessionEntry>();

  async function closeSessionEntry(entry: ActiveSessionEntry): Promise<void> {
    if (entry.closed) {
      return;
    }
    entry.closed = true;
    await Promise.allSettled([entry.session.close(), entry.transport.close()]);
  }

  function collectExpiredEvictions(nowMs: number): ActiveSessionEntry[] {
    const evicted: ActiveSessionEntry[] = [];
    for (const [sid, entry] of activeSessions) {
      const idleExpired = nowMs - entry.lastActivityAtMs >= sessionIdleTtlMs;
      const tokenExpired =
        entry.tokenExpiresAtMs > 0 && nowMs >= entry.tokenExpiresAtMs;
      if (idleExpired || tokenExpired) {
        activeSessions.delete(sid);
        evicted.push(entry);
      }
    }
    return evicted;
  }

  function collectCapacityEvictions(
    nowMs: number,
    ownerSubject: string,
    ownerClientId: string,
  ): ActiveSessionEntry[] {
    const evicted = collectExpiredEvictions(nowMs);

    const principalEntries: Array<[string, ActiveSessionEntry]> = [];
    for (const [sid, entry] of activeSessions) {
      if (
        entry.ownerSubject === ownerSubject &&
        entry.ownerClientId === ownerClientId
      ) {
        principalEntries.push([sid, entry]);
      }
    }
    const maxAllowedForPrincipal = Math.max(0, maxSessionsPerPrincipal - 1);
    while (principalEntries.length > maxAllowedForPrincipal) {
      const oldest = principalEntries.shift();
      if (!oldest) {
        break;
      }
      activeSessions.delete(oldest[0]);
      evicted.push(oldest[1]);
    }

    const maxAllowedGlobal = Math.max(0, maxActiveSessions - 1);
    while (activeSessions.size > maxAllowedGlobal) {
      const oldest = activeSessions.entries().next().value;
      if (!oldest) {
        break;
      }
      activeSessions.delete(oldest[0]);
      evicted.push(oldest[1]);
    }
    return evicted;
  }

  async function evictExpiredSessions(nowMs: number): Promise<void> {
    const evicted = collectExpiredEvictions(nowMs);
    if (evicted.length > 0) {
      await Promise.allSettled(evicted.map(closeSessionEntry));
    }
  }

  function touchSession(
    sessionId: string,
    entry: ActiveSessionEntry,
    nowMs: number,
    token: McpVerifiedToken,
  ): void {
    entry.lastActivityAtMs = nowMs;
    entry.tokenExpiresAtMs = token.expiresAt > 0 ? token.expiresAt * 1000 : 0;
    activeSessions.delete(sessionId);
    activeSessions.set(sessionId, entry);
  }

  function checkTokenScopes(
    parsedBody: unknown,
    tokenScopes: readonly string[],
  ): Response | null {
    const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    for (const msg of messages) {
      if (!msg || typeof msg !== "object") {
        continue;
      }
      const record = msg as { method?: unknown; params?: { name?: unknown } };
      if (record.method === "tools/call" && typeof record.params?.name === "string") {
        const required = TOOL_REQUIRED_SCOPES.get(record.params.name);
        if (required && required.length > 0) {
          const missing = required.filter((scope) => !tokenScopes.includes(scope));
          if (missing.length > 0) {
            const requiredScope = missing.join(" ");
            return buildUnauthorizedResponse(
              403,
              "insufficient_scope",
              `Insufficient scope: ${requiredScope} required`,
              resourceMetadataUrl,
              requiredScope,
            );
          }
        }
      }
    }
    return null;
  }

  function checkSessionScopes(
    session: FastMCPSession<ProodMcpSessionAuth>,
    parsedBody: unknown,
  ): Response | null {
    const messages = Array.isArray(parsedBody) ? parsedBody : [parsedBody];
    for (const msg of messages) {
      const challenge = session.scopeChallengeFor(msg);
      if (challenge) {
        const requiredScope = challenge.scopes.join(" ");
        return buildUnauthorizedResponse(
          403,
          "insufficient_scope",
          challenge.description || `Missing required scope: ${requiredScope}`,
          resourceMetadataUrl,
          requiredScope,
        );
      }
    }
    return null;
  }

  function enqueueSessionWork<T>(
    entry: ActiveSessionEntry,
    work: () => Promise<T>,
  ): Promise<T> {
    const next = entry.queue.then(work, work);
    entry.queue = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  return {
    async handleRequest(request: Request): Promise<Response> {
      const requestPath = (() => {
        try {
          return new URL(request.url).pathname;
        } catch {
          return "/mcp";
        }
      })();
      const notifyAuthFailure = async (
        reasonCode: string,
        detail?: string,
      ): Promise<void> => {
        if (!deps.onAuthFailure) {
          return;
        }
        try {
          await deps.onAuthFailure({ path: requestPath, reasonCode, detail });
        } catch {
          // Preserve HTTP auth response if audit recording fails
        }
      };

      const originHeader = request.headers.get("origin");
      if (originHeader && trustedOriginSet && trustedOriginSet.size > 0) {
        let normalizedOrigin = originHeader;
        try {
          normalizedOrigin = new URL(originHeader).origin;
        } catch {
          await notifyAuthFailure("INVALID_ORIGIN", "Malformed Origin header");
          return jsonRpcErrorResponse(403, -32003, "Invalid Origin header");
        }
        if (!trustedOriginSet.has(normalizedOrigin)) {
          await notifyAuthFailure("ORIGIN_NOT_ALLOWED", normalizedOrigin);
          return jsonRpcErrorResponse(403, -32003, "Origin not allowed");
        }
      }

      const nowMs = deps.clock.now().getTime();
      await evictExpiredSessions(nowMs);

      const authResult = await deps.tokenVerifier.verifyBearerToken(
        request.headers,
      );
      if (!authResult.ok) {
        await notifyAuthFailure(
          authResult.error.toUpperCase(),
          authResult.description,
        );
        return buildUnauthorizedResponse(
          authResult.status,
          authResult.error,
          authResult.description,
          resourceMetadataUrl,
          authResult.requiredScope,
        );
      }

      const sessionAuth: ProodMcpSessionAuth = {
        ...authResult.token,
      };
      const sessionId = request.headers.get("mcp-session-id");

      if (request.method === "POST") {
        let parsedBody: unknown;
        try {
          const text = await request.text();
          parsedBody = text ? JSON.parse(text) : undefined;
        } catch {
          return jsonRpcErrorResponse(400, -32700, "Parse error");
        }

        if (sessionId) {
          const existing = activeSessions.get(sessionId);
          if (!existing || existing.closed) {
            return jsonRpcErrorResponse(404, -32001, "Session not found");
          }
          if (
            existing.ownerSubject !== authResult.token.subject ||
            existing.ownerClientId !== authResult.token.clientId
          ) {
            await notifyAuthFailure(
              "SESSION_PRINCIPAL_MISMATCH",
              "Session belongs to a different principal",
            );
            return jsonRpcErrorResponse(
              403,
              -32003,
              "Session belongs to a different principal",
            );
          }
          const earlyScopeError = checkTokenScopes(
            parsedBody,
            authResult.token.scopes,
          );
          if (earlyScopeError) {
            await notifyAuthFailure("INSUFFICIENT_SCOPE", "Missing tool scope");
            return earlyScopeError;
          }

          return enqueueSessionWork(existing, async () => {
            if (existing.closed || activeSessions.get(sessionId) !== existing) {
              return jsonRpcErrorResponse(404, -32001, "Session not found");
            }
            const reqNowMs = deps.clock.now().getTime();
            touchSession(sessionId, existing, reqNowMs, authResult.token);
            existing.session.updateAuth(sessionAuth);
            const scopeError = checkSessionScopes(existing.session, parsedBody);
            if (scopeError) {
              await notifyAuthFailure("INSUFFICIENT_SCOPE", "Missing tool scope");
              return scopeError;
            }
            return existing.transport.handleRequest(request, parsedBody);
          });
        }

        let connectedSession: FastMCPSession<ProodMcpSessionAuth> | undefined;
        let initializedSessionId: string | undefined;
        const pendingEvictionCloses: Promise<void>[] = [];
        const transport = new WebStreamableHTTPServerTransport({
          sessionIdGenerator: () => globalThis.crypto.randomUUID(),
          enableJsonResponse: true,
          onsessioninitialized: (newSessionId) => {
            initializedSessionId = newSessionId;
            const callbackNowMs = deps.clock.now().getTime();
            const overflow = collectCapacityEvictions(
              callbackNowMs,
              authResult.token.subject,
              authResult.token.clientId,
            );
            for (const entry of overflow) {
              pendingEvictionCloses.push(closeSessionEntry(entry));
            }
            if (connectedSession) {
              activeSessions.set(newSessionId, {
                ownerSubject: authResult.token.subject,
                ownerClientId: authResult.token.clientId,
                transport,
                session: connectedSession,
                lastActivityAtMs: callbackNowMs,
                tokenExpiresAtMs:
                  authResult.token.expiresAt > 0
                    ? authResult.token.expiresAt * 1000
                    : 0,
                closed: false,
                queue: Promise.resolve(),
              });
            }
          },
          onsessionclosed: (closedSessionId) => {
            const entry = activeSessions.get(closedSessionId);
            activeSessions.delete(closedSessionId);
            if (entry) {
              pendingEvictionCloses.push(closeSessionEntry(entry));
            }
          },
        });

        connectedSession = await server.connect(transport, sessionAuth);
        const scopeError = checkSessionScopes(connectedSession, parsedBody);
        if (scopeError) {
          await notifyAuthFailure("INSUFFICIENT_SCOPE", "Missing tool scope");
          await Promise.allSettled([connectedSession.close(), transport.close()]);
          return scopeError;
        }
        try {
          return await transport.handleRequest(request, parsedBody);
        } finally {
          if (pendingEvictionCloses.length > 0) {
            await Promise.allSettled(pendingEvictionCloses);
          }
          if (!initializedSessionId) {
            await Promise.allSettled([connectedSession.close(), transport.close()]);
          }
        }
      }

      if (!sessionId) {
        return jsonRpcErrorResponse(400, -32000, "Missing mcp-session-id header");
      }

      const existing = activeSessions.get(sessionId);
      if (!existing || existing.closed) {
        return jsonRpcErrorResponse(404, -32001, "Session not found");
      }
      if (
        existing.ownerSubject !== authResult.token.subject ||
        existing.ownerClientId !== authResult.token.clientId
      ) {
        await notifyAuthFailure(
          "SESSION_PRINCIPAL_MISMATCH",
          "Session belongs to a different principal",
        );
        return jsonRpcErrorResponse(
          403,
          -32003,
          "Session belongs to a different principal",
        );
      }

      touchSession(sessionId, existing, nowMs, authResult.token);
      existing.session.updateAuth(sessionAuth);
      const response = await existing.transport.handleRequest(request);
      if (request.method === "DELETE") {
        activeSessions.delete(sessionId);
        await closeSessionEntry(existing);
      }
      return response;
    },

    async close(): Promise<void> {
      const entries = Array.from(activeSessions.values());
      activeSessions.clear();
      if (entries.length > 0) {
        await Promise.allSettled(entries.map(closeSessionEntry));
      }
    },
  };
}
