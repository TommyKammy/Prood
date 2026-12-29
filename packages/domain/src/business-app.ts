import { normalizeTaskSourceUrl, type SourceUrlPolicy } from "./task-source.js";
import { isValidEntityId, type BusinessAppId, type ProjectId, type UserId, type WorkspaceId } from "./id.js";

export const BUSINESS_APP_OPERATIONS = ["task.create", "task.read", "task.source-state", "task.notify"] as const;
export type BusinessAppOperation = (typeof BUSINESS_APP_OPERATIONS)[number];

export interface BusinessApp {
  readonly id: BusinessAppId;
  readonly workspaceId: WorkspaceId;
  readonly displayName: string;
  readonly origin: string;
  readonly ownerId: UserId;
  readonly projectIds: readonly ProjectId[];
  readonly operations: readonly BusinessAppOperation[];
  readonly status: "active" | "suspended" | "deleted";
}

const fields = new Set(["displayName", "origin", "ownerId", "projectIds", "operations"]);

export function parseBusinessAppOrigin(value: unknown, policy?: SourceUrlPolicy): string | null {
  if (typeof value !== "string" || !/^https?:\/\/[^/?#@\\\s]+\/?$/i.test(value)) return null;
  try {
    const origin = new URL(value).origin;
    return normalizeTaskSourceUrl(value, origin, policy) ? origin : null;
  } catch {
    return null;
  }
}

function isOperation(value: unknown): value is BusinessAppOperation {
  return BUSINESS_APP_OPERATIONS.some(operation => operation === value);
}

function isProject(value: unknown): value is ProjectId {
  return typeof value === "string" && isValidEntityId("prj", value);
}

// The caller supplies server-generated identity and current, workspace-scoped permissions.
export function registerBusinessApp(input: unknown, context: {
  id: BusinessAppId;
  workspaceId: WorkspaceId;
  isAdmin: boolean;
  canManageProject: (projectId: ProjectId) => boolean;
  isMember: (ownerId: UserId) => boolean;
}): BusinessApp | null {
  const fields = parseBusinessAppRegistration(input);
  if (!fields || context.isAdmin !== true || context.isMember(fields.ownerId) !== true
    || !fields.projectIds.every(id => context.canManageProject(id) === true)) return null;
  return { ...fields, id: context.id, workspaceId: context.workspaceId, status: "active" };
}

export function parseBusinessAppRegistration(input: unknown, policy?: SourceUrlPolicy):
  Omit<BusinessApp, "id" | "workspaceId" | "status"> | null {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(key => !fields.has(key))) return null;
  const { displayName, origin, ownerId, projectIds = [], operations = [] } =
    Object.fromEntries(Object.entries(input)) as Record<string, unknown>;
  const normalized = parseBusinessAppOrigin(origin, policy);
  if (!normalized || typeof displayName !== "string" || !displayName.trim()
    || typeof ownerId !== "string" || !isValidEntityId("usr", ownerId)
    || !Array.isArray(projectIds) || !projectIds.every(isProject)
    || !Array.isArray(operations) || !operations.every(isOperation)
    || (operations.includes("task.notify") && (!operations.includes("task.read") || !normalized.startsWith("https://")))
    || new Set(projectIds).size !== projectIds.length || new Set(operations).size !== operations.length) return null;
  return {
    displayName: displayName.trim(),
    origin: normalized, ownerId, projectIds: [...projectIds], operations: [...operations],
  };
}

// Read the registration on every call. Never use grants copied into a token.
export function permitsBusinessApp(
  current: BusinessApp | null,
  request: { appId: BusinessAppId; workspaceId: WorkspaceId; projectId: ProjectId; operation: BusinessAppOperation },
): boolean {
  return current?.status === "active" && current.id === request.appId
    && current.workspaceId === request.workspaceId && current.projectIds.includes(request.projectId)
    && isOperation(request.operation) && current.operations.includes(request.operation);
}
