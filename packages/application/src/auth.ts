import {
  CONTRACT_VERSION,
  type MeResponse,
  type WorkspaceMembershipResponse,
} from "@prood/contracts";
import { normalizeEmail, type UserId, type WorkspaceId } from "@prood/domain";
import type { IdGenerator } from "./id.js";
import type { Clock } from "./index.js";
import { toUserOutOfOfficeDto } from "./work/profile-use-cases.js";
import type {
  AuthIdentityRecord,
  UnitOfWork,
  UserRecord,
} from "./persistence.js";

export type AuthProfile = "standalone" | "enterprise";

export interface AuthProfileInfo {
  contractVersion: number;
  profile: AuthProfile;
  localPasswordLoginEnabled: boolean;
  oidcLoginPath: string | null;
  breakGlassEnabled: boolean;
  bootstrapRequired?: boolean;
}

export interface AuthSessionInfo {
  sessionId: string;
  authProvider: string;
  authSubject: string;
  email: string;
  emailVerified?: boolean;
  name: string;
  expiresAt: string;
  isBreakGlass?: boolean;
}

/**
 * Thrown when a disabled Prood user attempts to authenticate through Web, MCP,
 * SSE, or any other authenticated entry point.
 */
export class UserDisabledError extends Error {
  readonly code = "USER_DISABLED" as const;

  constructor(userId: string) {
    super(`User ${userId} is disabled`);
    this.name = "UserDisabledError";
  }
}

export function isUserDisabledError(error: unknown): error is UserDisabledError {
  return (
    error instanceof UserDisabledError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "USER_DISABLED")
  );
}

/**
 * Thrown when an unverified external/sign-up identity attempts to link to a
 * pre-existing Prood user sharing the same email address.
 */
export class EmailVerificationRequiredError extends Error {
  readonly code = "EMAIL_VERIFICATION_REQUIRED" as const;

  constructor(email: string) {
    super(`Email verification required before linking account for ${email}`);
    this.name = "EmailVerificationRequiredError";
  }
}

export function isEmailVerificationRequiredError(
  error: unknown,
): error is EmailVerificationRequiredError {
  return (
    error instanceof EmailVerificationRequiredError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "EMAIL_VERIFICATION_REQUIRED")
  );
}

/**
 * Thrown when an external IdP identity attempts to claim a pre-existing Prood
 * user account that is already bound to a different auth identity / provider.
 */
export class IdentityConflictError extends Error {
  readonly code = "IDENTITY_CONFLICT" as const;

  constructor(email: string, authProvider: string) {
    super(
      `Account for ${email} is already bound to a different identity than ${authProvider}`,
    );
    this.name = "IdentityConflictError";
  }
}

export function isIdentityConflictError(
  error: unknown,
): error is IdentityConflictError {
  return (
    error instanceof IdentityConflictError ||
    (typeof error === "object" &&
      error !== null &&
      (error as { code?: unknown }).code === "IDENTITY_CONFLICT")
  );
}

/**
 * Runtime-independent authentication port implemented by Better Auth adapter.
 */
export interface AuthCredentialUserInput {
  email: string;
  displayName: string;
  password: string;
  emailVerified: boolean;
}

export interface AuthCredentialIdentity {
  authProvider: string;
  authSubject: string;
}

export interface AuthUserTarget {
  userId: UserId;
  email: string;
  identities: readonly AuthIdentityRecord[];
}

export interface AuthPort {
  handler(request: Request): Promise<Response>;
  getSession(headers: Headers): Promise<AuthSessionInfo | null>;
  createCredentialUser?(
    input: AuthCredentialUserInput,
  ): Promise<AuthCredentialIdentity>;
  deleteCredentialUser?(authSubject: string): Promise<void>;
  setUserPassword?(target: AuthUserTarget, newPassword: string): Promise<void>;
  revokeUserSessions?(target: AuthUserTarget): Promise<void>;
  pruneStaleUnauthenticatedDcrClients?(olderThan: string): Promise<number>;
  countUnauthenticatedDcrClients?(): Promise<number>;
}

export interface IdentityUseCaseDeps {
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock: Clock;
}

function isUniqueViolationError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { code?: unknown }).code === "UNIQUE_VIOLATION"
  );
}

