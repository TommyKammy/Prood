import { z } from "zod";
import {
  createMcpIdentityUseCase,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  isEmailVerificationRequiredError,
  isIdentityConflictError,
  isUserDisabledError,
  type TelemetrySpanHandle,
  type WorkUseCaseResult,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  MCP_READ_SCOPE,
  MCP_REQUIRED_WHOAMI_SCOPE,
  MCP_WRITE_SCOPE,
  type ApiErrorCode,
  type ProjectViewLayoutDto,
  type ProjectViewTabFilterDto,
  type RestoreNoteRevisionRequest,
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
  TASK_DUE_FILTERS,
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
import {
  McpToolExecutionError,
  type McpOptionalCapability,
  type McpPortResult,
  type McpToolAnnotations,
  type McpToolMetadata,
  type McpToolRiskLevel,
  type McpWithheldToolMetadata,
  type ProodMcpServerDeps,
  type ProodMcpSessionAuth,
  type ProodMcpToolRegistry,
  type RegisteredMcpTool,
} from "./types.js";

interface ToolGovernanceEntry {
  readonly action: string;
  readonly resource: string;
  readonly riskLevel: McpToolRiskLevel;
  readonly maxOutputBytes: number;
  readonly maxItems?: number;
  readonly optionalCapability?: McpOptionalCapability;
}

const TOOL_GOVERNANCE: Readonly<Record<string, ToolGovernanceEntry>> = {
  "whoami": {
    "action": "read",
    "resource": "identity",
    "riskLevel": "read",
    "maxOutputBytes": 65536
  },
  "list_projects": {
    "action": "list",
    "resource": "project",
    "riskLevel": "read",
    "maxOutputBytes": 524288
  },
  "get_project": {
    "action": "read",
    "resource": "project",
    "riskLevel": "read",
    "maxOutputBytes": 131072
  },
  "list_project_views": {
    "action": "list",
    "resource": "project_view",
    "riskLevel": "read",
    "maxOutputBytes": 131072
  },
  "create_project_view": {
    "action": "create",
    "resource": "project_view",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "update_project_view": {
    "action": "update",
    "resource": "project_view",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "reorder_project_views": {
    "action": "reorder",
    "resource": "project_view",
    "riskLevel": "write",
    "maxOutputBytes": 65536,
    "maxItems": 20
  },
  "delete_project_view": {
    "action": "delete",
    "resource": "project_view",
    "riskLevel": "destructive",
    "maxOutputBytes": 65536
  },
  "list_project_sections": {
    "action": "list",
    "resource": "project_section",
    "riskLevel": "read",
    "maxOutputBytes": 131072
  },
  "create_project_section": {
    "action": "create",
    "resource": "project_section",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "update_project_section": {
    "action": "update",
    "resource": "project_section",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "reorder_project_section": {
    "action": "reorder",
    "resource": "project_section",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "delete_project_section": {
    "action": "delete",
    "resource": "project_section",
    "riskLevel": "destructive",
    "maxOutputBytes": 65536
  },
  "update_project": {
    "action": "update",
    "resource": "project",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "list_templates": {
    "action": "list",
    "resource": "template",
    "riskLevel": "read",
    "maxOutputBytes": 524288
  },
  "apply_task_template": {
    "action": "apply",
    "resource": "task_template",
    "riskLevel": "write",
    "maxOutputBytes": 262144
  },
  "apply_project_template": {
    "action": "apply",
    "resource": "project_template",
    "riskLevel": "write",
    "maxOutputBytes": 524288
  },
  "get_task_recurrence": {
    "action": "read",
    "resource": "task_recurrence",
    "riskLevel": "read",
    "maxOutputBytes": 65536
  },
  "upsert_task_recurrence": {
    "action": "update",
    "resource": "task_recurrence",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "delete_task_recurrence": {
    "action": "delete",
    "resource": "task_recurrence",
    "riskLevel": "destructive",
    "maxOutputBytes": 65536
  },
  "list_tasks": {
    "action": "list",
    "resource": "task",
    "riskLevel": "read",
    "maxOutputBytes": 1048576
  },
  "get_task": {
    "action": "read",
    "resource": "task",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "search_tasks": {
    "action": "search",
    "resource": "task",
    "riskLevel": "read",
    "maxOutputBytes": 524288,
    "maxItems": 100
  },
  "search_workspace": {
    "action": "search",
    "resource": "workspace",
    "riskLevel": "read",
    "maxOutputBytes": 524288,
    "maxItems": 100
  },
  "search_notes": {
    "action": "search",
    "resource": "note",
    "riskLevel": "read",
    "maxOutputBytes": 524288,
    "maxItems": 100
  },
  "create_task": {
    "action": "create",
    "resource": "task",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "update_task": {
    "action": "update",
    "resource": "task",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "list_task_dependencies": {
    "action": "list",
    "resource": "task_dependency",
    "riskLevel": "read",
    "maxOutputBytes": 131072
  },
  "create_task_dependency": {
    "action": "create",
    "resource": "task_dependency",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "delete_task_dependency": {
    "action": "delete",
    "resource": "task_dependency",
    "riskLevel": "destructive",
    "maxOutputBytes": 65536
  },
  "start_task": {
    "action": "start",
    "resource": "task",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "list_task_comments": {
    "action": "list",
    "resource": "task_comment",
    "riskLevel": "read",
    "maxOutputBytes": 524288
  },
  "create_task_comment": {
    "action": "create",
    "resource": "task_comment",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "update_task_comment": {
    "action": "update",
    "resource": "task_comment",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "delete_task_comment": {
    "action": "delete",
    "resource": "task_comment",
    "riskLevel": "destructive",
    "maxOutputBytes": 65536
  },
  "list_task_approvals": {
    "action": "list",
    "resource": "task_approval",
    "riskLevel": "read",
    "maxOutputBytes": 131072
  },
  "request_task_approval": {
    "action": "request",
    "resource": "task_approval",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "request_task_change_set": {
    "action": "request",
    "resource": "task_change_set",
    "riskLevel": "write",
    "maxOutputBytes": 131072,
    "maxItems": 20
  },
  "decide_task_approval": {
    "action": "decide",
    "resource": "task_approval",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "complete_task": {
    "action": "complete",
    "resource": "task",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "move_task": {
    "action": "move",
    "resource": "task",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "list_trash": {
    "action": "list",
    "resource": "trash",
    "riskLevel": "read",
    "maxOutputBytes": 524288
  },
  "restore_trash_item": {
    "action": "restore",
    "resource": "trash",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "purge_trash_item": {
    "action": "purge",
    "resource": "trash",
    "riskLevel": "destructive",
    "maxOutputBytes": 65536
  },
  "list_workspace_members": {
    "action": "list",
    "resource": "workspace_member",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "list_project_members": {
    "action": "list",
    "resource": "project_member",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "list_inbox": {
    "action": "list",
    "resource": "inbox",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "mark_inbox_read": {
    "action": "update",
    "resource": "inbox",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "list_task_activity": {
    "action": "list",
    "resource": "task_activity",
    "riskLevel": "read",
    "maxOutputBytes": 524288
  },
  "list_notes": {
    "action": "list",
    "resource": "note",
    "riskLevel": "read",
    "maxOutputBytes": 524288,
    "maxItems": 200,
    "optionalCapability": "knowledge"
  },
  "get_note": {
    "action": "read",
    "resource": "note",
    "riskLevel": "read",
    "maxOutputBytes": 1048576,
    "optionalCapability": "knowledge"
  },
  "create_note": {
    "action": "create",
    "resource": "note",
    "riskLevel": "write",
    "maxOutputBytes": 524288,
    "optionalCapability": "knowledge"
  },
  "update_note": {
    "action": "update",
    "resource": "note",
    "riskLevel": "write",
    "maxOutputBytes": 524288,
    "optionalCapability": "knowledge"
  },
  "delete_note": {
    "action": "delete",
    "resource": "note",
    "riskLevel": "destructive",
    "maxOutputBytes": 65536,
    "optionalCapability": "knowledge"
  },
  "list_note_revisions": {
    "action": "list",
    "resource": "note_revision",
    "riskLevel": "read",
    "maxOutputBytes": 524288,
    "maxItems": 200,
    "optionalCapability": "knowledge"
  },
  "restore_note_revision": {
    "action": "restore",
    "resource": "note_revision",
    "riskLevel": "write",
    "maxOutputBytes": 524288,
    "optionalCapability": "knowledge"
  },
  "list_custom_fields": {
    "action": "list",
    "resource": "custom_field",
    "riskLevel": "read",
    "maxOutputBytes": 131072
  },
  "create_custom_field": {
    "action": "create",
    "resource": "custom_field",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "update_custom_field": {
    "action": "update",
    "resource": "custom_field",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "set_task_custom_fields": {
    "action": "update",
    "resource": "task_custom_field",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "list_portfolios": {
    "action": "list",
    "resource": "portfolio",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "create_portfolio": {
    "action": "create",
    "resource": "portfolio",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "set_portfolio_projects": {
    "action": "update",
    "resource": "portfolio",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "get_portfolio_rollup": {
    "action": "read",
    "resource": "portfolio",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "get_workspace_workload": {
    "action": "read",
    "resource": "workload",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "upsert_user_capacity": {
    "action": "update",
    "resource": "user_capacity",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "list_project_cycles": {
    "action": "list",
    "resource": "project_cycle",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "create_project_cycle": {
    "action": "create",
    "resource": "project_cycle",
    "riskLevel": "write",
    "maxOutputBytes": 65536
  },
  "complete_project_cycle": {
    "action": "complete",
    "resource": "project_cycle",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "list_triage_tasks": {
    "action": "list",
    "resource": "triage_task",
    "riskLevel": "read",
    "maxOutputBytes": 524288,
    "maxItems": 200
  },
  "decide_triage_task": {
    "action": "decide",
    "resource": "triage_task",
    "riskLevel": "write",
    "maxOutputBytes": 131072
  },
  "find_similar_tasks": {
    "action": "search",
    "resource": "task",
    "riskLevel": "read",
    "maxOutputBytes": 131072,
    "maxItems": 20
  },
  "list_task_github_links": {
    "action": "list",
    "resource": "task_github_link",
    "riskLevel": "read",
    "maxOutputBytes": 131072
  },
  "get_my_profile": {
    "action": "read",
    "resource": "user_profile",
    "riskLevel": "read",
    "maxOutputBytes": 65536
  },
  "get_workspace_member_availability": {
    "action": "read",
    "resource": "workspace_member",
    "riskLevel": "read",
    "maxOutputBytes": 262144
  },
  "list_attachments": {
    "action": "list",
    "resource": "attachment",
    "riskLevel": "read",
    "maxOutputBytes": 131072,
    "optionalCapability": "attachments"
  }
};

/**
 * High-risk domain operations explicitly withheld from MCP exposure per SEC-04
 * until an agent delegation contract (ADR-036) is ratified.
 */
export const MCP_WITHHELD_TOOLS: readonly McpWithheldToolMetadata[] = [
  {
    name: "bulk_edit_tasks",
    action: "bulk_update",
    resource: "task",
    riskLevel: "write",
    reason: "Batch task mutation across up to 100 tasks stays HTTP-only pending agent delegation limits.",
    requiredAdr: "ADR-036",
  },
  {
    name: "bulk_delete_tasks",
    action: "bulk_delete",
    resource: "task",
    riskLevel: "destructive",
    reason: "Batch destructive delete stays HTTP-only pending agent delegation limits.",
    requiredAdr: "ADR-036",
  },
  {
    name: "export_project_csv",
    action: "export",
    resource: "project_tasks",
    riskLevel: "write",
    reason: "Three-stage re-authorized CSV extraction stays restricted to interactive HTTP sessions.",
    requiredAdr: "ADR-036",
  },
  {
    name: "delete_project",
    action: "delete",
    resource: "project",
    riskLevel: "destructive",
    reason: "Project-wide logical deletion stays restricted to interactive admin HTTP sessions.",
    requiredAdr: "ADR-036",
  },
  {
    name: "manage_github_webhook",
    action: "configure",
    resource: "github_webhook",
    riskLevel: "write",
    reason: "Webhook shared-secret rotation stays restricted to interactive project admins.",
    requiredAdr: "ADR-036",
  },
  {
    name: "manage_ai_settings",
    action: "configure",
    resource: "workspace_ai_settings",
    riskLevel: "write",
    reason: "Encrypted workspace AI provider keys and billing caps stay restricted to HTTP admins.",
    requiredAdr: "ADR-036",
  },
  {
    name: "manage_workspace_members",
    action: "configure",
    resource: "workspace_membership",
    riskLevel: "destructive",
    reason: "Workspace role grants, revocations, and disabling stay restricted to HTTP admins.",
    requiredAdr: "ADR-036",
  },
];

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
    dueBucket: z.array(z.enum(TASK_DUE_FILTERS)).optional(),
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
    groupBy: z.enum(["section", "status", "assignee", "due", "completion", "custom_field", "none"]).optional(),
    subGroupBy: z.enum(["none", "status", "assignee", "due", "completion", "custom_field"]).optional(),
    groupByFieldId: z.string().nullable().optional(),
    subGroupByFieldId: z.string().nullable().optional(),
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


function buildToolMetadata(input: {
  name: string;
  description: string;
  scopes: readonly string[];
  annotations: McpToolAnnotations;
}): McpToolMetadata {
  const gov = TOOL_GOVERNANCE[input.name];
  if (!gov) {
    throw new Error(`Missing MCP tool governance metadata for "${input.name}"`);
  }
  return {
    name: input.name,
    title: input.annotations.title ?? input.name,
    description: input.description,
    action: gov.action,
    resource: gov.resource,
    requiredScopes: [...input.scopes],
    riskLevel: gov.riskLevel,
    requiresApproval: false,
    maxOutputBytes: gov.maxOutputBytes,
    ...(gov.maxItems !== undefined ? { maxItems: gov.maxItems } : {}),
    ...(gov.optionalCapability !== undefined
      ? { optionalCapability: gov.optionalCapability }
      : {}),
    annotations: { ...input.annotations },
  };
}

/**
 * Shared, transport-independent Prood MCP Tool Registry backed by the official
 * `@modelcontextprotocol/sdk` transport integration.
 */
export function createProodMcpToolRegistry(
  deps: ProodMcpServerDeps,
): ProodMcpToolRegistry {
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
    ...(deps.auditBackpressure
      ? { auditBackpressure: deps.auditBackpressure }
      : {}),
  });
  const workflowApprovals =
    deps.workflowApprovals ??
    createWorkflowApprovalUseCases({
      uow: deps.uow,
      idGenerator: deps.idGenerator,
      clock: deps.clock,
      realtimeHub: deps.realtimeHub,
      ...(deps.authzEvaluator ? { authzEvaluator: deps.authzEvaluator } : {}),
      ...(deps.auditBackpressure
        ? { auditBackpressure: deps.auditBackpressure }
        : {}),
    });

  function throwMcpToolError(
    status: number,
    code: ApiErrorCode,
    messageKey: string,
    extra?: { currentVersion?: number; details?: Record<string, unknown> },
  ): never {
    throw new McpToolExecutionError(status, code, messageKey, extra);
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
      if (isIdentityConflictError(error)) {
        throwMcpToolError(403, "FORBIDDEN", "error.identityConflict");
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
        ...(result.details !== undefined ? { details: result.details } : {}),
      });
    }
    return JSON.stringify(result.data);
  }

  const tools: Array<RegisteredMcpTool<any>> = [];

  function defineTool<TArgs>(def: {
    name: string;
    description: string;
    parameters: z.ZodType<TArgs>;
    scopes: readonly string[];
    annotations: McpToolAnnotations;
    execute: (
      args: TArgs,
      sessionAuth: ProodMcpSessionAuth | undefined,
    ) => Promise<string>;
  }): void {
    const meta = buildToolMetadata({
      name: def.name,
      description: def.description,
      scopes: def.scopes,
      annotations: def.annotations,
    });
    tools.push({
      meta,
      parameters: !def.annotations.readOnlyHint && def.parameters instanceof z.ZodObject
        ? def.parameters.strict() as z.ZodType<TArgs>
        : def.parameters,
      execute: async (args, sessionAuth) => {
        const read = deps.uow.runReadOnly?.bind(deps.uow) ?? deps.uow.run.bind(deps.uow);
        const policy = await read(repos => repos.instanceSettings.mcpPolicy()).catch(() => null);
        if (policy?.enabled !== true) throwMcpToolError(403, "FORBIDDEN", "error.mcpStopped");
        if (!sessionAuth || !policy.clients.includes(sessionAuth.clientId)) {
          throwMcpToolError(403, "FORBIDDEN", "error.mcpClientDenied");
        }
        if (meta.riskLevel === "destructive" && deps.auditBackpressure) {
          const blocked =
            await deps.auditBackpressure.assertAllowed<never>(
              "mcp.destructive_tool",
            );
          if (blocked) {
            throwMcpToolError(blocked.status, blocked.code, blocked.messageKey, {
              ...(blocked.details !== undefined
                ? { details: blocked.details }
                : {}),
            });
          }
        }
        return def.execute(args, sessionAuth);
      },
    });
  }

  defineTool({
    name: "whoami",
    description:
      "Return the authenticated Prood user identity and workspace memberships for this OAuth token.",
    parameters: z.object({}),
    scopes: [MCP_REQUIRED_WHOAMI_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Who am I",
    },
    execute: async (_args, sessionAuth) => {
      // sessionAuth bound directly by registry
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
        if (isIdentityConflictError(error)) {
          throwMcpToolError(403, "FORBIDDEN", "error.identityConflict");
        }
        throw error;
      }
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
        idempotencyKey: z.string().min(1).max(128),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create project view",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
    name: "delete_project_view",
    description:
      "Delete a saved project view tab, read the view first and provide expectedVersion.",
    parameters: z.object({
      projectId: z.string().min(1),
      tabId: z.string().min(1),
      expectedVersion: z.number().int().positive().describe("Read the current record first and pass its version."),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      destructiveHint: true,
      readOnlyHint: false,
      title: "Delete project view",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
    name: "update_project",
    description:
      "Update a project's metadata (name, description, color, icon, projectStatus). Read the project first and supply its version as expectedVersion.",
    parameters: z
      .object({
        projectId: z.string().min(1),
        name: z.string().min(1).max(120).optional(),
        description: z.string().max(4000).optional(),
        color: z.enum(PROJECT_COLORS).nullable().optional(),
        icon: z.string().max(32).nullable().optional(),
        projectStatus: z.enum(PROJECT_HEALTH_STATUSES).nullable().optional(),
        expectedVersion: z.number().int().positive().describe("Required. Read the current record first and pass its version."),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Update project metadata",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      if (args.expectedVersion === undefined) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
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
          expectedVersion: args.expectedVersion,
        },
      );
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      if (!isValidEntityId("wks", args.workspaceId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      if (args.projectId !== undefined && !isValidEntityId("prj", args.projectId)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const wantKind = args.kind ?? "all";
      let taskTemplates: import("@prood/contracts").TaskTemplateDto[] = [];
      let projectTemplates: import("@prood/contracts").ProjectTemplateDto[] = [];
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

  defineTool({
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
        idempotencyKey: z.string().min(1).max(128),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Apply task template",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
    name: "upsert_task_recurrence",
    description:
      "Create or update a single-task completion-triggered recurrence rule using expectedVersion for updates. Omit only for creation.",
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
      readOnlyHint: false,
      title: "Upsert task recurrence",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
      readOnlyHint: false,
      title: "Delete task recurrence",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
    name: "create_project_section",
    description:
      "Create a project section at the end or between neighboring sections, with a required idempotencyKey.",
    parameters: z
      .object({
        projectId: z.string().min(1),
        name: z.string().min(1).max(80),
        beforeSectionId: z.string().min(1).nullable().optional(),
        afterSectionId: z.string().min(1).nullable().optional(),
        idempotencyKey: z.string().min(1).max(128),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create project section",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
    name: "reorder_project_section",
    description:
      "Reorder a project section relative to neighboring sections in the same project.",
    parameters: z
      .object({
        projectId: z.string().min(1),
        sectionId: z.string().min(1),
        beforeSectionId: z.string().min(1).nullable().optional(),
        afterSectionId: z.string().min(1).nullable().optional(),
        expectedVersion: z.number().int().min(0).describe("Read the current record first and pass its version."),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Reorder project section",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
    name: "delete_project_section",
    description:
      "Delete a project section, optionally reassigning tasks to fallbackSectionId or unsectioned (null).",
    parameters: z
      .object({
        projectId: z.string().min(1),
        sectionId: z.string().min(1),
        fallbackSectionId: z.string().min(1).nullable().optional(),
        expectedVersion: z.number().int().positive().describe("Read the current record first and pass its version."),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      destructiveHint: true,
      readOnlyHint: false,
      title: "Delete project section",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.getTask(actor, args.taskRef, {
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
    name: "create_task",
    description:
      "Idempotently create a task in a project (by prj_... ID or issue key prefix) using a caller-supplied idempotencyKey.",
    parameters: z
      .object({
        projectRef: z.string().min(1),
        title: z.string().min(1),
        idempotencyKey: z.string().min(1).max(128),
        workspaceId: z.string().optional(),
        description: z.string().max(100_000).optional(),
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
    name: "update_task",
    description:
      "Update a task's description, status, section, assignee, start date, or due date. Read the task first and supply its version as expectedVersion.",
    parameters: z
      .object({
        taskId: z.string().min(1),
        description: z.string().max(100_000).optional(),
        statusId: z.string().nullable().optional(),
        sectionId: z.string().nullable().optional(),
        assigneeId: z.string().nullable().optional(),
        startOn: z.string().nullable().optional(),
        dueOn: z.string().nullable().optional(),
        taskKind: z.enum(["task", "milestone"]).optional(),
        progress: z.number().int().min(0).max(100).optional(),
        customFields: z.record(z.string(), z.unknown()).optional(),
        expectedVersion: z.number().int().positive().describe("Required. Read the current record first and pass its version."),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Update task",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      if (args.expectedVersion === undefined) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        !isValidEntityId("tsk", args.taskId) ||
        (args.description === undefined &&
          args.statusId === undefined &&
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
        ...(args.description !== undefined
          ? { description: args.description }
          : {}),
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
        expectedVersion: args.expectedVersion,
      });
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
    name: "create_task_dependency",
    description:
      "Create a cycle-checked same-workspace dependency (blocks or blocked_by) between two tasks.",
    parameters: z.object({
      taskRef: z.string().min(1),
      targetTaskId: z.string().min(1),
      type: z.enum(["blocks", "blocked_by"]),
      idempotencyKey: z.string().min(1).max(128),
      expectedVersion: z.number().int().positive().describe("Read the current record first and pass its version."),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create task dependency",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
      destructiveHint: true,
      readOnlyHint: false,
      idempotentHint: true,
      title: "Delete task dependency",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.listTaskComments(actor, args.taskRef, {
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  defineTool({
    name: "create_task_comment",
    description:
      "Create a comment on a task. Mentions of workspace members with project read access create inbox notifications.",
    parameters: z.object({
      taskRef: z.string().min(1),
      body: z.string().min(1),
      idempotencyKey: z.string().min(1).max(128),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Create task comment",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
      destructiveHint: true,
      readOnlyHint: false,
      idempotentHint: true,
      title: "Delete task comment",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.listTaskApprovals(actor, args.taskRef, {
        ...(args.workspaceId !== undefined
          ? { workspaceId: args.workspaceId as WorkspaceId }
          : {}),
      });
      return unwrapWorkResult(result);
    },
  });

  defineTool({
    name: "request_task_approval",
    description:
      "Idempotently request approval for a normal task, optionally designating an approver with project write access.",
    parameters: z.object({
      taskRef: z.string().min(1),
      approverUserId: z.string().nullable().optional(),
      note: z.string().optional(),
      idempotencyKey: z.string().min(1).max(128),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Request task approval",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
        idempotencyKey: z.string().min(1).max(128),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      idempotentHint: true,
      title: "Request task change set",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      const agentId = actor.clientId ?? sessionAuth?.clientId ?? "mcp-agent";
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

  defineTool({
    name: "decide_task_approval",
    description:
      "Approve or reject a pending task approval. The designated approver or a workspace admin may decide. Read the approval first and supply its version as expectedVersion.",
    parameters: z.object({
      taskRef: z.string().min(1),
      approvalId: z.string().min(1),
      decision: z.enum(["approved", "rejected"]),
      note: z.string().optional(),
      expectedVersion: z.number().int().positive().describe("Required. Read the current record first and pass its version."),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Decide task approval",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      if (args.expectedVersion === undefined) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.decideTaskApproval(
        actor,
        args.taskRef,
        args.approvalId,
        {
          decision: args.decision,
          ...(args.note !== undefined ? { note: args.note } : {}),
          expectedVersion: args.expectedVersion,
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

  defineTool({
    name: "complete_task",
    description:
      "Mark a task complete by setting completedAt to the current clock time. Read the task first and supply its version as expectedVersion.",
    parameters: z.object({
      taskRef: z.string().min(1).optional(),
      taskId: z.string().min(1).optional(),
      expectedVersion: z.number().int().positive().describe("Required. Read the current record first and pass its version."),
      workspaceId: z.string().optional(),
    }),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Complete task",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      if (args.expectedVersion === undefined) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const taskRef = args.taskRef ?? args.taskId;
      if (!taskRef || (args.taskRef !== undefined && args.taskId !== undefined)) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
      const result = await workUseCases.updateTask(
        actor,
        taskRef,
        {
          completedAt: deps.clock.now().toISOString(),
          expectedVersion: args.expectedVersion,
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

  defineTool({
    name: "move_task",
    description:
      "Move a task to another project, optionally changing status. Read the task first and supply its version as expectedVersion.",
    parameters: z
      .object({
        taskRef: z.string().min(1).optional(),
        taskId: z.string().min(1).optional(),
        projectId: z.string().min(1),
        statusId: z.string().nullable().optional(),
        sectionId: z.string().nullable().optional(),
        expectedVersion: z.number().int().positive().describe("Required. Read the current record first and pass its version."),
        workspaceId: z.string().optional(),
      })
      .strict(),
    scopes: [MCP_WRITE_SCOPE],
    annotations: {
      readOnlyHint: false,
      title: "Move task",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      if (args.expectedVersion === undefined) {
        throwMcpToolError(400, "VALIDATION_ERROR", "error.validation");
      }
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
          expectedVersion: args.expectedVersion,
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

  defineTool({
    name: "list_trash",
    description:
      "List deleted tasks and notes in a workspace that the caller may currently read.",
    parameters: z.object({ workspaceId: z.string().min(1) }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List trash",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.listTrash(
        actor,
        args.workspaceId as WorkspaceId,
      );
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      const result = await workUseCases.restoreTrashItem(
        actor,
        args.workspaceId as WorkspaceId,
        args.itemType,
        args.itemId,
      );
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
      destructiveHint: true,
      readOnlyHint: false,
      title: "Purge trash item",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      const result = await workUseCases.purgeTrashItem(
        actor,
        args.workspaceId as WorkspaceId,
        args.itemType,
        args.itemId,
      );
      return unwrapWorkResult(result);
    },
  });

  defineTool({
    name: "list_workspace_members",
    description: "List members of a workspace the caller belongs to.",
    parameters: z.object({ workspaceId: z.string().min(1) }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List workspace members",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.listWorkspaceMembers(
        actor,
        args.workspaceId as WorkspaceId,
      );
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
    name: "list_inbox",
    description:
      "List the caller's inbox notifications, excluding revoked or deleted targets.",
    parameters: z.object({ workspaceId: z.string().min(1) }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "List inbox",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.listInbox(
        actor,
        args.workspaceId as WorkspaceId,
      );
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
      const result = await workUseCases.markInboxRead(
        actor,
        args.workspaceId as WorkspaceId,
        args.inboxItemId,
      );
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

    defineTool({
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
      execute: async (args, sessionAuth) => {
        const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
        const result = await knowledge.listNotes(actor, args.workspaceId, {
          ...(args.projectId !== undefined ? { projectId: args.projectId } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
        });
        return unwrapWorkResult(result);
      },
    });

    defineTool({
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
      execute: async (args, sessionAuth) => {
        const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
        const result = await knowledge.getNote(actor, args.noteId);
        return unwrapWorkResult(result);
      },
    });

    defineTool({
      name: "create_note",
      description:
        "Create a new knowledge note in a workspace or readable/writable project. Requires idempotencyKey.",
      parameters: z.object({
        workspaceId: z.string().min(1),
        projectId: z.string().min(1).nullable().optional(),
        title: z.string().max(500).optional(),
        icon: z.string().max(32).nullable().optional(),
        docJson: z.string().optional(),
        idempotencyKey: z.string().min(1).max(255),
      }),
      scopes: [MCP_WRITE_SCOPE],
      annotations: {
        readOnlyHint: false,
        title: "Create note",
      },
      execute: async (args, sessionAuth) => {
        const actor = await resolveMcpToolActor(
          sessionAuth,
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

    defineTool({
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
      execute: async (args, sessionAuth) => {
        const actor = await resolveMcpToolActor(
          sessionAuth,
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

    defineTool({
      name: "delete_note",
      description:
        "Soft-delete a knowledge note into Trash. Read the note first and supply expectedVersion.",
      parameters: z.object({
        noteId: z.string().min(1),
        expectedVersion: z.number().int().min(1).describe("Read the current record first and pass its version."),
        idempotencyKey: z.string().min(1).max(255).optional(),
      }),
      scopes: [MCP_WRITE_SCOPE],
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        title: "Delete note",
      },
      execute: async (args, sessionAuth) => {
        const actor = await resolveMcpToolActor(
          sessionAuth,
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

    defineTool({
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
      execute: async (args, sessionAuth) => {
        const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
        const result = await knowledge.listRevisions(
          actor,
          args.noteId,
          args.limit,
        );
        return unwrapWorkResult(result);
      },
    });

    defineTool({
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
      execute: async (args, sessionAuth) => {
        const actor = await resolveMcpToolActor(
          sessionAuth,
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.listPortfolios({
        actor,
        workspaceId: args.workspaceId,
      });
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
    name: "get_workspace_workload",
    description:
      "Estimate workload by due week (Sunday through Saturday). Defaults to all open work compared to one week of capacity.",
    parameters: z.object({
      workspaceId: z.string().min(1),
      portfolioId: z.string().optional(),
      period: z.enum(["all", "this_week", "next_week", "none"]).optional(),
      asOfDate: z.string().optional(),
      includeSubtasks: z.boolean().optional(),
    }),
    scopes: [MCP_READ_SCOPE],
    annotations: {
      readOnlyHint: true,
      title: "Get workspace workload",
    },
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.getWorkspaceWorkload({
        actor,
        workspaceId: args.workspaceId,
        query: {
          ...(args.period !== undefined ? { period: [args.period] } : {}),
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.listProjectCycles(actor, args.projectId);
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_WRITE_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
      const result = await workUseCases.listTaskGithubLinks(actor, args.taskRef);
      return unwrapWorkResult(result);
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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
        try {
          span?.end(result.ok ? "ok" : "error");
        } catch {
          // ignore telemetry close failure
        }
        return unwrapWorkResult(result);
      } catch (err) {
        try {
          span?.recordException(err);
          span?.end("error");
        } catch {
          // ignore telemetry close failure
        }
        throw err;
      }
    },
  });

  defineTool({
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
    execute: async (args, sessionAuth) => {
      const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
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

    defineTool({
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
      execute: async (args, sessionAuth) => {
        const actor = await resolveMcpToolActor(sessionAuth, MCP_READ_SCOPE);
        const result = await attachments.listOwnerAttachments(actor, {
          ownerType: args.ownerType,
          ownerId: args.ownerId,
        });
        return unwrapWorkResult(result);
      },
    });
  }

  const metadata = tools.map((entry) => entry.meta);
  const requiredScopes = new Map<string, readonly string[]>(
    metadata.map((entry) => [entry.name, entry.requiredScopes]),
  );

  return {
    tools,
    metadata,
    requiredScopes,
  };
}

/**
 * Complete canonical metadata catalog of all 76 Prood MCP tools (core + optional capabilities).
 */
export const MCP_TOOL_CATALOG: readonly McpToolMetadata[] = (() => {
  const noopUow = {} as unknown as import("@prood/application").UnitOfWork;
  const noopVerifier = {} as unknown as import("@prood/application").McpTokenVerifier;
  const registry = createProodMcpToolRegistry({
    resource: "http://prood.invalid/mcp",
    tokenVerifier: noopVerifier,
    uow: noopUow,
    idGenerator: { next: () => "id_stub" as never },
    clock: { now: () => new Date(0) },
    knowledgeUseCases: {} as unknown as import("./types.js").KnowledgeMcpPort,
    attachmentUseCases: {} as unknown as import("./types.js").AttachmentMcpPort,
  });
  return registry.metadata;
})();

export const MCP_TOOL_REQUIRED_SCOPES: ReadonlyMap<string, readonly string[]> =
  new Map(MCP_TOOL_CATALOG.map((entry) => [entry.name, entry.requiredScopes]));
