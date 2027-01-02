import { businessWriteTransaction, runBusinessAppWrite, type BusinessAppRequest, type BusinessAppHandler } from "../business-app-operations.js";
import { exchangeBusinessAppSecret, newBusinessAppSecret } from "../business-app-auth.js";
import { isTimestamp, isMembershipVersion, nextTimestamp, membershipVersion } from "./display-version.js";
import { isCustomFieldOptionColor, MAX_CUSTOM_FIELDS_PER_PROJECT, MAX_CUSTOM_FIELD_OPTIONS, MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH } from "@prood/domain";
import {
  CONTRACT_VERSION,
  type AccessKitStatusResponse,
  type AcceptInvitationRequest,
  type AcceptInvitationResponse,
  type AddWorkspaceMemberRequest,
  type AuthUserSummary,
  type BootstrapAdminRequest,
  type BootstrapAdminResponse,
  type BootstrapStatusResponse,
  type CompletePasswordResetRequest,
  type CompletePasswordResetResponse,
  type CreateProjectStatusRequest,
  type CreateProjectStatusResponse,
  type CreateWorkspaceInvitationRequest,
  type CreateWorkspaceInvitationResponse,
  type CreateWorkspaceRequest,
  type CreateWorkspaceResponse,
  type InstanceSignupPolicyResponse,
  type IssueBootstrapTokenRequest,
  type IssueBootstrapTokenResponse,
  type IssuePasswordResetTokenRequest,
  type IssuePasswordResetTokenResponse,
  type ProjectMemberDto,
  type ProjectMemberListResponse,
  type ProjectMemberResponse,
  type RemoveProjectMemberResponse,
  type RemoveWorkspaceMemberResponse,
  type RevokeWorkspaceInvitationResponse,
  type UpdateInstanceSignupPolicyRequest,
  type UpdateProjectLeadRequest,
  type UpdateProjectLeadResponse,
  type UpdateProjectMemberRoleRequest,
  type UpdateUserDisabledResponse,
  type UpdateWorkspaceMemberRoleRequest,
  type UpsertProjectMemberRequest,
  type WorkspaceInvitationDto,
  type WorkspaceInvitationListResponse,
  type WorkspaceMemberDto,
  type WorkspaceMemberListResponse,
  type WorkspaceMemberResponse,
} from "@prood/contracts";
import {
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  DEFAULT_LOCALE,
  DEFAULT_WORKSPACE_TIMEZONE,
  extractEmailDomain,
  allowsLocalSourceHttp, parseBusinessAppOrigin, parseBusinessAppRegistration,
  isValidEntityId,
  isValidIanaTimezone,
  isValidProjectRole,
  isValidSignupMode,
  isValidStatusCategory,
  isValidWorkspaceRole,
  normalizeEmail,
  normalizeSignupDomain,
  normalizeWorkspaceSlug,
  OUTBOX_SCHEMA_VERSION,
  resolveEffectiveProjectRole,
  type ApprovalDelegationId,
  type AuditActorContext,
  type BootstrapTokenId,
  type InvitationId,
  type PasswordResetTokenId,
  type ProjectId,
  type ProjectRole,
  type SignupMode,
  type StatusCategory,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import type {
  AuthCredentialIdentity,
  AuthCredentialUserInput,
  AuthPort,
  AuthUserTarget,
} from "../auth.js";
import type {
  ProjectRecord,
  BusinessAppRecord,
  TransactionRepositories,
  UserRecord,
  WorkspaceInvitationRecord,
  WorkspaceMembershipRecord,
} from "../persistence.js";
import { resolveActorProjectContext, resolveActorProjectRole } from "../work-helpers.js";
import { clearInvalidProjectLeadInTx, type Reports } from "./planning.js";
import { toUserOutOfOfficeDto } from "./profile-use-cases.js";
import {
  fail,
  isPlainObject,
  RollbackWorkResultError,
  runWorkTx,
  toStatusDto,
  toWorkspaceSettingsDto,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

async function advanceUserTokensValidAfter(
  repos: TransactionRepositories,
  userId: UserId,
  prevTokensValidAfter: string | null | undefined,
  nowIso: string,
): Promise<void> {
  const existingMs = prevTokensValidAfter ? Date.parse(prevTokensValidAfter) : NaN;
  const nextIso = new Date(
    Math.max(
      Date.parse(nowIso),
      Number.isFinite(existingMs) ? existingMs + 1 : 0,
    ),
  ).toISOString();
  if (repos.users.advanceTokensValidAfter) {
    await repos.users.advanceTokensValidAfter(userId, nextIso, nowIso);
    return;
  }
  await repos.users.setTokensValidAfter(userId, nextIso, nowIso);
}

const DEFAULT_BOOTSTRAP_TTL_MINUTES = 15;
const MAX_BOOTSTRAP_TTL_MINUTES = 60;
const DEFAULT_INVITATION_TTL_HOURS = 24;
const MAX_INVITATION_TTL_HOURS = 7 * 24;
const DEFAULT_PASSWORD_RESET_TTL_MINUTES = 30;
const MAX_PASSWORD_RESET_TTL_MINUTES = 24 * 60;
const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 128;
const MAX_NAME_LENGTH = 200;
const MAX_EMAIL_LENGTH = 254;
const BASE64_URL_ALPHABET =
  "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

const SYSTEM_ACTOR: AuditActorContext = {
  userId: null,
  actorType: "system",
  channel: "system",
};

const ANONYMOUS_ACTOR: AuditActorContext = {
  userId: null,
  actorType: "anonymous",
  channel: "web",
};

export type SignUpDecision =
  | {
      allowed: true;
      reason: "domain" | "invitation";
      invitationId?: InvitationId;
    }
  | {
      allowed: false;
      reason:
        | "invalid_email"
        | "user_disabled"
        | "invite_required"
        | "domain_not_allowed";
    };

function ok<T>(data: T): WorkUseCaseResult<T> {
  return { ok: true, data };
}

function encodeBase64Url(bytes: Uint8Array): string {
  let result = "";
  let index = 0;
  for (; index + 2 < bytes.length; index += 3) {
    const chunk =
      (bytes[index]! << 16) | (bytes[index + 1]! << 8) | bytes[index + 2]!;
    result += BASE64_URL_ALPHABET[(chunk >> 18) & 63]!;
    result += BASE64_URL_ALPHABET[(chunk >> 12) & 63]!;
    result += BASE64_URL_ALPHABET[(chunk >> 6) & 63]!;
    result += BASE64_URL_ALPHABET[chunk & 63]!;
  }
  const remaining = bytes.length - index;
  if (remaining === 1) {
    const chunk = bytes[index]! << 16;
    result += BASE64_URL_ALPHABET[(chunk >> 18) & 63]!;
    result += BASE64_URL_ALPHABET[(chunk >> 12) & 63]!;
  } else if (remaining === 2) {
    const chunk = (bytes[index]! << 16) | (bytes[index + 1]! << 8);
    result += BASE64_URL_ALPHABET[(chunk >> 18) & 63]!;
    result += BASE64_URL_ALPHABET[(chunk >> 12) & 63]!;
    result += BASE64_URL_ALPHABET[(chunk >> 6) & 63]!;
  }
  return result;
}

function generateOpaqueToken(): string {
  const bytes = new Uint8Array(32);
  globalThis.crypto.getRandomValues(bytes);
  return encodeBase64Url(bytes);
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  const bytes = new Uint8Array(digest);
  let hex = "";
  for (const byte of bytes) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

function normalizeValidEmail(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const email = normalizeEmail(raw);
  if (email.length === 0 || email.length > MAX_EMAIL_LENGTH) {
    return null;
  }
  return extractEmailDomain(email) ? email : null;
}

function normalizeName(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const value = raw.trim();
  if (value.length === 0 || value.length > MAX_NAME_LENGTH) {
    return null;
  }
  return value;
}

function normalizePassword(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  if (
    raw.length < MIN_PASSWORD_LENGTH ||
    raw.length > MAX_PASSWORD_LENGTH
  ) {
    return null;
  }
  return raw;
}

function normalizeTtl(
  raw: unknown,
  defaultValue: number,
  max: number,
): number | null {
  if (raw === undefined || raw === null) {
    return defaultValue;
  }
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 1 ||
    raw > max
  ) {
    return null;
  }
  return raw;
}

function isoAfterMs(now: Date, milliseconds: number): string {
  return new Date(now.getTime() + milliseconds).toISOString();
}

function toAuthUserSummary(user: UserRecord): AuthUserSummary {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    isInstanceAdmin: user.isInstanceAdmin,
    disabledAt: user.disabledAt,
  };
}

function isActiveUser(user: UserRecord | null): user is UserRecord {
  return user !== null && user.disabledAt == null;
}

function isUsableInvitation(
  invitation: WorkspaceInvitationRecord,
  nowIso: string,
): boolean {
  return (
    invitation.acceptedAt === null &&
    invitation.revokedAt === null &&
    invitation.expiresAt > nowIso
  );
}

function toWorkspaceMemberDto(
  membership: WorkspaceMembershipRecord,
  user: UserRecord,
  nowMs?: number,
  delegation?: {
    delegationId: ApprovalDelegationId;
    delegatedToUserId: UserId;
    delegatedToDisplayName: string | null;
  } | null,
): WorkspaceMemberDto {
  return {
    membershipVersion: membershipVersion(membership),
    userId: user.id,
    email: user.email,
    displayName: user.displayName,
    role: membership.role,
    disabledAt: user.disabledAt,
    title: user.title ?? null,
    department: user.department ?? null,
    timezone: user.timezone ?? null,
    avatarColor: user.avatarColor ?? null,
    ...(nowMs !== undefined
      ? { outOfOffice: toUserOutOfOfficeDto(user, nowMs, delegation) }
      : {}),
    createdAt: membership.createdAt,
    updatedAt: membership.updatedAt,
  };
}

function toWorkspaceInvitationDto(
  invitation: WorkspaceInvitationRecord,
): WorkspaceInvitationDto {
  return {
    id: invitation.id,
    workspaceId: invitation.workspaceId,
    email: invitation.email,
    role: invitation.role,
    invitedBy: invitation.invitedBy,
    expiresAt: invitation.expiresAt,
    acceptedAt: invitation.acceptedAt,
    acceptedByUserId: invitation.acceptedByUserId,
    revokedAt: invitation.revokedAt,
    createdAt: invitation.createdAt,
  };
}

function toProjectMemberDto(input: {
  membershipVersion?: string;
  user: UserRecord;
  workspaceRole: WorkspaceRole | null;
  projectRole: ProjectRole | null;
  projectVisibility: ProjectRecord["visibility"];
  nowMs?: number;
}): ProjectMemberDto {
  const effectiveRole = resolveEffectiveProjectRole({
    workspaceRole: input.workspaceRole,
    projectVisibility: input.projectVisibility,
    projectMembershipRole: input.projectRole,
  });
  return {
    ...(input.membershipVersion ? { membershipVersion: input.membershipVersion } : {}),
    userId: input.user.id,
    email: input.user.email,
    displayName: input.user.displayName,
    avatarColor: input.user.avatarColor ?? null,
    workspaceRole: input.workspaceRole,
    projectRole: input.projectRole,
    effectiveRole,
    assignable: canWriteProjectTasks(effectiveRole),
    ...(input.nowMs !== undefined
      ? { outOfOffice: toUserOutOfOfficeDto(input.user, input.nowMs) }
      : {}),
  };
}

function actorForUser(user: UserRecord): AuditActorContext {
  return {
    userId: user.id,
    actorType: "user",
    channel: "web",
  };
}

export function createAdminUseCases(runtime: WorkRuntime) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  function requireAuth(explicit?: AuthPort): AuthPort {
    const auth = explicit ?? deps.auth;
    if (!auth) {
      throw new Error("AuthPort is required for this admin use case");
    }
    return auth;
  }

  function requireCreateCredentialUser(
    auth: AuthPort,
  ): (input: AuthCredentialUserInput) => Promise<AuthCredentialIdentity> {
    if (!auth.createCredentialUser) {
      throw new Error("AuthPort.createCredentialUser is not implemented");
    }
    return (input) => auth.createCredentialUser!(input);
  }

  function requireSetUserPassword(
    auth: AuthPort,
  ): (target: AuthUserTarget, newPassword: string) => Promise<void> {
    if (!auth.setUserPassword) {
      throw new Error("AuthPort.setUserPassword is not implemented");
    }
    return (target, newPassword) =>
      auth.setUserPassword!(target, newPassword);
  }

  function requireRevokeUserSessions(
    auth: AuthPort,
  ): (target: AuthUserTarget) => Promise<void> {
    if (!auth.revokeUserSessions) {
      throw new Error("AuthPort.revokeUserSessions is not implemented");
    }
    return (target) => auth.revokeUserSessions!(target);
  }

  function isUniqueViolationError(error: unknown): boolean {
    if (typeof error === "object" && error !== null) {
      const code = (error as { code?: unknown }).code;
      if (
        code === "UNIQUE_VIOLATION" ||
        code === "SQLITE_CONSTRAINT_UNIQUE" ||
        code === "23505"
      ) {
        return true;
      }
    }
    return (
      error instanceof Error &&
      /(?:unique|duplicate|already exists)/i.test(error.message)
    );
  }

  async function deleteCredentialBestEffort(
    auth: AuthPort,
    identity: AuthCredentialIdentity,
  ): Promise<void> {
    if (!auth.deleteCredentialUser) {
      return;
    }
    try {
      await auth.deleteCredentialUser(identity.authSubject);
    } catch {
      // Best-effort orphan cleanup; the primary transaction already failed.
    }
  }

  async function findUsableInvitationByToken(
    repos: TransactionRepositories,
    token: string,
    nowIso: string,
  ): Promise<WorkspaceInvitationRecord | null> {
    const tokenHash = await sha256Hex(token);
    const invitation = await repos.workspaceInvitations.findByHash(tokenHash);
    if (!invitation || !isUsableInvitation(invitation, nowIso)) {
      return null;
    }
    return invitation;
  }

  async function appendRealtimeChange(
    repos: TransactionRepositories,
    input: {
      workspaceId: WorkspaceId;
      projectId: ProjectId | null;
      eventType: string;
      targetType: string;
      targetId: string | null;
      actor: AuditActorContext;
      payload: Record<string, unknown>;
    },
  ): Promise<void> {
    const nowIso = deps.clock.now().toISOString();
    await repos.realtimeEvents.append({
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      eventId: deps.idGenerator.next("evt"),
      eventType: input.eventType,
      targetType: input.targetType,
      targetId: input.targetId,
      payload: {
        schemaVersion: OUTBOX_SCHEMA_VERSION,
        workspaceId: input.workspaceId,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        ...(input.actor.userId ? { actorUserId: input.actor.userId } : {}),
        ...input.payload,
      },
      occurredAt: nowIso,
      createdAt: nowIso,
    });
  }

  type WorkFailure = Extract<WorkUseCaseResult<unknown>, { ok: false }>;

  async function resolveManagedProject(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    projectId: ProjectId,
    deniedEventType: string,
    forUpdate = false,
  ): Promise<
    | { ok: true; project: ProjectRecord }
    | { ok: false; failure: WorkFailure }
  > {
    if (!isValidEntityId("prj", projectId)) {
      return { ok: false, failure: fail<unknown>(404, "NOT_FOUND", "error.notFound") };
    }
    const project = forUpdate && repos.projects.findByIdForUpdate
      ? await repos.projects.findByIdForUpdate(projectId)
      : await repos.projects.findById(projectId);
    if (!project) {
      return { ok: false, failure: fail<unknown>(404, "NOT_FOUND", "error.notFound") };
    }
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: canReadProject(role),
    });
    if (!readAuthz.allowed) {
      return { ok: false, failure: fail<unknown>(404, "NOT_FOUND", "error.notFound") };
    }
    const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "admin",
      legacyAllowed: canManageProject(role),
    });
    if (!adminAuthz.allowed) {
      await appendOutbox(repos, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: deniedEventType,
        action: deniedEventType,
        outcome: "denied",
        actor,
        targetType: "project",
        targetId: project.id,
        reasonCode: adminAuthz.deniedByDualEnforcement
          ? "ACCESSKIT_DUAL_DENY"
          : "FORBIDDEN",
        payload: {
          projectId: project.id,
          ...(adminAuthz.deniedByDualEnforcement
            ? {
                accessKitReasonCode: adminAuthz.reasonCode,
                policyRevision: adminAuthz.policyRevision,
              }
            : {}),
        },
      });
      return { ok: false, failure: fail<unknown>(403, "FORBIDDEN", "error.forbidden") };
    }
    return { ok: true, project };
  }

  return {
    async executeBusinessAppWrite(token: string, request: BusinessAppRequest, execute: BusinessAppHandler) {
      await deps.auditBackpressure?.enforceOrThrow("business_app.operation");
      return businessWriteTransaction(trackedUow, repos => runBusinessAppWrite(repos, deps.idGenerator, deps.clock.now(), token, request, execute, deps.sourceUrlPolicy));
    },

    async issueBusinessAppToken(input:
      | { clientId: string; secret: string }
      | { error: "invalid_request" | "invalid_client" | "unsupported_grant_type" }) {
      await deps.auditBackpressure?.enforceOrThrow("business_app.token");
      return trackedUow.run(async repos => {
        const now = deps.clock.now();
        const clientId = "clientId" in input && isValidEntityId("app", input.clientId) ? input.clientId : null;
        const bucket = await repos.businessApps.countAppRequest(clientId, now.toISOString().slice(0, 16), "token");
        const limited = bucket.attempts > 30;
        const token = !limited && bucket.appId && "secret" in input
          ? await exchangeBusinessAppSecret(repos, bucket.appId, input.secret, now) : null;
        const error = "error" in input ? input.error : "invalid_client";
        await appendOutbox(repos, {
          workspaceId: bucket.workspaceId, projectId: null,
          actor: { userId: null, actorType: token ? "system" : "anonymous", channel: "api" },
          eventType: token ? "business_app.token.issued" : "business_app.token.denied",
          action: "business_app.token", outcome: token ? "succeeded" : "denied",
          targetType: "business_app", targetId: bucket.appId,
          reasonCode: token ? null : limited ? "RATE_LIMITED" : error.toUpperCase(), payload: {},
        });
        if (limited) return { error: "rate_limited" as const, retryAfter: 60 - now.getUTCSeconds() };
        return token ?? { error };
      });
    },

    async manageBusinessApps(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      command: { kind: "list" } | { kind: "create"; input: Record<string, unknown> }
        | { kind: "rotate"; id: string; input: { expectedVersion: number } }
        | { kind: "update"; id: string; input: Record<string, unknown> },
    ): Promise<WorkUseCaseResult<{ apps: BusinessAppRecord[]; clientSecret?: string; allowHttpLocalhost?: boolean }>> {
      if (!isValidEntityId("wks", workspaceId)) return fail(404, "NOT_FOUND", "error.notFound");
      if (command.kind !== "list") {
        const blocked = await checkAuditBackpressure<{ apps: BusinessAppRecord[] }>("business_app.manage");
        if (blocked) return blocked;
      }
      return runWorkTx<{ apps: BusinessAppRecord[]; clientSecret?: string; allowHttpLocalhost?: boolean }>(trackedUow, async repos => {
        const workspace = command.kind !== "list" && repos.workspaces.findByIdForUpdate
          ? await repos.workspaces.findByIdForUpdate(workspaceId)
          : await repos.workspaces.findById(workspaceId);
        const user = actor.userId ? await repos.users.findById(actor.userId) : null;
        if (!workspace || !isActiveUser(user) ||
          (await repos.memberships.findByWorkspaceAndUser(workspaceId, user.id))?.role !== "admin") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (command.kind === "list") {
          const since = new Date(deps.clock.now().getTime() - 86_400_000).toISOString();
          return ok({
            apps: await repos.businessApps.list(workspaceId, undefined, since),
            ...(allowsLocalSourceHttp(deps.sourceUrlPolicy) && { allowHttpLocalhost: true }),
          });
        }
        const invalid = () => fail(400, "VALIDATION_ERROR", "error.validation");
        const retry = command.kind === "update" && command.input.retryDeliveries === true;
        let previousOrigin: string | undefined;
        let record: BusinessAppRecord;
        if (command.kind === "rotate") {
          if (actor.actorType !== "user" || !isValidEntityId("app", command.id) ||
            !Number.isSafeInteger(command.input.expectedVersion) || command.input.expectedVersion < 1) return invalid();
          const [current] = await repos.businessApps.list(workspaceId, command.id);
          if (!current) return fail(404, "NOT_FOUND", "error.notFound");
          if (current.version !== command.input.expectedVersion) return fail(409, "VERSION_CONFLICT", "error.versionConflict");
          record = { ...current, version: current.version + 1 };
        } else if (command.kind === "create") {
          const candidate = parseBusinessAppRegistration(command.input, deps.sourceUrlPolicy);
          if (!candidate) return invalid();
          record = { ...candidate, workspaceId, id: deps.idGenerator.next("app"), status: "active", version: 1 };
        } else {
          const { expectedVersion, status, projectIds, operations, origin } = command.input;
          if (typeof expectedVersion !== "number" || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1
            || (retry && Object.keys(command.input).length !== 2)
            || Object.keys(command.input).some(k => !["expectedVersion", "status", "projectIds", "operations", "origin"].includes(k)
              && !(retry && k === "retryDeliveries"))
            || (origin !== undefined && Object.keys(command.input).length !== 2)
            || (!retry && origin === undefined && status === undefined && projectIds === undefined && operations === undefined)
            || (status !== undefined && status !== "active" && status !== "suspended" && status !== "deleted")
            || (status !== undefined && (projectIds !== undefined || operations !== undefined))) return invalid();
          if (!isValidEntityId("app", command.id)) return fail(404, "NOT_FOUND", "error.notFound");
          const [current] = await repos.businessApps.list(workspaceId, command.id);
          if (!current) return fail(404, "NOT_FOUND", "error.notFound");
          if (current.version !== expectedVersion) return fail(409, "VERSION_CONFLICT", "error.versionConflict");
          if (retry && (current.status !== "active" || !current.operations.includes("task.notify"))) return invalid();
          if (origin !== undefined) {
            const normalized = parseBusinessAppOrigin(origin, deps.sourceUrlPolicy);
            if (!normalized || normalized === current.origin || (current.operations.includes("task.notify") && !normalized.startsWith("https://"))) return invalid();
            previousOrigin = current.origin;
            record = { ...current, origin: normalized, version: expectedVersion + 1 };
          } else if (status !== undefined) {
            record = { ...current, status, version: expectedVersion + 1 };
          } else {
            const candidate = parseBusinessAppRegistration({
              displayName: current.displayName, ownerId: current.ownerId, origin: current.origin,
              projectIds: projectIds === undefined ? current.projectIds : projectIds,
              operations: operations === undefined ? current.operations : operations,
            }, deps.sourceUrlPolicy);
            if (!candidate) return invalid();
            record = { ...current, ...candidate, version: expectedVersion + 1 };
          }
        }
        if (record.status === "deleted") record = { ...record, operations: [], projectIds: [] };
        if (command.kind !== "update" || command.input.status === undefined || record.status === "active") {
          if (!isActiveUser(await repos.users.findById(record.ownerId)) ||
            !await repos.memberships.findByWorkspaceAndUser(workspaceId, record.ownerId)) return invalid();
          for (const id of [...record.projectIds].sort()) {
            const resolved = await resolveManagedProject(repos, actor, id, "business_app.manage.denied", true);
            if (!resolved.ok || resolved.project.workspaceId !== workspaceId) return invalid();
          }
        }
        if (!await repos.businessApps.save(record)) return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        if (retry && !await repos.businessApps.retryNotices(record.id, record.version, deps.clock.now().toISOString())) {
          throw new RollbackWorkResultError(fail(409, "VERSION_CONFLICT", "error.versionConflict"));
        }
        let clientSecret: string | undefined;
        if (previousOrigin && !await repos.businessApps.migrateSourceOrigin(record.id, previousOrigin, record.origin, deps.sourceUrlPolicy)) {
          throw new RollbackWorkResultError(fail(400, "VALIDATION_ERROR", "error.validation"));
        }
        if (command.kind === "rotate") {
          const issued = await newBusinessAppSecret(deps.clock.now());
          await repos.businessApps.rotate(record.id, issued.hash, issued.previousUntil);
          clientSecret = issued.secret;
        }
        await appendOutbox(repos, {
          workspaceId, projectId: null, actor, targetType: "business_app", reasonCode: null, targetId: record.id,
          eventType: "business_app.changed", action: "business_app.manage", outcome: "succeeded",
          payload: { version: record.version, status: record.status, change: retry ? "retryDeliveries" : previousOrigin ? "origin" : command.kind },
        });
        return ok({ apps: [record], ...(clientSecret ? { clientSecret } : {}) });
      });
    },

    async getBootstrapStatus(): Promise<BootstrapStatusResponse> {
      const activeAdmins = await deps.uow.run((repos) =>
        repos.users.countActiveInstanceAdmins(),
      );
      return {
        contractVersion: CONTRACT_VERSION,
        initialized: activeAdmins > 0,
      };
    },

    async issueBootstrapToken(
      input: IssueBootstrapTokenRequest = {},
    ): Promise<WorkUseCaseResult<IssueBootstrapTokenResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const ttlMinutes = normalizeTtl(
        input.ttlMinutes,
        DEFAULT_BOOTSTRAP_TTL_MINUTES,
        MAX_BOOTSTRAP_TTL_MINUTES,
      );
      if (ttlMinutes === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const now = deps.clock.now();
      const nowIso = now.toISOString();
      const token = generateOpaqueToken();
      const tokenHash = await sha256Hex(token);
      const expiresAt = isoAfterMs(now, ttlMinutes * 60_000);

      return trackedUow.run(async (repos) => {
        const activeAdmins = await repos.users.countActiveInstanceAdmins();
        if (activeAdmins > 0) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "admin.bootstrap_token.denied",
            action: "admin.bootstrap_token",
            outcome: "denied",
            actor: SYSTEM_ACTOR,
            targetType: "instance",
            targetId: null,
            reasonCode: "CONFLICT",
            payload: { reasonCode: "ALREADY_INITIALIZED" },
          });
          return fail(409, "CONFLICT", "error.bootstrapAlreadyInitialized");
        }
        const record = await repos.bootstrapTokens.create({
          id: deps.idGenerator.next("btk") as BootstrapTokenId,
          tokenHash,
          expiresAt,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId: null,
          projectId: null,
          eventType: "admin.bootstrap_token.issued",
          action: "admin.bootstrap_token",
          outcome: "succeeded",
          actor: SYSTEM_ACTOR,
          targetType: "bootstrap_token",
          targetId: record.id,
          reasonCode: null,
          payload: {
            bootstrapTokenId: record.id,
            expiresAt: record.expiresAt,
          },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          bootstrapTokenId: record.id,
          expiresAt: record.expiresAt,
          token,
        });
      });
    },

    async bootstrapInitialAdmin(
      input: BootstrapAdminRequest,
      authInput?: AuthPort,
    ): Promise<WorkUseCaseResult<BootstrapAdminResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const token =
        typeof input.token === "string" ? input.token.trim() : "";
      const email = normalizeValidEmail(input.email);
      const displayName = normalizeName(input.displayName);
      const password = normalizePassword(input.password);
      if (!token || !email || !displayName || !password) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const auth = requireAuth(authInput);
      const createCredentialUser = requireCreateCredentialUser(auth);
      const tokenHash = await sha256Hex(token);
      const nowIso = deps.clock.now().toISOString();

      const validation = await trackedUow.run(async (repos) => {
        const activeAdmins = await repos.users.countActiveInstanceAdmins();
        if (activeAdmins > 0) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "admin.bootstrap.denied",
            action: "admin.bootstrap",
            outcome: "denied",
            actor: ANONYMOUS_ACTOR,
            targetType: "instance",
            targetId: null,
            reasonCode: "CONFLICT",
            payload: { reasonCode: "ALREADY_INITIALIZED" },
          });
          return {
            ok: false as const,
            failure: fail<BootstrapAdminResponse>(
              409,
              "CONFLICT",
              "error.bootstrapAlreadyInitialized",
            ),
          };
        }
        const existingToken = await repos.bootstrapTokens.findByHash(tokenHash);
        if (
          !existingToken ||
          existingToken.usedAt !== null ||
          existingToken.expiresAt <= nowIso
        ) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "admin.bootstrap.denied",
            action: "admin.bootstrap",
            outcome: "denied",
            actor: ANONYMOUS_ACTOR,
            targetType: "bootstrap_token",
            targetId: existingToken?.id ?? null,
            reasonCode: "FORBIDDEN",
            payload: { reasonCode: "INVALID_BOOTSTRAP_TOKEN" },
          });
          return {
            ok: false as const,
            failure: fail<BootstrapAdminResponse>(
              403,
              "FORBIDDEN",
              "error.invalidBootstrapToken",
            ),
          };
        }
        const existingUser = await repos.users.findByEmail(email);
        if (existingUser) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "admin.bootstrap.denied",
            action: "admin.bootstrap",
            outcome: "denied",
            actor: ANONYMOUS_ACTOR,
            targetType: "user",
            targetId: existingUser.id,
            reasonCode: "CONFLICT",
            payload: { reasonCode: "USER_ALREADY_EXISTS" },
          });
          return {
            ok: false as const,
            failure: fail<BootstrapAdminResponse>(
              409,
              "CONFLICT",
              "error.userExists",
            ),
          };
        }
        return { ok: true as const };
      });
      if (!validation.ok) {
        return validation.failure;
      }

      // AuthPort may write through the same SQLite connection, so it must run
      // strictly outside the UnitOfWork transaction to avoid deadlocking.
      let identity: AuthCredentialIdentity;
      try {
        identity = await createCredentialUser({
          email,
          displayName,
          password,
          emailVerified: true,
        });
      } catch (error) {
        if (isUniqueViolationError(error)) {
          return fail(409, "CONFLICT", "error.userExists");
        }
        throw error;
      }

      let result: WorkUseCaseResult<BootstrapAdminResponse>;
      try {
        result = await runWorkTx<BootstrapAdminResponse>(
          trackedUow,
          async (repos) => {
            await repos.instanceSettings.lockForUpdate?.();
            const activeAdmins = await repos.users.countActiveInstanceAdmins();
            if (activeAdmins > 0) {
              return fail<BootstrapAdminResponse>(
                409,
                "CONFLICT",
                "error.bootstrapAlreadyInitialized",
              );
            }
            const existingToken =
              await repos.bootstrapTokens.findByHash(tokenHash);
            if (
              !existingToken ||
              existingToken.usedAt !== null ||
              existingToken.expiresAt <= nowIso
            ) {
              return fail<BootstrapAdminResponse>(
                403,
                "FORBIDDEN",
                "error.invalidBootstrapToken",
              );
            }
            const userId = deps.idGenerator.next("usr");
            const user = await repos.users.create({
              id: userId,
              email,
              displayName,
              isInstanceAdmin: true,
              createdAt: nowIso,
            });
            const consumed = await repos.bootstrapTokens.consumeByHash(
              tokenHash,
              nowIso,
              user.id,
            );
            if (!consumed) {
              throw new RollbackWorkResultError(
                fail<BootstrapAdminResponse>(
                  403,
                  "FORBIDDEN",
                  "error.invalidBootstrapToken",
                ),
              );
            }
            await repos.users.linkAuthIdentity({
              authProvider: identity.authProvider,
              authSubject: identity.authSubject,
              userId: user.id,
              createdAt: nowIso,
            });
            await appendOutbox(repos, {
              workspaceId: null,
              projectId: null,
              eventType: "admin.bootstrap.completed",
              action: "admin.bootstrap",
              outcome: "succeeded",
              actor: actorForUser(user),
              targetType: "user",
              targetId: user.id,
              reasonCode: null,
              payload: {
                userId: user.id,
                isInstanceAdmin: true,
              },
            });
            return ok<BootstrapAdminResponse>({
              contractVersion: CONTRACT_VERSION,
              user: toAuthUserSummary(user),
            });
          },
        );
      } catch (error) {
        await deleteCredentialBestEffort(auth, identity);
        if (isUniqueViolationError(error)) {
          return fail(409, "CONFLICT", "error.userExists");
        }
        throw error;
      }
      if (!result.ok) {
        await deleteCredentialBestEffort(auth, identity);
        return result;
      }
      return result;
    },

    async createInitialAdminDirect(
      input: Omit<BootstrapAdminRequest, "token"> & { token?: string },
      authInput?: AuthPort,
    ): Promise<WorkUseCaseResult<BootstrapAdminResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const email = normalizeValidEmail(input.email);
      const displayName = normalizeName(input.displayName);
      const password = normalizePassword(input.password);
      if (!email || !displayName || !password) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const auth = requireAuth(authInput);
      const createCredentialUser = requireCreateCredentialUser(auth);
      const nowIso = deps.clock.now().toISOString();

      const validation = await trackedUow.run(async (repos) => {
        const activeAdmins = await repos.users.countActiveInstanceAdmins();
        if (activeAdmins > 0) {
          return {
            ok: false as const,
            failure: fail<BootstrapAdminResponse>(
              409,
              "CONFLICT",
              "error.bootstrapAlreadyInitialized",
            ),
          };
        }
        const existingUser = await repos.users.findByEmail(email);
        if (existingUser) {
          return {
            ok: false as const,
            failure: fail<BootstrapAdminResponse>(
              409,
              "CONFLICT",
              "error.userExists",
            ),
          };
        }
        return { ok: true as const };
      });
      if (!validation.ok) {
        return validation.failure;
      }

      // AuthPort must run outside the transaction (single-connection SQLite).
      let identity: AuthCredentialIdentity;
      try {
        identity = await createCredentialUser({
          email,
          displayName,
          password,
          emailVerified: true,
        });
      } catch (error) {
        if (isUniqueViolationError(error)) {
          return fail(409, "CONFLICT", "error.userExists");
        }
        throw error;
      }

      let result: WorkUseCaseResult<BootstrapAdminResponse>;
      try {
        result = await runWorkTx<BootstrapAdminResponse>(
          trackedUow,
          async (repos) => {
            await repos.instanceSettings.lockForUpdate?.();
            const activeAdmins = await repos.users.countActiveInstanceAdmins();
            if (activeAdmins > 0) {
              return fail<BootstrapAdminResponse>(
                409,
                "CONFLICT",
                "error.bootstrapAlreadyInitialized",
              );
            }
            const existingUser = await repos.users.findByEmail(email);
            if (existingUser) {
              return fail<BootstrapAdminResponse>(
                409,
                "CONFLICT",
                "error.userExists",
              );
            }
            const user = await repos.users.create({
              id: deps.idGenerator.next("usr"),
              email,
              displayName,
              isInstanceAdmin: true,
              createdAt: nowIso,
            });
            await repos.users.linkAuthIdentity({
              authProvider: identity.authProvider,
              authSubject: identity.authSubject,
              userId: user.id,
              createdAt: nowIso,
            });
            await appendOutbox(repos, {
              workspaceId: null,
              projectId: null,
              eventType: "admin.created",
              action: "admin.create",
              outcome: "succeeded",
              actor: actorForUser(user),
              targetType: "user",
              targetId: user.id,
              reasonCode: null,
              payload: { userId: user.id, isInstanceAdmin: true },
            });
            return ok<BootstrapAdminResponse>({
              contractVersion: CONTRACT_VERSION,
              user: toAuthUserSummary(user),
            });
          },
        );
      } catch (error) {
        await deleteCredentialBestEffort(auth, identity);
        if (isUniqueViolationError(error)) {
          return fail(409, "CONFLICT", "error.userExists");
        }
        throw error;
      }
      if (!result.ok) {
        await deleteCredentialBestEffort(auth, identity);
        return result;
      }
      return result;
    },

    async createExternalInitialAdmin(input: {
      email: string;
      displayName: string;
      authProvider?: string;
      authSubject?: string;
    }): Promise<WorkUseCaseResult<BootstrapAdminResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const email = normalizeValidEmail(input.email);
      const displayName = normalizeName(input.displayName);
      if (!email || !displayName) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const authProvider =
        typeof input.authProvider === "string" ? input.authProvider.trim() : "";
      const rawAuthSubject =
        typeof input.authSubject === "string" ? input.authSubject : "";
      if (
        rawAuthSubject.length > 0 &&
        (rawAuthSubject.trim().length === 0 ||
          rawAuthSubject.length > 255 ||
          /[\u0000-\u001f\u007f]/.test(rawAuthSubject))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const authSubject = rawAuthSubject;
      if (Boolean(authProvider) !== Boolean(authSubject)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (authProvider === "better-auth") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const nowIso = deps.clock.now().toISOString();

      return runWorkTx<BootstrapAdminResponse>(trackedUow, async (repos) => {
        await repos.instanceSettings.lockForUpdate?.();
        const activeAdmins = await repos.users.countActiveInstanceAdmins();
        if (activeAdmins > 0) {
          return fail<BootstrapAdminResponse>(
            409,
            "CONFLICT",
            "error.bootstrapAlreadyInitialized",
          );
        }
        const existingUser = await repos.users.findByEmail(email);
        if (existingUser) {
          return fail<BootstrapAdminResponse>(
            409,
            "CONFLICT",
            "error.userExists",
          );
        }
        if (authProvider && authSubject) {
          const existingIdentity = await repos.users.findByAuthIdentity(
            authProvider,
            authSubject,
          );
          if (existingIdentity) {
            return fail<BootstrapAdminResponse>(
              409,
              "CONFLICT",
              "error.userExists",
            );
          }
        }
        const user = await repos.users.create({
          id: deps.idGenerator.next("usr"),
          email,
          displayName,
          isInstanceAdmin: true,
          createdAt: nowIso,
        });
        if (authProvider && authSubject) {
          await repos.users.linkAuthIdentity({
            authProvider,
            authSubject,
            userId: user.id,
            createdAt: nowIso,
          });
        }
        await appendOutbox(repos, {
          workspaceId: null,
          projectId: null,
          eventType: "admin.created",
          action: "admin.create",
          outcome: "succeeded",
          actor: actorForUser(user),
          targetType: "user",
          targetId: user.id,
          reasonCode: null,
          payload: {
            userId: user.id,
            isInstanceAdmin: true,
            externalProvisioned: true,
            ...(authProvider ? { authProvider } : {}),
          },
        });
        return ok<BootstrapAdminResponse>({
          contractVersion: CONTRACT_VERSION,
          user: toAuthUserSummary(user),
        });
      });
    },

    async getInstanceSignupPolicy(
      actor: AuditActorContext,
    ): Promise<WorkUseCaseResult<InstanceSignupPolicyResponse>> {
      return trackedUow.run(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser) || !actorUser.isInstanceAdmin) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "instance.signup_policy.read.denied",
            action: "instance.signup_policy.read",
            outcome: "denied",
            actor,
            targetType: "instance",
            targetId: null,
            reasonCode: "FORBIDDEN",
            payload: { reasonCode: "FORBIDDEN" },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const settings = await repos.instanceSettings.get();
        return ok({
          contractVersion: CONTRACT_VERSION,
          policy: {
            signupMode: settings.signupMode,
            allowedDomains: settings.allowedDomains,
            updatedAt: settings.updatedAt,
          },
        });
      });
    },

    async updateInstanceSignupPolicy(
      actor: AuditActorContext,
      input: UpdateInstanceSignupPolicyRequest,
    ): Promise<WorkUseCaseResult<InstanceSignupPolicyResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const signupMode = input.signupMode;
      if (typeof signupMode !== "string" || !isValidSignupMode(signupMode)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawDomains = input.allowedDomains;
      if (rawDomains !== undefined && !Array.isArray(rawDomains)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let requestedDomains: string[] | undefined;
      if (Array.isArray(rawDomains)) {
        const normalized: string[] = [];
        for (const entry of rawDomains) {
          if (typeof entry !== "string") {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          const domain = normalizeSignupDomain(entry);
          if (!domain) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (!normalized.includes(domain)) {
            normalized.push(domain);
          }
        }
        requestedDomains = normalized;
      }
      const nowIso = deps.clock.now().toISOString();
      const blocked = await checkAuditBackpressure<InstanceSignupPolicyResponse>(
        "admin.signup_policy.update",
      );
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser) || !actorUser.isInstanceAdmin) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "instance.signup_policy.update.denied",
            action: "instance.signup_policy.update",
            outcome: "denied",
            actor,
            targetType: "instance",
            targetId: null,
            reasonCode: "FORBIDDEN",
            payload: { reasonCode: "FORBIDDEN" },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        await repos.instanceSettings.lockForUpdate?.();
        const current = await repos.instanceSettings.get();
        if (!isTimestamp(input.expectedUpdatedAt)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (input.expectedUpdatedAt !== current.updatedAt) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const allowedDomains =
          requestedDomains ?? current.allowedDomains;
        if (signupMode === "allowed_domains" && allowedDomains.length === 0) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const updated = await repos.instanceSettings.update({
          signupMode: signupMode as SignupMode,
          allowedDomains,
          updatedAt: nextTimestamp(nowIso, current.updatedAt),
        });
        await appendOutbox(repos, {
          workspaceId: null,
          projectId: null,
          eventType: "instance.signup_policy.updated",
          action: "instance.signup_policy.update",
          outcome: "succeeded",
          actor,
          targetType: "instance",
          targetId: null,
          reasonCode: null,
          payload: {
            signupMode: updated.signupMode,
            allowedDomains: updated.allowedDomains,
          },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          policy: {
            signupMode: updated.signupMode,
            allowedDomains: updated.allowedDomains,
            updatedAt: updated.updatedAt,
          },
        });
      });
    },

    async getAccessKitStatus(
      actor: AuditActorContext,
    ): Promise<WorkUseCaseResult<AccessKitStatusResponse>> {
      return trackedUow.run(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser) || !actorUser.isInstanceAdmin) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "admin.accesskit_status.read.denied",
            action: "admin.accesskit_status.read",
            outcome: "denied",
            actor,
            targetType: "instance",
            targetId: null,
            reasonCode: "FORBIDDEN",
            payload: { reasonCode: "FORBIDDEN" },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        if (!deps.authzEvaluator) {
          return ok({
            contractVersion: CONTRACT_VERSION,
            mode: "off",
            policyRef: null,
            catalogRef: null,
            providerVersion: null,
            stats: {
              evaluated: 0,
              matched: 0,
              mismatches: 0,
              errors: 0,
              byEntryPoint: {},
              recentMismatches: [],
            },
          });
        }
        return ok({
          contractVersion: CONTRACT_VERSION,
          ...deps.authzEvaluator.getStatus(),
        });
      });
    },

    async checkSignUpAllowed(input: {
      email: string;
      inviteToken?: string;
    }): Promise<SignUpDecision> {
      if (!isPlainObject(input)) {
        return { allowed: false, reason: "invalid_email" };
      }
      const email = normalizeValidEmail(input.email);
      if (!email) {
        return { allowed: false, reason: "invalid_email" };
      }
      const nowIso = deps.clock.now().toISOString();
      return deps.uow.run(async (repos) => {
        const existingUser = await repos.users.findByEmail(email);
        if (existingUser && existingUser.disabledAt != null) {
          return { allowed: false, reason: "user_disabled" } as const;
        }
        const settings = await repos.instanceSettings.get();
        const inviteToken =
          typeof input.inviteToken === "string"
            ? input.inviteToken.trim()
            : "";
        const invitation = inviteToken
          ? await findUsableInvitationByToken(repos, inviteToken, nowIso)
          : null;
        const invitationMatches =
          invitation !== null &&
          normalizeEmail(invitation.email) === email;

        if (
          settings.signupMode === "allowed_domains" &&
          settings.allowedDomains.includes(extractEmailDomain(email)!)
        ) {
          return { allowed: true, reason: "domain" } as const;
        }
        if (invitation && invitationMatches) {
          return {
            allowed: true,
            reason: "invitation",
            invitationId: invitation.id,
          } as const;
        }
        return {
          allowed: false,
          reason:
            settings.signupMode === "invite_only"
              ? ("invite_required" as const)
              : ("domain_not_allowed" as const),
        };
      });
    },

    async createWorkspace(
      actor: AuditActorContext,
      input: CreateWorkspaceRequest,
    ): Promise<WorkUseCaseResult<CreateWorkspaceResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = normalizeName(input.name);
      if (!name) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawSlug =
        typeof input.slug === "string" && input.slug.trim().length > 0
          ? input.slug
          : name
              .toLowerCase()
              .replace(/[^a-z0-9]+/g, "-")
              .replace(/^-+|-+$/g, "");
      const slug = normalizeWorkspaceSlug(rawSlug);
      if (!slug) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (input.defaultLocale !== undefined && typeof input.defaultLocale !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const defaultLocale =
        typeof input.defaultLocale === "string" && input.defaultLocale.trim()
          ? input.defaultLocale
          : DEFAULT_LOCALE;
      if (input.timezone !== undefined && typeof input.timezone !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const timezone =
        typeof input.timezone === "string" && input.timezone.trim()
          ? input.timezone
          : DEFAULT_WORKSPACE_TIMEZONE;
      if (!isValidIanaTimezone(timezone)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const nowIso = deps.clock.now().toISOString();
      const blocked =
        await checkAuditBackpressure<CreateWorkspaceResponse>("workspace.create");
      if (blocked) return blocked;

      return trackedUow.run(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "workspace.create.denied",
            action: "workspace.create",
            outcome: "denied",
            actor,
            targetType: "workspace",
            targetId: null,
            reasonCode: "FORBIDDEN",
            payload: { name, slug },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const summaries = await repos.memberships.listSummariesForUser(
          actorUser.id,
        );
        const existingWorkspaceAdmin = summaries.some(
          (membership) => membership.role === "admin",
        );
        if (!actorUser.isInstanceAdmin && !existingWorkspaceAdmin) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "workspace.create.denied",
            action: "workspace.create",
            outcome: "denied",
            actor,
            targetType: "workspace",
            targetId: null,
            reasonCode: "FORBIDDEN",
            payload: { name, slug },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const duplicate = await repos.workspaces.findBySlug(slug);
        if (duplicate) {
          return fail(409, "CONFLICT", "error.workspaceSlugTaken");
        }

        const workspace = await repos.workspaces.create({
          id: deps.idGenerator.next("wks"),
          slug,
          name,
          createdAt: nowIso,
        });
        const settings = await repos.workspaceSettings.upsert({
          workspaceId: workspace.id,
          defaultLocale,
          devProjectsEnabled: false,
          timezone,
          updatedAt: nowIso,
        });
        const membership = await repos.memberships.create({
          id: deps.idGenerator.next("mbr"),
          workspaceId: workspace.id,
          userId: actorUser.id,
          role: "admin",
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId: workspace.id,
          projectId: null,
          eventType: "workspace.created",
          action: "workspace.create",
          outcome: "succeeded",
          actor,
          targetType: "workspace",
          targetId: workspace.id,
          reasonCode: null,
          payload: {
            workspaceId: workspace.id,
            slug: workspace.slug,
            name: workspace.name,
          },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          workspace: {
            id: workspace.id,
            slug: workspace.slug,
            name: workspace.name,
          },
          membership: { id: membership.id, role: membership.role },
          settings: toWorkspaceSettingsDto(
            workspace.id,
            settings,
            nowIso,
          ),
        });
      });
    },

    async listWorkspaceMembers(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<WorkspaceMemberListResponse>> {
      if (!isValidEntityId("wks", workspaceId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      return (trackedUow.runReadOnly ?? trackedUow.run)(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const actorMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUser.id,
        );
        if (!actorMembership) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const memberships = await repos.memberships.listByWorkspace(workspaceId);
        const usersById = await repos.users.findByIds(
          memberships.map((membership) => membership.userId),
        );
        const nowMs = deps.clock.now().getTime();
        const activeDelegations = repos.workflowApprovals?.listActiveDelegationsForWorkspace
          ? await repos.workflowApprovals.listActiveDelegationsForWorkspace(
              workspaceId,
              nowMs,
            )
          : [];
        const activeDelegationByFromUser = new Map<
          UserId,
          {
            delegationId: ApprovalDelegationId;
            delegatedToUserId: UserId;
            delegatedToDisplayName: string | null;
          }
        >();
        for (const deleg of activeDelegations) {
          if (!activeDelegationByFromUser.has(deleg.fromUserId)) {
            const delegateUser = usersById.get(deleg.toUserId);
            if (!delegateUser || delegateUser.disabledAt !== null) {
              continue;
            }
            activeDelegationByFromUser.set(deleg.fromUserId, {
              delegationId: deleg.id,
              delegatedToUserId: deleg.toUserId,
              delegatedToDisplayName:
                delegateUser.displayName ?? delegateUser.email ?? null,
            });
          }
        }
        const members: WorkspaceMemberDto[] = [];
        for (const membership of memberships) {
          const user = usersById.get(membership.userId);
          if (user) {
            members.push(
              toWorkspaceMemberDto(
                membership,
                user,
                nowMs,
                activeDelegationByFromUser.get(user.id) ?? null,
              ),
            );
          }
        }
        return ok({
          contractVersion: CONTRACT_VERSION,
          workspaceId,
          members,
        });
      });
    },

    async addWorkspaceMember(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: AddWorkspaceMemberRequest,
    ): Promise<WorkUseCaseResult<WorkspaceMemberResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const role = input.role ?? "member";
      if (typeof role !== "string" || !isValidWorkspaceRole(role)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawUserId =
        typeof input.userId === "string" ? input.userId.trim() : "";
      const rawEmail =
        typeof input.email === "string" ? input.email.trim() : "";
      if (!rawUserId && !rawEmail) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (rawUserId && !isValidEntityId("usr", rawUserId)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const email = rawEmail ? normalizeValidEmail(rawEmail) : null;
      if (rawEmail && !email) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<WorkspaceMemberResponse>(
        "workspace.member.add",
      );
      if (blocked) return blocked;
      const nowIso = deps.clock.now().toISOString();

      const result = await runWorkTx(trackedUow, async (repos) => {
        // A missing membership cannot be row-locked. Serialize with other
        // membership changes before checking both the actor and the target.
        await repos.workspaces.findByIdForUpdate?.(workspaceId);
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const actorMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUser.id,
        );
        if (!actorMembership || actorMembership.role !== "admin") {
          if (actorMembership || await repos.workspaces.findById(workspaceId)) {
            // Never resolve an email address or copy an unverified ID into a denial.
            const userId = rawUserId ? (await repos.users.findById(rawUserId as UserId))?.id : null;
            await appendOutbox(repos, {
              workspaceId, projectId: null, actor,
              eventType: "workspace.member.add.denied",
              action: "workspace.member.add", outcome: "denied",
              targetType: userId ? "user" : "workspace", targetId: userId ?? workspaceId,
              reasonCode: "FORBIDDEN", payload: {},
            });
          }
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const targetUser = rawUserId
          ? await repos.users.findById(rawUserId as UserId)
          : await repos.users.findByEmail(email!);
        if (!targetUser) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!isActiveUser(targetUser)) {
          return fail(409, "CONFLICT", "error.userDisabled");
        }
        const existing = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          targetUser.id,
        );
        if (existing) {
          return fail(409, "CONFLICT", "error.alreadyWorkspaceMember");
        }
        const membership = await repos.memberships.create({
          id: deps.idGenerator.next("mbr"),
          workspaceId,
          userId: targetUser.id,
          role,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.member.added",
          action: "workspace.member.add",
          outcome: "succeeded",
          actor,
          targetType: "user",
          targetId: targetUser.id,
          reasonCode: null,
          payload: {
            workspaceId,
            userId: targetUser.id,
            role: membership.role,
          },
        });
        await appendRealtimeChange(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.member.updated",
          targetType: "user",
          targetId: targetUser.id,
          actor,
          payload: { userId: targetUser.id, role: membership.role },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          member: toWorkspaceMemberDto(membership, targetUser),
        });
      });
      if (result.ok) {
        deps.realtimeHub?.notify(workspaceId);
      }
      return result;
    },

    async updateWorkspaceMemberRole(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      targetUserId: UserId,
      input: UpdateWorkspaceMemberRoleRequest,
    ): Promise<WorkUseCaseResult<WorkspaceMemberResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const role = input.role;
      if (typeof role !== "string" || !isValidWorkspaceRole(role)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<WorkspaceMemberResponse>(
        "workspace.member.role.update",
      );
      if (blocked) return blocked;
      const nowIso = deps.clock.now().toISOString();

      const result = await trackedUow.run(async (repos) => {
        // Lock the workspace row so concurrent admin demotions/removals/disables serialize.
        const lockedWorkspace = await (repos.workspaces.findByIdForUpdate
          ? repos.workspaces.findByIdForUpdate(workspaceId)
          : repos.workspaces.findById(workspaceId));
        if (!lockedWorkspace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const actorMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUser.id,
        );
        if (!actorMembership || actorMembership.role !== "admin") {
          const userId = isValidEntityId("usr", targetUserId)
            ? (await repos.memberships.findByWorkspaceAndUser(workspaceId, targetUserId))?.userId
            : null;
          await appendOutbox(repos, {
            workspaceId, projectId: null, actor,
            eventType: "workspace.member.role_update.denied",
            action: "workspace.member.role_update", outcome: "denied",
            targetType: userId ? "user" : "workspace", targetId: userId ?? workspaceId,
            reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const targetMembership =
          await repos.memberships.findByWorkspaceAndUser(
            workspaceId,
            targetUserId,
          );
        if (!targetMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!isMembershipVersion(input.expectedMembershipVersion)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (input.expectedMembershipVersion !== membershipVersion(targetMembership)) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const targetUser = await repos.users.findById(targetUserId);
        if (!targetUser) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (
          targetMembership.role === "admin" &&
          role !== "admin" &&
          targetUser.disabledAt === null
        ) {
          const activeAdmins = await repos.memberships.countActiveAdmins(
            workspaceId,
          );
          if (activeAdmins <= 1) {
            await appendOutbox(repos, {
              workspaceId,
              projectId: null,
              eventType: "workspace.member.updated",
              action: "workspace.member.role_update",
              outcome: "denied",
              actor,
              targetType: "user",
              targetId: targetUserId,
              reasonCode: "CONFLICT",
              payload: { reasonCode: "LAST_WORKSPACE_ADMIN" },
            });
            return fail(409, "CONFLICT", "error.lastWorkspaceAdmin");
          }
        }
        const updated = await repos.memberships.updateRole(
          workspaceId,
          targetUserId,
          role,
          nextTimestamp(nowIso, targetMembership.updatedAt),
        );
        if (!updated) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        let revokedProjectIds: ProjectId[] = [];
        if (targetMembership.role === "admin" && updated.role !== "admin") {
          const projects = await repos.projects.listByWorkspace(workspaceId);
          for (const project of projects) {
            const pm = await repos.projects.findMembership(
              project.id,
              targetUserId,
            );
            if (pm?.role !== "admin") {
              revokedProjectIds.push(project.id);
            }
          }
        }
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.member.role_updated",
          action: "workspace.member.role_update",
          outcome: "succeeded",
          actor,
          targetType: "user",
          targetId: targetUserId,
          reasonCode: null,
          payload: {
            workspaceId,
            userId: targetUserId,
            role: updated.role,
            previousRole: targetMembership.role,
          },
        });
        await appendRealtimeChange(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.member.updated",
          targetType: "user",
          targetId: targetUserId,
          actor,
          payload: { userId: targetUserId, role: updated.role },
        });
        return ok({
          response: {
            contractVersion: CONTRACT_VERSION,
            member: toWorkspaceMemberDto(updated, targetUser),
          },
          revokeAudit:
            targetMembership.role === "admin" && updated.role !== "admin",
          revokedProjectIds,
        });
      });
      if (result.ok) {
        deps.realtimeHub?.notify(workspaceId);
        if (result.data.revokeAudit && deps.auditLog?.revokeViewerSessions) {
          const revoke = deps.auditLog.revokeViewerSessions;
          await Promise.allSettled([
            revoke({ workspaceId, actorUserId: targetUserId }),
            ...result.data.revokedProjectIds.map((projectId) =>
              revoke({ workspaceId, projectId, actorUserId: targetUserId }),
            ),
          ]);
        }
        return ok(result.data.response);
      }
      return result;
    },

    async removeWorkspaceMember(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      targetUserId: UserId,
      expectedMembershipVersion?: string,
    ): Promise<WorkUseCaseResult<RemoveWorkspaceMemberResponse>> {
      const blocked = await checkAuditBackpressure<RemoveWorkspaceMemberResponse>(
        "workspace.member.remove",
      );
      if (blocked) return blocked;
      const result = await trackedUow.run(async (repos) => {
        // Lock the workspace row so concurrent admin removals/demotions/disables serialize.
        const lockedWorkspace = await (repos.workspaces.findByIdForUpdate
          ? repos.workspaces.findByIdForUpdate(workspaceId)
          : repos.workspaces.findById(workspaceId));
        if (!lockedWorkspace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const actorMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUser.id,
        );
        if (!actorMembership || actorMembership.role !== "admin") {
          const userId = isValidEntityId("usr", targetUserId)
            ? (await repos.memberships.findByWorkspaceAndUser(workspaceId, targetUserId))?.userId
            : null;
          await appendOutbox(repos, {
            workspaceId, projectId: null, actor,
            eventType: "workspace.member.remove.denied",
            action: "workspace.member.remove", outcome: "denied",
            targetType: userId ? "user" : "workspace", targetId: userId ?? workspaceId,
            reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const targetMembership =
          await repos.memberships.findByWorkspaceAndUser(
            workspaceId,
            targetUserId,
          );
        if (!targetMembership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!isMembershipVersion(expectedMembershipVersion)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (expectedMembershipVersion !== membershipVersion(targetMembership)) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const targetUser = await repos.users.findById(targetUserId);
        if (
          targetMembership.role === "admin" &&
          targetUser?.disabledAt === null
        ) {
          const activeAdmins = await repos.memberships.countActiveAdmins(
            workspaceId,
          );
          if (activeAdmins <= 1) {
            await appendOutbox(repos, {
              workspaceId,
              projectId: null,
              eventType: "workspace.member.updated",
              action: "workspace.member.remove",
              outcome: "denied",
              actor,
              targetType: "user",
              targetId: targetUserId,
              reasonCode: "CONFLICT",
              payload: { reasonCode: "LAST_WORKSPACE_ADMIN" },
            });
            return fail(409, "CONFLICT", "error.lastWorkspaceAdmin");
          }
        }
        const projectsInWorkspace =
          await repos.projects.listByWorkspace(workspaceId);
        const revokedProjectIds: ProjectId[] = [];
        for (const project of projectsInWorkspace) {
          if (targetMembership.role === "admin") {
            revokedProjectIds.push(project.id);
          } else {
            const pm = await repos.projects.findMembership(
              project.id,
              targetUserId,
            );
            if (pm?.role === "admin") {
              revokedProjectIds.push(project.id);
            }
          }
        }
        const removed = await repos.memberships.deleteByWorkspaceAndUser(
          workspaceId,
          targetUserId,
        );
        if (!removed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const removedProjectMemberships =
          await repos.projects.deleteMembershipsForUserInWorkspace(
            workspaceId,
            targetUserId,
          );
        const nowMs = deps.clock.now().getTime();
        const revokedDelegations =
          (await repos.workflowApprovals?.revokeAllActiveDelegationsForUser?.({
            workspaceId,
            userId: targetUserId,
            revokedAtMs: nowMs,
          })) ?? [];
        for (const deleg of revokedDelegations) {
          await appendOutbox(repos, {
            workspaceId: deleg.workspaceId,
            projectId: null,
            eventType: "approval.delegation.revoked",
            action: "approval.delegation.revoke",
            outcome: "succeeded",
            actor,
            targetType: "approval_delegation",
            targetId: deleg.id,
            reasonCode: null,
            payload: {
              delegationId: deleg.id,
              from: deleg.fromUserId,
              to: deleg.toUserId,
              revokedAt: nowMs,
              reason: "workspace_member_removed",
            },
          });
        }
        await repos.users.deleteOooDelegationLinksByUser?.(
          targetUserId,
          workspaceId,
        );
        if (revokedDelegations.length > 0) {
          await repos.users.deleteOooDelegationLinksByDelegationIds?.(
            revokedDelegations.map((d) => d.id),
          );
        }
        await repos.portfolios?.deleteUserCapacity?.(workspaceId, targetUserId);
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.member.removed",
          action: "workspace.member.remove",
          outcome: "succeeded",
          actor,
          targetType: "user",
          targetId: targetUserId,
          reasonCode: null,
          payload: {
            workspaceId,
            userId: targetUserId,
            removedProjectMemberships,
          },
        });
        await appendRealtimeChange(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.member.updated",
          targetType: "user",
          targetId: targetUserId,
          actor,
          payload: {
            userId: targetUserId,
            removed: true,
            removedProjectMemberships,
          },
        });
        return ok({
          response: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            removedUserId: targetUserId,
          },
          revokedProjectIds,
        });
      });
      if (result.ok) {
        deps.realtimeHub?.notify(workspaceId);
        if (deps.auditLog?.revokeViewerSessions) {
          const revoke = deps.auditLog.revokeViewerSessions;
          await Promise.allSettled([
            revoke({ workspaceId, actorUserId: targetUserId }),
            ...result.data.revokedProjectIds.map((projectId) =>
              revoke({ workspaceId, projectId, actorUserId: targetUserId }),
            ),
          ]);
        }
        return ok(result.data.response);
      }
      return result;
    },

    async createWorkspaceInvitation(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      input: CreateWorkspaceInvitationRequest,
    ): Promise<WorkUseCaseResult<CreateWorkspaceInvitationResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const email = normalizeValidEmail(input.email);
      if (!email) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const role = input.role ?? "member";
      if (typeof role !== "string" || !isValidWorkspaceRole(role)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const ttlHours = normalizeTtl(
        input.ttlHours,
        DEFAULT_INVITATION_TTL_HOURS,
        MAX_INVITATION_TTL_HOURS,
      );
      if (ttlHours === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked =
        await checkAuditBackpressure<CreateWorkspaceInvitationResponse>(
          "workspace.invitation.create",
        );
      if (blocked) return blocked;
      const now = deps.clock.now();
      const nowIso = now.toISOString();
      const expiresAt = isoAfterMs(now, ttlHours * 60 * 60_000);
      const token = generateOpaqueToken();
      const tokenHash = await sha256Hex(token);

      return trackedUow.run(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const actorMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUser.id,
        );
        if (!actorMembership || actorMembership.role !== "admin") {
          if (actorMembership || await repos.workspaces.findById(workspaceId)) {
            await appendOutbox(repos, {
              workspaceId, projectId: null, actor,
              eventType: "workspace.invitation.create.denied",
              action: "workspace.invitation.create", outcome: "denied",
              targetType: "workspace", targetId: workspaceId,
              reasonCode: "FORBIDDEN", payload: {},
            });
          }
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const invitation = await repos.workspaceInvitations.create({
          id: deps.idGenerator.next("inv") as InvitationId,
          workspaceId,
          email,
          role,
          tokenHash,
          invitedBy: actorUser.id,
          expiresAt,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.invitation.created",
          action: "workspace.invitation.create",
          outcome: "succeeded",
          actor,
          targetType: "invitation",
          targetId: invitation.id,
          reasonCode: null,
          payload: {
            invitationId: invitation.id,
            email: invitation.email,
            role: invitation.role,
            expiresAt: invitation.expiresAt,
          },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          invitation: toWorkspaceInvitationDto(invitation),
          token,
        });
      });
    },

    async listWorkspaceInvitations(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
    ): Promise<WorkUseCaseResult<WorkspaceInvitationListResponse>> {
      return trackedUow.run(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const actorMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUser.id,
        );
        if (!actorMembership || actorMembership.role !== "admin") {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const invitations =
          await repos.workspaceInvitations.listByWorkspace(workspaceId);
        return ok({
          contractVersion: CONTRACT_VERSION,
          workspaceId,
          invitations: invitations.map(toWorkspaceInvitationDto),
        });
      });
    },

    async revokeWorkspaceInvitation(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      invitationId: InvitationId,
    ): Promise<WorkUseCaseResult<RevokeWorkspaceInvitationResponse>> {
      const nowIso = deps.clock.now().toISOString();
      return trackedUow.run(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const actorMembership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          actorUser.id,
        );
        if (!actorMembership || actorMembership.role !== "admin") {
          if (actorMembership) await appendOutbox(repos, {
            workspaceId, projectId: null, actor,
            eventType: "workspace.invitation.revoke.denied", action: "workspace.invitation.revoke", outcome: "denied",
            targetType: "workspace", targetId: workspaceId, reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const invitation =
          await repos.workspaceInvitations.findById(invitationId);
        if (!invitation || invitation.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const revoked = await repos.workspaceInvitations.revokeById(
          invitationId,
          nowIso,
        );
        if (!revoked) {
          return fail(409, "CONFLICT", "error.invitationNotRevocable");
        }
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.invitation.revoked",
          action: "workspace.invitation.revoke",
          outcome: "succeeded",
          actor,
          targetType: "invitation",
          targetId: revoked.id,
          reasonCode: null,
          payload: { invitationId: revoked.id, email: revoked.email },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          invitationId: revoked.id,
          revoked: true,
        });
      });
    },

    async acceptInvitation(
      input: AcceptInvitationRequest & { existingActor?: AuditActorContext },
      authInput?: AuthPort,
    ): Promise<WorkUseCaseResult<AcceptInvitationResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const token =
        typeof input.token === "string" ? input.token.trim() : "";
      if (!token) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<AcceptInvitationResponse>(
        "workspace.invitation.accept",
      );
      if (blocked) return blocked;
      const nowIso = deps.clock.now().toISOString();

      if (input.existingActor) {
        const actor = input.existingActor;
        const result = await runWorkTx(trackedUow, async (repos) => {
          const actorUser = actor.userId
            ? await repos.users.findById(actor.userId)
            : null;
          if (!isActiveUser(actorUser)) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          const invitation = await findUsableInvitationByToken(
            repos,
            token,
            nowIso,
          );
          if (!invitation) {
            await appendOutbox(repos, {
              workspaceId: null,
              projectId: null,
              eventType: "workspace.invitation.denied",
              action: "workspace.invitation.accept",
              outcome: "denied",
              actor,
              targetType: "invitation",
              targetId: null,
              reasonCode: "FORBIDDEN",
              payload: { reasonCode: "INVALID_OR_EXPIRED" },
            });
            return fail(403, "FORBIDDEN", "error.invitationInvalid");
          }
          if (normalizeEmail(invitation.email) !== normalizeEmail(actorUser.email)) {
            await appendOutbox(repos, {
              workspaceId: invitation.workspaceId,
              projectId: null,
              eventType: "workspace.invitation.denied",
              action: "workspace.invitation.accept",
              outcome: "denied",
              actor,
              targetType: "invitation",
              targetId: invitation.id,
              reasonCode: "FORBIDDEN",
              payload: { reasonCode: "EMAIL_MISMATCH" },
            });
            return fail(403, "FORBIDDEN", "error.invitationEmailMismatch");
          }
          const workspace = await repos.workspaces.findById(
            invitation.workspaceId,
          );
          if (!workspace) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const existingMembership =
            await repos.memberships.findByWorkspaceAndUser(
              workspace.id,
              actorUser.id,
            );
          if (existingMembership) {
            return fail(409, "CONFLICT", "error.alreadyWorkspaceMember");
          }
          const consumed = await repos.workspaceInvitations.consumeById(
            invitation.id,
            nowIso,
            actorUser.id,
          );
          if (!consumed) {
            return fail(403, "FORBIDDEN", "error.invitationInvalid");
          }
          const membership = await repos.memberships.create({
            id: deps.idGenerator.next("mbr"),
            workspaceId: workspace.id,
            userId: actorUser.id,
            role: consumed.role,
            createdAt: nowIso,
          });
          await appendOutbox(repos, {
            workspaceId: workspace.id,
            projectId: null,
            eventType: "workspace.invitation.accepted",
            action: "workspace.invitation.accept",
            outcome: "succeeded",
            actor,
            targetType: "invitation",
            targetId: consumed.id,
            reasonCode: null,
            payload: {
              invitationId: consumed.id,
              workspaceId: workspace.id,
              userId: actorUser.id,
              role: consumed.role,
            },
          });
          await appendOutbox(repos, {
            workspaceId: workspace.id,
            projectId: null,
            eventType: "workspace.member.added",
            action: "workspace.member.add",
            outcome: "succeeded",
            actor,
            targetType: "user",
            targetId: actorUser.id,
            reasonCode: null,
            payload: {
              workspaceId: workspace.id,
              userId: actorUser.id,
              role: membership.role,
              invitationId: consumed.id,
            },
          });
          await appendRealtimeChange(repos, {
            workspaceId: workspace.id,
            projectId: null,
            eventType: "workspace.member.updated",
            targetType: "user",
            targetId: actorUser.id,
            actor,
            payload: { userId: actorUser.id, role: membership.role },
          });
          return ok({
            contractVersion: CONTRACT_VERSION,
            workspace: {
              id: workspace.id,
              slug: workspace.slug,
              name: workspace.name,
            },
            membership: { id: membership.id, role: membership.role },
            user: toAuthUserSummary(actorUser),
          });
        });
        if (result.ok) {
          deps.realtimeHub?.notify(result.data.workspace.id);
        }
        return result;
      }

      const displayName = normalizeName(input.displayName);
      const password = normalizePassword(input.password);
      if (!displayName || !password) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const auth = requireAuth(authInput);
      const createCredentialUser = requireCreateCredentialUser(auth);

      const precheck = await trackedUow.run(async (repos) => {
        const invitation = await findUsableInvitationByToken(
          repos,
          token,
          nowIso,
        );
        if (!invitation) {
          await appendOutbox(repos, {
            workspaceId: null,
            projectId: null,
            eventType: "workspace.invitation.denied",
            action: "workspace.invitation.accept",
            outcome: "denied",
            actor: ANONYMOUS_ACTOR,
            targetType: "invitation",
            targetId: null,
            reasonCode: "FORBIDDEN",
            payload: { reasonCode: "INVALID_OR_EXPIRED" },
          });
          return {
            ok: false as const,
            failure: fail<AcceptInvitationResponse>(
              403,
              "FORBIDDEN",
              "error.invitationInvalid",
            ),
          };
        }
        const workspace = await repos.workspaces.findById(
          invitation.workspaceId,
        );
        if (!workspace) {
          return {
            ok: false as const,
            failure: fail<AcceptInvitationResponse>(
              404,
              "NOT_FOUND",
              "error.notFound",
            ),
          };
        }
        const existingUser = await repos.users.findByEmail(invitation.email);
        if (existingUser) {
          await appendOutbox(repos, {
            workspaceId: workspace.id,
            projectId: null,
            eventType: "workspace.invitation.denied",
            action: "workspace.invitation.accept",
            outcome: "denied",
            actor: ANONYMOUS_ACTOR,
            targetType: "invitation",
            targetId: invitation.id,
            reasonCode: "CONFLICT",
            payload: { reasonCode: "USER_ALREADY_EXISTS" },
          });
          return {
            ok: false as const,
            failure: fail<AcceptInvitationResponse>(
              409,
              "CONFLICT",
              "error.userExists",
            ),
          };
        }
        return { ok: true as const, invitation };
      });
      if (!precheck.ok) {
        return precheck.failure;
      }

      // AuthPort must run outside the transaction (single-connection SQLite).
      let identity: AuthCredentialIdentity;
      try {
        identity = await createCredentialUser({
          email: precheck.invitation.email,
          displayName,
          password,
          emailVerified: true,
        });
      } catch (error) {
        if (isUniqueViolationError(error)) {
          return fail(409, "CONFLICT", "error.userExists");
        }
        throw error;
      }

      let result: WorkUseCaseResult<AcceptInvitationResponse>;
      try {
        result = await runWorkTx<AcceptInvitationResponse>(
          trackedUow,
          async (repos) => {
            const invitation = await repos.workspaceInvitations.findById(
              precheck.invitation.id,
            );
            if (!invitation || !isUsableInvitation(invitation, nowIso)) {
              return fail<AcceptInvitationResponse>(
                403,
                "FORBIDDEN",
                "error.invitationInvalid",
              );
            }
            const workspace = await repos.workspaces.findById(
              invitation.workspaceId,
            );
            if (!workspace) {
              return fail<AcceptInvitationResponse>(
                404,
                "NOT_FOUND",
                "error.notFound",
              );
            }
            const existingUser = await repos.users.findByEmail(
              invitation.email,
            );
            if (existingUser) {
              return fail<AcceptInvitationResponse>(
                409,
                "CONFLICT",
                "error.userExists",
              );
            }
            const user = await repos.users.create({
              id: deps.idGenerator.next("usr"),
              email: invitation.email,
              displayName,
              createdAt: nowIso,
            });
            await repos.users.linkAuthIdentity({
              authProvider: identity.authProvider,
              authSubject: identity.authSubject,
              userId: user.id,
              createdAt: nowIso,
            });
            const consumed = await repos.workspaceInvitations.consumeById(
              invitation.id,
              nowIso,
              user.id,
            );
            if (!consumed) {
              throw new RollbackWorkResultError(
                fail<AcceptInvitationResponse>(
                  403,
                  "FORBIDDEN",
                  "error.invitationInvalid",
                ),
              );
            }
            const membership = await repos.memberships.create({
              id: deps.idGenerator.next("mbr"),
              workspaceId: workspace.id,
              userId: user.id,
              role: consumed.role,
              createdAt: nowIso,
            });
            await appendOutbox(repos, {
              workspaceId: workspace.id,
              projectId: null,
              eventType: "workspace.invitation.accepted",
              action: "workspace.invitation.accept",
              outcome: "succeeded",
              actor: actorForUser(user),
              targetType: "invitation",
              targetId: consumed.id,
              reasonCode: null,
              payload: {
                invitationId: consumed.id,
                workspaceId: workspace.id,
                userId: user.id,
                role: consumed.role,
              },
            });
            await appendOutbox(repos, {
              workspaceId: workspace.id,
              projectId: null,
              eventType: "workspace.member.added",
              action: "workspace.member.add",
              outcome: "succeeded",
              actor: actorForUser(user),
              targetType: "user",
              targetId: user.id,
              reasonCode: null,
              payload: {
                workspaceId: workspace.id,
                userId: user.id,
                role: membership.role,
                invitationId: consumed.id,
              },
            });
            await appendRealtimeChange(repos, {
              workspaceId: workspace.id,
              projectId: null,
              eventType: "workspace.member.updated",
              targetType: "user",
              targetId: user.id,
              actor: actorForUser(user),
              payload: { userId: user.id, role: membership.role },
            });
            return ok<AcceptInvitationResponse>({
              contractVersion: CONTRACT_VERSION,
              workspace: {
                id: workspace.id,
                slug: workspace.slug,
                name: workspace.name,
              },
              membership: { id: membership.id, role: membership.role },
              user: toAuthUserSummary(user),
            });
          },
        );
      } catch (error) {
        await deleteCredentialBestEffort(auth, identity);
        if (isUniqueViolationError(error)) {
          return fail(409, "CONFLICT", "error.userExists");
        }
        throw error;
      }
      if (!result.ok) {
        await deleteCredentialBestEffort(auth, identity);
        return result;
      }
      deps.realtimeHub?.notify(result.data.workspace.id);
      return result;
    },

    async completeInvitedSignUp(input: {
      authProvider: string;
      authSubject: string;
      email: string;
      emailVerified: boolean;
      name: string;
      inviteToken: string;
    }): Promise<WorkUseCaseResult<AcceptInvitationResponse>> {
      const normalizedEmail = normalizeValidEmail(input.email);
      const token =
        typeof input.inviteToken === "string" ? input.inviteToken.trim() : "";
      if (!normalizedEmail || !token) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<AcceptInvitationResponse>(
        "workspace.invitation.accept",
      );
      if (blocked) return blocked;
      const nowIso = deps.clock.now().toISOString();

      const result = await runWorkTx(trackedUow, async (repos) => {
        const invitation = await findUsableInvitationByToken(
          repos,
          token,
          nowIso,
        );
        if (
          !invitation ||
          normalizeEmail(invitation.email) !== normalizedEmail
        ) {
          return fail(403, "FORBIDDEN", "error.invitationInvalid");
        }
        const workspace = await repos.workspaces.findById(
          invitation.workspaceId,
        );
        if (!workspace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        let user = await repos.users.findByAuthIdentity(
          input.authProvider,
          input.authSubject,
        );
        if (user) {
          if (user.disabledAt != null) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          if (normalizeEmail(user.email) !== normalizedEmail) {
            return fail(403, "FORBIDDEN", "error.invitationEmailMismatch");
          }
        } else {
          const existingByEmail = await repos.users.findByEmail(normalizedEmail);
          if (existingByEmail) {
            if (existingByEmail.disabledAt != null) {
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (!input.emailVerified) {
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            user = existingByEmail;
          } else {
            const displayName = input.name.trim() || normalizedEmail;
            user = await repos.users.create({
              id: deps.idGenerator.next("usr"),
              email: normalizedEmail,
              displayName,
              createdAt: nowIso,
            });
          }
          await repos.users.linkAuthIdentity({
            authProvider: input.authProvider,
            authSubject: input.authSubject,
            userId: user.id,
            createdAt: nowIso,
          });
        }

        const existingMembership =
          await repos.memberships.findByWorkspaceAndUser(
            workspace.id,
            user.id,
          );
        if (existingMembership) {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.alreadyWorkspaceMember"),
          );
        }
        const consumed = await repos.workspaceInvitations.consumeById(
          invitation.id,
          nowIso,
          user.id,
        );
        if (!consumed) {
          throw new RollbackWorkResultError(
            fail(403, "FORBIDDEN", "error.invitationInvalid"),
          );
        }
        const membership = await repos.memberships.create({
          id: deps.idGenerator.next("mbr"),
          workspaceId: workspace.id,
          userId: user.id,
          role: invitation.role,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId: workspace.id,
          projectId: null,
          eventType: "workspace.invitation.accepted",
          action: "workspace.invitation.accept",
          outcome: "succeeded",
          actor: actorForUser(user),
          targetType: "invitation",
          targetId: invitation.id,
          reasonCode: null,
          payload: {
            invitationId: invitation.id,
            workspaceId: workspace.id,
            userId: user.id,
            role: membership.role,
          },
        });
        await appendRealtimeChange(repos, {
          workspaceId: workspace.id,
          projectId: null,
          eventType: "workspace.member.updated",
          targetType: "user",
          targetId: user.id,
          actor: actorForUser(user),
          payload: { userId: user.id, role: membership.role },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          workspace: {
            id: workspace.id,
            slug: workspace.slug,
            name: workspace.name,
          },
          membership: {
            id: membership.id,
            role: membership.role,
          },
          user: toAuthUserSummary(user),
        });
      });

      if (result.ok) {
        deps.realtimeHub?.notify(result.data.workspace.id);
      }
      return result;
    },

    async consumeInvitationForUser(
      userId: UserId,
      email: string,
      inviteToken: string,
    ): Promise<WorkUseCaseResult<AcceptInvitationResponse>> {
      const normalizedEmail = normalizeValidEmail(email);
      const token =
        typeof inviteToken === "string" ? inviteToken.trim() : "";
      if (!normalizedEmail || !token) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<AcceptInvitationResponse>(
        "workspace.invitation.accept",
      );
      if (blocked) return blocked;
      const nowIso = deps.clock.now().toISOString();

      const result = await trackedUow.run(async (repos) => {
        const user = await repos.users.findById(userId);
        if (!isActiveUser(user)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (normalizeEmail(user.email) !== normalizedEmail) {
          return fail(403, "FORBIDDEN", "error.invitationEmailMismatch");
        }
        const invitation = await findUsableInvitationByToken(
          repos,
          token,
          nowIso,
        );
        if (
          !invitation ||
          normalizeEmail(invitation.email) !== normalizedEmail
        ) {
          await appendOutbox(repos, {
            workspaceId: invitation?.workspaceId ?? null,
            projectId: null,
            eventType: "workspace.invitation.denied",
            action: "workspace.invitation.accept",
            outcome: "denied",
            actor: actorForUser(user),
            targetType: "invitation",
            targetId: invitation?.id ?? null,
            reasonCode: "FORBIDDEN",
            payload: { reasonCode: "INVALID_OR_EMAIL_MISMATCH" },
          });
          return fail(403, "FORBIDDEN", "error.invitationInvalid");
        }
        const workspace = await repos.workspaces.findById(
          invitation.workspaceId,
        );
        if (!workspace) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const existingMembership =
          await repos.memberships.findByWorkspaceAndUser(
            workspace.id,
            user.id,
          );
        if (existingMembership) {
          return fail(409, "CONFLICT", "error.alreadyWorkspaceMember");
        }
        const consumed = await repos.workspaceInvitations.consumeById(
          invitation.id,
          nowIso,
          user.id,
        );
        if (!consumed) {
          return fail(403, "FORBIDDEN", "error.invitationInvalid");
        }
        const membership = await repos.memberships.create({
          id: deps.idGenerator.next("mbr"),
          workspaceId: workspace.id,
          userId: user.id,
          role: consumed.role,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId: workspace.id,
          projectId: null,
          eventType: "workspace.invitation.accepted",
          action: "workspace.invitation.accept",
          outcome: "succeeded",
          actor: actorForUser(user),
          targetType: "invitation",
          targetId: consumed.id,
          reasonCode: null,
          payload: {
            invitationId: consumed.id,
            workspaceId: workspace.id,
            userId: user.id,
            role: consumed.role,
          },
        });
        await appendOutbox(repos, {
          workspaceId: workspace.id,
          projectId: null,
          eventType: "workspace.member.added",
          action: "workspace.member.add",
          outcome: "succeeded",
          actor: actorForUser(user),
          targetType: "user",
          targetId: user.id,
          reasonCode: null,
          payload: {
            workspaceId: workspace.id,
            userId: user.id,
            role: membership.role,
            invitationId: consumed.id,
          },
        });
        await appendRealtimeChange(repos, {
          workspaceId: workspace.id,
          projectId: null,
          eventType: "workspace.member.updated",
          targetType: "user",
          targetId: user.id,
          actor: actorForUser(user),
          payload: { userId: user.id, role: membership.role },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          workspace: {
            id: workspace.id,
            slug: workspace.slug,
            name: workspace.name,
          },
          membership: { id: membership.id, role: membership.role },
          user: toAuthUserSummary(user),
        });
      });
      if (result.ok) {
        deps.realtimeHub?.notify(result.data.workspace.id);
      }
      return result;
    },

    async listProjectMembers(
      actor: AuditActorContext,
      projectId: ProjectId,
    ): Promise<WorkUseCaseResult<ProjectMemberListResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      return trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const actorRole = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(actorRole),
          entryPoint: "list",
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const workspaceMemberships =
          await repos.memberships.listByWorkspace(project.workspaceId);
        const projectMemberships = await repos.projects.listMemberships(
          project.id,
        );
        const workspaceRoles = new Map<UserId, WorkspaceRole>();
        for (const membership of workspaceMemberships) {
          workspaceRoles.set(membership.userId, membership.role);
        }
        const projectRoles = new Map<UserId, ProjectRole>();
        const versions = new Map(projectMemberships.map(m => [m.userId, membershipVersion(m)]));
        for (const membership of projectMemberships) {
          projectRoles.set(membership.userId, membership.role);
        }
        const candidateIds = new Set<UserId>();
        for (const membership of workspaceMemberships) {
          if (project.visibility === "workspace") {
            candidateIds.add(membership.userId);
          } else if (membership.role === "admin") {
            candidateIds.add(membership.userId);
          }
        }
        for (const userId of projectRoles.keys()) {
          candidateIds.add(userId);
        }
        const usersById = await repos.users.findByIds(
          Array.from(candidateIds),
        );
        const nowMs = deps.clock.now().getTime();
        const members: ProjectMemberDto[] = [];
        for (const userId of candidateIds) {
          const user = usersById.get(userId);
          const workspaceRole = workspaceRoles.get(userId) ?? null;
          if (!user || user.disabledAt != null || workspaceRole === null) {
            continue;
          }
          const projectRole = projectRoles.get(userId) ?? null;
          const dto = toProjectMemberDto({
            ...(versions.has(userId) ? { membershipVersion: versions.get(userId)! } : {}),
            user,
            workspaceRole,
            projectRole,
            projectVisibility: project.visibility,
            nowMs,
          });
          if (dto.effectiveRole === null) {
            continue;
          }
          members.push(dto);
        }
        members.sort((a, b) => {
          if (a.displayName !== b.displayName) {
            return a.displayName < b.displayName ? -1 : 1;
          }
          return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
        });
        const [reports] = await repos.portfolios.planning([project.id], "reports");
        const rawLeadId = (reports?.content as Reports | undefined)?.profile?.leadId ?? null;
        const leadId =
          rawLeadId && members.some((member) => member.userId === rawLeadId && member.assignable)
            ? rawLeadId
            : null;
        return ok({
          contractVersion: CONTRACT_VERSION,
          projectId: project.id,
          visibility: project.visibility,
          members,
          leadId,
          ...(canManageProject(actorRole) ? { leadRevision: reports?.revision ?? 0 } : {}),
        });
      });
    },

    async updateProjectLead(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: UpdateProjectLeadRequest,
    ): Promise<WorkUseCaseResult<UpdateProjectLeadResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        Object.keys(input).some((key) => key !== "leadId" && key !== "expectedRevision")
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const { leadId, expectedRevision } = input;
      if (leadId !== null && (typeof leadId !== "string" || !isValidEntityId("usr", leadId))) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        expectedRevision !== undefined &&
        (typeof expectedRevision !== "number" ||
          !Number.isInteger(expectedRevision) ||
          expectedRevision < 0)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<UpdateProjectLeadResponse>(
        "project.lead.update",
      );
      if (blocked) return blocked;
      return runWorkTx<UpdateProjectLeadResponse>(trackedUow, async (repos) => {
        const project = await repos.projects.findByIdIncludingLifecycle(
          projectId,
          true,
        );
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role) && role !== null,
        });
        if (!readAuthz.allowed || role === null || project.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
        });
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.updated",
            action: "project.lead.update",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (project.archivedAt !== null) {
          return fail(409, "CONFLICT", "error.projectArchived");
        }
        if (leadId !== null) {
          const leadUser = await repos.users.findById(leadId);
          if (!isActiveUser(leadUser)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          const leadContext = await resolveActorProjectContext(repos, leadId, project);
          if (!leadContext || !canWriteProjectTasks(leadContext.role)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }
        const [reports] = await repos.portfolios.planning([project.id], "reports");
        const reportRevision = reports?.revision ?? 0;
        if (expectedRevision === undefined) return fail(400, "VALIDATION_ERROR", "error.validation");
        if (expectedRevision !== reportRevision) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: reportRevision,
          });
        }
        const data = (reports?.content as Reports | undefined) ?? {
          draft: null,
          published: [],
        };
        const nextData: Reports = {
          ...data,
          profile: {
            priority: data.profile?.priority ?? null,
            leadId,
          },
        };
        const saved = await repos.portfolios.savePlan({
          projectId: project.id,
          kind: "reports",
          revision: reportRevision,
          content: nextData,
        });
        if (!saved) {
          return fail(409, "VERSION_CONFLICT", "error.conflict", {
            currentVersion: reportRevision,
          });
        }
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.updated",
          action: "project.lead.update",
          outcome: "succeeded",
          actor,
          targetType: "project",
          targetId: project.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            changes: ["leadId"],
            leadId,
          },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          projectId: project.id,
          leadId,
          leadRevision: reportRevision + 1,
        });
      });
    },

    async upsertProjectMember(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: UpsertProjectMemberRequest,
    ): Promise<WorkUseCaseResult<ProjectMemberResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const targetUserId =
        typeof input.userId === "string" ? input.userId.trim() : "";
      if (!isValidEntityId("usr", targetUserId)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const role = input.role;
      if (typeof role !== "string" || !isValidProjectRole(role)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<ProjectMemberResponse>(
        "project.member.upsert",
      );
      if (blocked) return blocked;
      const nowIso = deps.clock.now().toISOString();
      let notifyWorkspaceId: WorkspaceId | null = null;
      const result = await trackedUow.run(async (repos) => {
        const resolved = await resolveManagedProject(
          repos,
          actor,
          projectId,
          "project.member.updated",
          true,
        );
        if (!resolved.ok) {
          return resolved.failure;
        }
        const { project } = resolved;
        const targetMembership = await repos.memberships.findByWorkspaceAndUser(
          project.workspaceId,
          targetUserId,
        );
        if (!targetMembership) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const targetUser = await repos.users.findById(targetUserId);
        if (!isActiveUser(targetUser)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const existing = await repos.projects.findMembership(
          project.id,
          targetUserId,
        );
        if (existing) return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        const membership = await repos.projects.upsertMembership({
          id: deps.idGenerator.next("mbr"),
          projectId: project.id,
          userId: targetUserId,
          role,
          createdAt: nowIso,
        });
        await clearInvalidProjectLeadInTx(repos, project, targetUserId);
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.member.updated",
          action: "project.member.upsert",
          outcome: "succeeded",
          actor,
          targetType: "user",
          targetId: targetUserId,
          reasonCode: null,
          payload: {
            projectId: project.id,
            userId: targetUserId,
            role: membership.role,
            previousRole: null,
          },
        });
        await appendRealtimeChange(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.member.updated",
          targetType: "user",
          targetId: targetUserId,
          actor,
          payload: {
            projectId: project.id,
            userId: targetUserId,
            role: membership.role,
          },
        });
        notifyWorkspaceId = project.workspaceId;
        return ok({
          response: {
            contractVersion: CONTRACT_VERSION,
            member: toProjectMemberDto({
              membershipVersion: membershipVersion(membership),
              user: targetUser,
              workspaceRole: targetMembership.role,
              projectRole: membership.role,
              projectVisibility: project.visibility,
            }),
          },
        });
      });
      if (result.ok && notifyWorkspaceId) deps.realtimeHub?.notify(notifyWorkspaceId);
      return result.ok ? ok(result.data.response) : result;
    },

    async updateProjectMemberRole(
      actor: AuditActorContext,
      projectId: ProjectId,
      targetUserId: UserId,
      input: UpdateProjectMemberRoleRequest,
    ): Promise<WorkUseCaseResult<ProjectMemberResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const role = input.role;
      if (typeof role !== "string" || !isValidProjectRole(role)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const blocked = await checkAuditBackpressure<ProjectMemberResponse>(
        "project.member.role.update",
      );
      if (blocked) return blocked;
      const nowIso = deps.clock.now().toISOString();
      let notifyWorkspaceId: WorkspaceId | null = null;
      const result = await trackedUow.run(async (repos) => {
        const resolved = await resolveManagedProject(
          repos,
          actor,
          projectId,
          "project.member.updated",
          true,
        );
        if (!resolved.ok) {
          return resolved.failure;
        }
        const { project } = resolved;
        const existing = await repos.projects.findMembership(
          project.id,
          targetUserId,
        );
        if (!existing) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!isMembershipVersion(input.expectedMembershipVersion)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (input.expectedMembershipVersion !== membershipVersion(existing)) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        const targetMembership = await repos.memberships.findByWorkspaceAndUser(
          project.workspaceId,
          targetUserId,
        );
        const targetUser = await repos.users.findById(targetUserId);
        if (!targetMembership || !isActiveUser(targetUser)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const membership = await repos.projects.upsertMembership({
          id: existing.id,
          projectId: project.id,
          userId: targetUserId,
          role,
          createdAt: nextTimestamp(nowIso, existing.updatedAt),
        });
        await clearInvalidProjectLeadInTx(repos, project, targetUserId);
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.member.updated",
          action: "project.member.role_update",
          outcome: "succeeded",
          actor,
          targetType: "user",
          targetId: targetUserId,
          reasonCode: null,
          payload: {
            projectId: project.id,
            userId: targetUserId,
            role: membership.role,
            previousRole: existing.role,
          },
        });
        await appendRealtimeChange(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.member.updated",
          targetType: "user",
          targetId: targetUserId,
          actor,
          payload: {
            projectId: project.id,
            userId: targetUserId,
            role: membership.role,
          },
        });
        notifyWorkspaceId = project.workspaceId;
        return ok({
          response: {
            contractVersion: CONTRACT_VERSION,
            member: toProjectMemberDto({
              membershipVersion: membershipVersion(membership),
              user: targetUser,
              workspaceRole: targetMembership.role,
              projectRole: membership.role,
              projectVisibility: project.visibility,
            }),
          },
          revokeAudit:
            existing.role === "admin" &&
            membership.role !== "admin" &&
            targetMembership.role !== "admin",
        });
      });
      if (result.ok && notifyWorkspaceId) {
        deps.realtimeHub?.notify(notifyWorkspaceId);
        if (result.data.revokeAudit && deps.auditLog?.revokeViewerSessions) {
          await deps.auditLog
            .revokeViewerSessions({
              workspaceId: notifyWorkspaceId,
              projectId,
              actorUserId: targetUserId,
            })
            .catch(() => undefined);
        }
      }
      return result.ok ? ok(result.data.response) : result;
    },

    async removeProjectMember(
      actor: AuditActorContext,
      projectId: ProjectId,
      targetUserId: UserId,
      expectedMembershipVersion?: string,
    ): Promise<WorkUseCaseResult<RemoveProjectMemberResponse>> {
      const blocked = await checkAuditBackpressure<RemoveProjectMemberResponse>(
        "project.member.remove",
      );
      if (blocked) return blocked;
      let notifyWorkspaceId: WorkspaceId | null = null;
      const result = await trackedUow.run(async (repos) => {
        const resolved = await resolveManagedProject(
          repos,
          actor,
          projectId,
          "project.member.updated",
          true,
        );
        if (!resolved.ok) {
          return resolved.failure;
        }
        const { project } = resolved;
        const existing = await repos.projects.findMembership(
          project.id,
          targetUserId,
        );
        if (!existing) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!isMembershipVersion(expectedMembershipVersion)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (expectedMembershipVersion !== membershipVersion(existing)) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        await repos.projects.deleteMembership(project.id, targetUserId);
        await clearInvalidProjectLeadInTx(repos, project, targetUserId);
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.member.updated",
          action: "project.member.remove",
          outcome: "succeeded",
          actor,
          targetType: "user",
          targetId: targetUserId,
          reasonCode: null,
          payload: {
            projectId: project.id,
            userId: targetUserId,
            removed: true,
            previousRole: existing.role,
          },
        });
        await appendRealtimeChange(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.member.updated",
          targetType: "user",
          targetId: targetUserId,
          actor,
          payload: {
            projectId: project.id,
            userId: targetUserId,
            removed: true,
          },
        });
        notifyWorkspaceId = project.workspaceId;
        return ok({
          response: {
            contractVersion: CONTRACT_VERSION,
            projectId: project.id,
            removedUserId: targetUserId,
          },
          revokeAudit: existing.role === "admin",
        });
      });
      if (result.ok && notifyWorkspaceId) {
        deps.realtimeHub?.notify(notifyWorkspaceId);
        if (result.data.revokeAudit && deps.auditLog?.revokeViewerSessions) {
          await deps.auditLog
            .revokeViewerSessions({
              workspaceId: notifyWorkspaceId,
              projectId,
              actorUserId: targetUserId,
            })
            .catch(() => undefined);
        }
      }
      return result.ok ? ok(result.data.response) : result;
    },

    async createProjectStatus(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: CreateProjectStatusRequest,
    ): Promise<WorkUseCaseResult<CreateProjectStatusResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = typeof input.name === "string" ? input.name.trim() : "";
      if (name.length === 0 || name.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const category = input.category;
      if (
        (input.color !== undefined && !isCustomFieldOptionColor(input.color)) ||
        typeof category !== "string" ||
        !isValidStatusCategory(category)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.position !== undefined &&
        (typeof input.position !== "number" ||
          !Number.isInteger(input.position) ||
          input.position < 0)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const nowIso = deps.clock.now().toISOString();
      return trackedUow.run(async (repos) => {
        const resolved = await resolveManagedProject(
          repos,
          actor,
          projectId,
          "project.status.created",
          // Serialize the limit check, position allocation and complete option
          // snapshot with other status edits and custom field creation.
          true,
        );
        if (!resolved.ok) {
          return resolved.failure;
        }
        const { project } = resolved;
        const existing = await repos.statuses.listByProject(project.id);
        if (input.expectedFieldId !== undefined && input.expectedFieldId !== (existing[0]?.fieldId ?? null)) {
          return fail(409, "VERSION_CONFLICT", "error.conflict");
        }
        if (!existing.length && (await repos.statuses.isDetached?.(project.id) ||
            await repos.customFields.countActiveDefinitionsByProject(project.id) >= MAX_CUSTOM_FIELDS_PER_PROJECT)) {
          return fail(409, "CONFLICT", "error.conflict");
        }
        if (existing.length >= MAX_CUSTOM_FIELD_OPTIONS) return fail(400, "VALIDATION_ERROR", "error.validation");
        if (existing.some(status => status.name === name)) {
          return fail(409, "CONFLICT", "error.statusNameTaken");
        }
        const position =
          input.position ??
          existing.reduce(
            (max, status) => Math.max(max, status.position),
            -1,
          ) + 1;
        const status = await repos.statuses.create({
          id: deps.idGenerator.next("sts"),
          workspaceId: project.workspaceId,
          projectId: project.id,
          name,
          category: category as StatusCategory,
          color: input.color,
          position,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.status.created",
          action: "project.status.create",
          outcome: "succeeded",
          actor,
          targetType: "status",
          targetId: status.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            statusId: status.id,
            name: status.name,
            category: status.category,
            position: status.position,
          },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          status: toStatusDto(status),
          statuses: (await repos.statuses.listByProject(project.id)).map(toStatusDto),
        });
      });
    },

    async issuePasswordResetToken(
      actor: AuditActorContext,
      workspaceId: WorkspaceId | null,
      targetUserId: UserId,
      input: IssuePasswordResetTokenRequest = {},
    ): Promise<WorkUseCaseResult<IssuePasswordResetTokenResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const ttlMinutes = normalizeTtl(
        input.ttlMinutes,
        DEFAULT_PASSWORD_RESET_TTL_MINUTES,
        MAX_PASSWORD_RESET_TTL_MINUTES,
      );
      if (ttlMinutes === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const now = deps.clock.now();
      const nowIso = now.toISOString();
      const expiresAt = isoAfterMs(now, ttlMinutes * 60_000);
      const token = generateOpaqueToken();
      const tokenHash = await sha256Hex(token);

      return trackedUow.run(async (repos) => {
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (workspaceId !== null) {
          const workspace = await repos.workspaces.findById(workspaceId);
          if (!workspace) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
        } else if (!actorUser.isInstanceAdmin) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        // Lock the target user row so concurrent reset-token issuances serialize
        // revoking previous unused tokens with inserting the replacement token.
        const targetUser = await (repos.users.findByIdForUpdate
          ? repos.users.findByIdForUpdate(targetUserId)
          : repos.users.findById(targetUserId));
        if (!targetUser) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (targetUser.disabledAt != null) {
          return fail(409, "CONFLICT", "error.userDisabled");
        }
        if (!actorUser.isInstanceAdmin) {
          const scopedWorkspaceId = workspaceId!;
          const actorMembership =
            await repos.memberships.findByWorkspaceAndUser(
              scopedWorkspaceId,
              actorUser.id,
            );
          if (!actorMembership || actorMembership.role !== "admin") {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          const targetMembership =
            await repos.memberships.findByWorkspaceAndUser(
              scopedWorkspaceId,
              targetUserId,
            );
          if (!targetMembership) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          if (targetUser.isInstanceAdmin) {
            await appendOutbox(repos, {
              workspaceId: scopedWorkspaceId,
              projectId: null,
              eventType: "user.password_reset_token.denied",
              action: "user.password_reset_token.issue",
              outcome: "denied",
              actor,
              targetType: "user",
              targetId: targetUserId,
              reasonCode: "FORBIDDEN",
              payload: {
                userId: targetUserId,
                reasonCode: "INSTANCE_ADMIN_TARGET",
              },
            });
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }
        await repos.passwordResetTokens.revokeUnusedForUser(
          targetUserId,
          nowIso,
        );
        const record = await repos.passwordResetTokens.create({
          id: deps.idGenerator.next("prt") as PasswordResetTokenId,
          userId: targetUserId,
          workspaceId,
          tokenHash,
          issuedBy: actorUser.id,
          expiresAt,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "user.password_reset_token.issued",
          action: "user.password_reset_token.issue",
          outcome: "succeeded",
          actor,
          targetType: "user",
          targetId: targetUserId,
          reasonCode: null,
          payload: {
            resetTokenId: record.id,
            userId: targetUserId,
            expiresAt: record.expiresAt,
          },
        });
        return ok({
          contractVersion: CONTRACT_VERSION,
          resetTokenId: record.id,
          userId: targetUserId,
          expiresAt: record.expiresAt,
          token,
        });
      });
    },

    async completePasswordReset(
      input: CompletePasswordResetRequest,
      authInput?: AuthPort,
    ): Promise<WorkUseCaseResult<CompletePasswordResetResponse>> {
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const token =
        typeof input.token === "string" ? input.token.trim() : "";
      const newPassword = normalizePassword(input.newPassword);
      if (!token || !newPassword) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const auth = requireAuth(authInput);
      const setUserPassword = requireSetUserPassword(auth);
      const revokeUserSessions = requireRevokeUserSessions(auth);
      const tokenHash = await sha256Hex(token);
      const nowIso = deps.clock.now().toISOString();

      const precheck = await trackedUow.run(async (repos) => {
        const record = await repos.passwordResetTokens.findByHash(tokenHash);
        const deny = async (
          workspaceId: WorkspaceId | null,
          reasonCode: string,
        ) => {
          await appendOutbox(repos, {
            workspaceId,
            projectId: null,
            eventType: "user.password_reset.denied",
            action: "user.password_reset.complete",
            outcome: "denied",
            actor: ANONYMOUS_ACTOR,
            targetType: "password_reset_token",
            targetId: record?.id ?? null,
            reasonCode: "FORBIDDEN",
            payload: { reasonCode },
          });
          return {
            ok: false as const,
            failure: fail<CompletePasswordResetResponse>(
              403,
              "FORBIDDEN",
              "error.invalidResetToken",
            ),
          };
        };
        if (
          !record ||
          record.usedAt !== null ||
          record.revokedAt !== null ||
          record.expiresAt <= nowIso
        ) {
          return deny(record?.workspaceId ?? null, "INVALID_OR_EXPIRED");
        }
        const user = await repos.users.findById(record.userId);
        if (!isActiveUser(user)) {
          return deny(record.workspaceId, "USER_DISABLED");
        }
        const consumed = await repos.passwordResetTokens.consumeById(
          record.id,
          nowIso,
        );
        if (!consumed) {
          return deny(record.workspaceId, "ALREADY_CONSUMED");
        }
        await advanceUserTokensValidAfter(
          repos,
          user.id,
          user.tokensValidAfter,
          nowIso,
        );
        const identities = await repos.users.listAuthIdentitiesForUser(user.id);
        await appendOutbox(repos, {
          workspaceId: record.workspaceId,
          projectId: null,
          eventType: "user.password_reset.completed",
          action: "user.password_reset.complete",
          outcome: "succeeded",
          actor: actorForUser(user),
          targetType: "user",
          targetId: user.id,
          reasonCode: null,
          payload: { userId: user.id, resetTokenId: record.id },
        });
        return {
          ok: true as const,
          target: {
            userId: user.id,
            email: user.email,
            identities,
          },
        };
      });
      if (!precheck.ok) {
        return precheck.failure;
      }

      // AuthPort must run after the consuming transaction commits so Better Auth
      // never queries the same single SQLite connection while BEGIN IMMEDIATE holds.
      await setUserPassword(precheck.target, newPassword);
      await revokeUserSessions(precheck.target);
      return ok<CompletePasswordResetResponse>({
        contractVersion: CONTRACT_VERSION,
        reset: true,
      });
    },

    async setUserDisabled(
      actor: AuditActorContext,
      workspaceId: WorkspaceId,
      targetUserId: UserId,
      disabled: boolean,
      authInput?: AuthPort,
    ): Promise<WorkUseCaseResult<UpdateUserDisabledResponse>> {
      if (typeof disabled !== "boolean") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const auth = requireAuth(authInput);
      const revokeUserSessions = disabled
        ? requireRevokeUserSessions(auth)
        : null;
      const nowIso = deps.clock.now().toISOString();

      const result = await trackedUow.run(async (repos) => {
        const workspace = await repos.workspaces.findById(workspaceId);
        if (!workspace) {
          return {
            ok: false as const,
            failure: fail<UpdateUserDisabledResponse>(
              404,
              "NOT_FOUND",
              "error.notFound",
            ),
          };
        }
        const actorUser = actor.userId
          ? await repos.users.findById(actor.userId)
          : null;
        if (!isActiveUser(actorUser)) {
          return {
            ok: false as const,
            failure: fail<UpdateUserDisabledResponse>(
              403,
              "FORBIDDEN",
              "error.forbidden",
            ),
          };
        }
        const targetUser = await repos.users.findById(targetUserId);
        if (!targetUser) {
          return {
            ok: false as const,
            failure: fail<UpdateUserDisabledResponse>(
              404,
              "NOT_FOUND",
              "error.notFound",
            ),
          };
        }
        const actorWorkspaceMembership =
          await repos.memberships.findByWorkspaceAndUser(
            workspaceId,
            actorUser.id,
          );
        const targetWorkspaceMembership =
          await repos.memberships.findByWorkspaceAndUser(
            workspaceId,
            targetUserId,
          );
        const actorIsInstanceAdmin = actorUser.isInstanceAdmin;
        if (!actorIsInstanceAdmin && (
          actorWorkspaceMembership?.role !== "admin" ||
          !targetWorkspaceMembership || targetUser.isInstanceAdmin
        )) {
          if (actorWorkspaceMembership) {
            await appendOutbox(repos, {
              workspaceId, projectId: null, actor,
              eventType: disabled ? "user.disable.denied" : "user.enable.denied",
              action: disabled ? "user.disable" : "user.enable", outcome: "denied",
              targetType: "workspace", targetId: workspaceId, reasonCode: "FORBIDDEN", payload: {},
            });
          }
          return {
            ok: false as const,
            failure: fail<UpdateUserDisabledResponse>(
              403,
              "FORBIDDEN",
              "error.forbidden",
            ),
          };
        }
        if (disabled && actor.userId === targetUserId) {
          return {
            ok: false as const,
            failure: fail<UpdateUserDisabledResponse>(
              409,
              "CONFLICT",
              "error.cannotDisableSelf",
            ),
          };
        }
        let summaries = await repos.memberships.listSummariesForUser(
          targetUserId,
        );
        if (disabled) {
          // Canonical lock order: instance_settings -> workspaces (sorted ascending by id)
          // to serialize concurrent last-admin checks without deadlocks on PostgreSQL.
          if (targetUser.isInstanceAdmin) {
            await repos.instanceSettings.lockForUpdate?.();
          }
          const workspaceIdsToLock = Array.from(
            new Set<WorkspaceId>([
              workspaceId,
              ...summaries.map((s) => s.workspaceId),
            ]),
          ).sort();
          for (const wsIdToLock of workspaceIdsToLock) {
            await repos.workspaces.findByIdForUpdate?.(wsIdToLock);
          }
          summaries = await repos.memberships.listSummariesForUser(targetUserId);

          const latestTarget = await repos.users.findById(targetUserId);
          if (latestTarget && latestTarget.disabledAt === null) {
            if (latestTarget.isInstanceAdmin) {
              const activeInstanceAdmins =
                await repos.users.countActiveInstanceAdmins();
              if (activeInstanceAdmins <= 1) {
                return {
                  ok: false as const,
                  failure: fail<UpdateUserDisabledResponse>(
                    409,
                    "CONFLICT",
                    "error.lastInstanceAdmin",
                  ),
                };
              }
            }
            for (const summary of summaries) {
              if (summary.role !== "admin") {
                continue;
              }
              const activeWorkspaceAdmins =
                await repos.memberships.countActiveAdmins(summary.workspaceId);
              if (activeWorkspaceAdmins <= 1) {
                return {
                  ok: false as const,
                  failure: fail<UpdateUserDisabledResponse>(
                    409,
                    "CONFLICT",
                    "error.lastWorkspaceAdmin",
                  ),
                };
              }
            }
          }
        }
        // Take the user lock after the last-admin locks. A retry may still
        // need post-commit session revocation, but must not repeat the transition.
        const current = await (repos.users.findByIdForUpdate
          ? repos.users.findByIdForUpdate(targetUserId)
          : repos.users.findById(targetUserId));
        const changed = current != null && (current.disabledAt !== null) !== disabled;
        const updated = !changed ? current : await repos.users.setDisabled(
          targetUserId,
          disabled ? nowIso : null,
          nowIso,
        );
        if (!updated) {
          return {
            ok: false as const,
            failure: fail<UpdateUserDisabledResponse>(
              404,
              "NOT_FOUND",
              "error.notFound",
            ),
          };
        }
        if (changed && disabled) {
          await advanceUserTokensValidAfter(
            repos,
            targetUserId,
            updated.tokensValidAfter,
            nowIso,
          );
          const nowMs = Date.parse(nowIso);
          const revokedDelegations =
            (await repos.workflowApprovals?.revokeAllActiveDelegationsForUser?.({
              userId: targetUserId,
              revokedAtMs: nowMs,
            })) ?? [];
          for (const deleg of revokedDelegations) {
            await appendOutbox(repos, {
              workspaceId: deleg.workspaceId,
              projectId: null,
              eventType: "approval.delegation.revoked",
              action: "approval.delegation.revoke",
              outcome: "succeeded",
              actor,
              targetType: "approval_delegation",
              targetId: deleg.id,
              reasonCode: null,
              payload: {
                delegationId: deleg.id,
                from: deleg.fromUserId,
                to: deleg.toUserId,
                revokedAt: nowMs,
                reason: "user_disabled",
              },
            });
          }
          await repos.users.deleteOooDelegationLinksByUser?.(targetUserId);
          if (revokedDelegations.length > 0) {
            await repos.users.deleteOooDelegationLinksByDelegationIds?.(
              revokedDelegations.map((d) => d.id),
            );
          }
        }
        const identities = await repos.users.listAuthIdentitiesForUser(
          targetUserId,
        );
        const workspaceIds = new Set<WorkspaceId>([workspaceId]);
        for (const summary of summaries) {
          workspaceIds.add(summary.workspaceId);
        }
        const auditRevokeProjects: Array<{
          workspaceId: WorkspaceId;
          projectId: ProjectId;
        }> = [];
        if (disabled) {
          const wsRoles = new Map(
            summaries.map((s) => [s.workspaceId, s.role] as const),
          );
          for (const wsId of workspaceIds) {
            const wsProjects = await repos.projects.listByWorkspace(wsId);
            const isWsAdmin = wsRoles.get(wsId) === "admin";
            for (const project of wsProjects) {
              if (isWsAdmin) {
                auditRevokeProjects.push({
                  workspaceId: wsId,
                  projectId: project.id,
                });
              } else {
                const pm = await repos.projects.findMembership(
                  project.id,
                  targetUserId,
                );
                if (pm?.role === "admin") {
                  auditRevokeProjects.push({
                    workspaceId: wsId,
                    projectId: project.id,
                  });
                }
              }
            }
          }
        }
        if (changed) {
          await appendOutbox(repos, {
            workspaceId,
            projectId: null,
            eventType: disabled ? "user.disabled" : "user.enabled",
            action: disabled ? "user.disable" : "user.enable",
            outcome: "succeeded",
            actor,
            targetType: "user",
            targetId: targetUserId,
            reasonCode: null,
            payload: {
              userId: targetUserId,
              disabledAt: updated.disabledAt,
            },
          });
          for (const affectedWorkspaceId of workspaceIds) {
            await appendRealtimeChange(repos, {
              workspaceId: affectedWorkspaceId,
              projectId: null,
              eventType: "workspace.member.updated",
              targetType: "user",
              targetId: targetUserId,
              actor,
              payload: { userId: targetUserId, disabled },
            });
          }
        }
        return {
          ok: true as const,
          response: {
            contractVersion: CONTRACT_VERSION,
            userId: targetUserId,
            disabledAt: updated.disabledAt,
          } satisfies UpdateUserDisabledResponse,
          target: {
            userId: targetUserId,
            email: targetUser.email,
            identities,
          },
          workspaceIds: Array.from(workspaceIds),
          auditRevokeProjects,
        };
      });
      if (!result.ok) {
        return result.failure;
      }

      // AuthPort, Retraced viewer-session revocation, and realtime notification
      // run strictly after commit so external calls never hold a DB transaction.
      try {
        if (disabled && revokeUserSessions) {
          await revokeUserSessions(result.target);
        }
        if (disabled && deps.auditLog?.revokeViewerSessions) {
          const revoke = deps.auditLog.revokeViewerSessions;
          await Promise.allSettled([
            ...result.workspaceIds.map((wsId) =>
              revoke({ workspaceId: wsId, actorUserId: targetUserId }),
            ),
            ...result.auditRevokeProjects.map((entry) =>
              revoke({
                workspaceId: entry.workspaceId,
                projectId: entry.projectId,
                actorUserId: targetUserId,
              }),
            ),
          ]);
        }
      } finally {
        for (const id of result.workspaceIds) {
          deps.realtimeHub?.notify(id);
        }
      }
      return ok<UpdateUserDisabledResponse>(result.response);
    },
  };
}