export function createIdentityUseCases(deps: IdentityUseCaseDeps) {
  async function resolveUserInTx(
    session: AuthSessionInfo,
  ): Promise<UserRecord> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        return await deps.uow.run(async (repos) => {
          const existingByIdentity = await repos.users.findByAuthIdentity(
            session.authProvider,
            session.authSubject,
          );
          if (existingByIdentity) {
            if (existingByIdentity.disabledAt != null) {
              throw new UserDisabledError(existingByIdentity.id);
            }
            return existingByIdentity;
          }

          const email = normalizeEmail(session.email);
          let user = await repos.users.findByEmail(email);
          const nowIso = deps.clock.now().toISOString();

          let shouldLinkIdentity = true;
          if (user) {
            // Serialize identity claiming against the user row on databases like
            // PostgreSQL (READ COMMITTED) before reading auth_identities.
            if (typeof repos.users.findByIdForUpdate === "function") {
              const lockedUser = await repos.users.findByIdForUpdate(user.id);
              if (lockedUser) {
                user = lockedUser;
              }
            }
            if (user.disabledAt != null) {
              throw new UserDisabledError(user.id);
            }
            // Under READ COMMITTED, a concurrent request for this exact identity
            // may have committed both users + auth_identities before we acquired the lock.
            const linkedIdentity = await repos.users.findByAuthIdentity(
              session.authProvider,
              session.authSubject,
            );
            if (linkedIdentity) {
              if (linkedIdentity.disabledAt != null) {
                throw new UserDisabledError(linkedIdentity.id);
              }
              return linkedIdentity;
            }
            if (session.emailVerified !== true) {
              throw new EmailVerificationRequiredError(email);
            }
            const existingIdentities =
              typeof repos.users.listAuthIdentitiesForUser === "function"
                ? await repos.users.listAuthIdentitiesForUser(user.id)
                : [];
            const alreadyLinkedThis = existingIdentities.some(
              (id) =>
                id.authProvider === session.authProvider &&
                id.authSubject === session.authSubject,
            );
            if (existingIdentities.length > 0 && !alreadyLinkedThis) {
              throw new IdentityConflictError(email, session.authProvider);
            }
            if (alreadyLinkedThis) {
              shouldLinkIdentity = false;
            }
          } else {
            if (
              session.authProvider !== "better-auth" &&
              session.emailVerified !== true
            ) {
              throw new EmailVerificationRequiredError(email);
            }
            const displayName = session.name.trim() || email;
            user = await repos.users.create({
              id: deps.idGenerator.next("usr"),
              email,
              displayName,
              createdAt: nowIso,
            });
          }

          if (shouldLinkIdentity) {
            await repos.users.linkAuthIdentity({
              authProvider: session.authProvider,
              authSubject: session.authSubject,
              userId: user.id,
              createdAt: nowIso,
            });
          }

          return user;
        });
      } catch (error) {
        if (!isUniqueViolationError(error) || attempt >= 2) {
          throw error;
        }
      }
    }
    throw new Error("Unreachable: failed to resolve Prood user");
  }

  return {
    resolveProodUser: resolveUserInTx,

    async getCurrentUserProfile(session: AuthSessionInfo): Promise<MeResponse> {
      const user = await resolveUserInTx(session);
      const memberships = await deps.uow.run((repos) =>
        repos.memberships.listSummariesForUser(user.id),
      );
      return {
        contractVersion: CONTRACT_VERSION,
        user: {
          id: user.id,
          email: user.email,
          displayName: user.displayName,
          isInstanceAdmin: user.isInstanceAdmin,
          disabledAt: user.disabledAt,
          title: user.title ?? null,
          department: user.department ?? null,
          timezone: user.timezone ?? null,
          avatarColor: user.avatarColor ?? null,
          outOfOffice: toUserOutOfOfficeDto(user, deps.clock.now().getTime()),
        },
        memberships,
      };
    },

    async getWorkspaceMembershipForUser(
      session: AuthSessionInfo,
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceMembershipResponse | null> {
      const user = await resolveUserInTx(session);
      return deps.uow.run(async (repos) => {
        const workspace = await repos.workspaces.findById(workspaceId);
        if (!workspace) {
          return null;
        }
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          user.id,
        );
        if (!membership) {
          return null;
        }
        return {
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
        };
      });
    },
  };
}
