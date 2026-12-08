import type {
  AccessKitMismatchEntryDto,
  AccessKitMode,
  AccessKitStatusResponse,
} from "@prood/contracts";
import type { ProjectRole, UserId, WorkspaceId } from "@prood/domain";

export type AuthzEntryPoint =
  | "web"
  | "mcp"
  | "api"
  | "worker"
  | "system"
  | "sse"
  | "list"
  | "search"
  | "aggregate";

export type AuthzResourceType =
  | "project"
  | "task"
  | "section"
  | "view_tab"
  | "note"
  | "template"
  | "recurrence"
  | "audit_log";

export type AuthzAction =
  | "read"
  | "write"
  | "delete"
  | "admin"
  | "list"
  | "search"
  | "aggregate"
  | "bulk_write"
  | "export";

export interface AuthzEvaluationInput {
  entryPoint: AuthzEntryPoint;
  action: AuthzAction;
  resourceType: AuthzResourceType;
  resourceId: string;
  resourceVersion?: string;
  workspaceId: WorkspaceId;
  projectVisibility: "workspace" | "private";
  projectArchived: boolean;
  projectDeleted: boolean;
  actorUserId: UserId | null;
  actorType: "human" | "service" | "system";
  actorActive: boolean;
  workspaceRole: "admin" | "member" | "viewer" | null;
  projectMembershipRole: "admin" | "member" | "viewer" | null;
  effectiveRole: ProjectRole | null;
  accessEpoch: string;
  expectedAccessEpoch: string;
  legacyAllowed: boolean;
}

export interface AuthzEvaluationResult {
  allowed: boolean;
  mode: AccessKitMode;
  matched: boolean;
  accessKitOutcome?: "allow" | "deny" | "error";
  reasonCode?: string;
  policyRef?: {
    id: string;
    revision: number;
    digest: string;
  };
  deniedByDualEnforcement: boolean;
}

/**
 * Pure port for Shadow / Dual Enforcement authorization evaluation (Stage 5B PR 37, I3-02).
 * Implementations live in `@prood/integration-accesskit` so `@prood/application` stays free of
 * provider-specific runtime dependencies.
 */
export interface AuthorizationEvaluatorPort {
  getMode(): AccessKitMode;
  setMode?(mode: AccessKitMode): void;
  evaluate(input: AuthzEvaluationInput): AuthzEvaluationResult;
  getStatus(): Omit<AccessKitStatusResponse, "contractVersion">;
  resetStats?(): void;
  onMismatch?: (entry: AccessKitMismatchEntryDto) => void;
}
