import { SYSTEM_ENTRY_AUDIT_GROUP_ID } from "./mapping.js";

export type AuditViewerRole =
  | "workspace_admin"
  | "project_admin"
  | "instance_admin";

export interface ResolveAuthorizedAuditGroupsInput {
  role: AuditViewerRole;
  workspaceId?: string;
  projectIds?: readonly string[];
  includeSystemEntry?: boolean;
}

export interface AuthorizedAuditGroups {
  allowedGroupIds: string[];
  allowedWorkspacePrefix?: string;
}

export interface AuditGroupScope {
  allowedGroupIds?: readonly string[];
  allowedWorkspacePrefix?: string;
}

function nonEmpty(value: string | undefined): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

/**
 * Normalizes a workspace group prefix so that `ws:abc` cannot accidentally
 * authorize `ws:abcd`. Only workspace group prefixes are accepted; system or
 * arbitrary group prefixes are ignored (fail closed).
 */
export function normalizeAuditGroupPrefix(
  prefix: string | undefined,
): string | null {
  const trimmed = nonEmpty(prefix);
  if (!trimmed || !trimmed.startsWith("ws:")) {
    return null;
  }
  // Accept a documented wildcard spelling such as `ws:<id>:prj:*` as well as
  // the storage prefix `ws:<id>:prj:`.
  const withoutWildcard = trimmed.endsWith("*")
    ? trimmed.slice(0, -1)
    : trimmed;
  return withoutWildcard.endsWith(":")
    ? withoutWildcard
    : `${withoutWildcard}:`;
}

/**
 * Derives the Retraced Viewer/Publisher group scope for a Prood role.
 *
 * - workspace admins see the workspace group plus every project group in that
 *   workspace (`ws:<workspaceId>:prj:*`), but never `sys:entry` or another
 *   workspace.
 * - project admins see only the exact project groups they administer.
 * - instance admins may query all workspace groups (`ws:*`); system entry
 *   events remain opt-in because they contain no workspace owner.
 */
export function resolveAuthorizedAuditGroups(
  input: ResolveAuthorizedAuditGroupsInput,
): AuthorizedAuditGroups {
  const allowedGroupIds: string[] = [];

  switch (input.role) {
    case "workspace_admin": {
      const workspaceId = nonEmpty(input.workspaceId);
      if (!workspaceId) {
        throw new Error(
          "workspaceId is required to resolve workspace_admin audit groups",
        );
      }
      // `sys:entry` contains tenantless entry failures that may belong to other
      // workspaces; never expose it to workspace admins even if requested.
      allowedGroupIds.push(`ws:${workspaceId}`);
      return {
        allowedGroupIds,
        allowedWorkspacePrefix: `ws:${workspaceId}:prj:`,
      };
    }
    case "project_admin": {
      const workspaceId = nonEmpty(input.workspaceId);
      if (!workspaceId) {
        throw new Error(
          "workspaceId is required to resolve project_admin audit groups",
        );
      }
      const seen = new Set<string>();
      for (const projectId of input.projectIds ?? []) {
        const normalized = nonEmpty(projectId);
        if (!normalized) {
          continue;
        }
        const groupId = `ws:${workspaceId}:prj:${normalized}`;
        if (!seen.has(groupId)) {
          seen.add(groupId);
          allowedGroupIds.push(groupId);
        }
      }
      // Deliberately no prefix and never `sys:entry`: a project admin must only
      // see the exact project groups they administer.
      return { allowedGroupIds };
    }
    case "instance_admin": {
      if (input.includeSystemEntry) {
        allowedGroupIds.push(SYSTEM_ENTRY_AUDIT_GROUP_ID);
      }
      return {
        allowedGroupIds,
        allowedWorkspacePrefix: "ws:",
      };
    }
    default: {
      const exhaustive: never = input.role;
      throw new Error(`Unsupported audit viewer role: ${String(exhaustive)}`);
    }
  }
}

/**
 * Strict allow-list check used after a Publisher GraphQL response arrives.
 * `sys:entry` is only visible when it is explicitly present in
 * `allowedGroupIds` (instance admin opt-in).
 */
export function isAuditGroupAuthorized(
  groupId: string | null | undefined,
  scope: AuditGroupScope,
): boolean {
  const normalizedGroupId = nonEmpty(groupId ?? undefined);
  if (!normalizedGroupId) {
    return false;
  }

  for (const allowed of scope.allowedGroupIds ?? []) {
    if (nonEmpty(allowed) === normalizedGroupId) {
      return true;
    }
  }

  const prefix = normalizeAuditGroupPrefix(scope.allowedWorkspacePrefix);
  if (prefix === null) {
    return false;
  }
  // A workspace prefix (`ws:<id>:`) also covers the workspace group itself.
  // A project-only prefix (`ws:<id>:prj:`) must not widen to the workspace
  // group or to a malformed `ws:<id>:prj` id.
  const workspaceGroup = prefix.endsWith(":prj:")
    ? null
    : prefix.slice(0, -1);
  return (
    (workspaceGroup !== null && normalizedGroupId === workspaceGroup) ||
    (normalizedGroupId.length > prefix.length &&
      normalizedGroupId.startsWith(prefix))
  );
}
