import { type KyselyRepoContext, IN_CLAUSE_BATCH_SIZE, runQuery, isMissingRelationError } from "./shared.js";
import { sql } from "kysely";
import type {
  AuthIdentityRecord,
  BootstrapTokenRecord,
  BootstrapTokenRepository,
  CreateBootstrapTokenInput,
  CreateMembershipInput,
  CreatePasswordResetTokenInput,
  CreateUserInput,
  CreateWorkspaceInput,
  CreateWorkspaceInvitationInput,
  InstanceSettingsRecord,
  InstanceSettingsRepository,
  LinkAuthIdentityInput,
  PasswordResetTokenRecord,
  PasswordResetTokenRepository,
  PatchWorkspaceSettingsInput,
  UpdateInstanceSettingsInput,
  UpdateUserOutOfOfficeInput,
  UpdateUserProfileInput,
  UpsertUserUiPreferencesInput,
  UpsertWorkspaceSettingsInput,
  UserRecord,
  UserRepository,
  UserUiPreferencesRecord,
  UserUiPreferencesRepository,
  UserWorkspaceOooDelegationRecord,
  WorkspaceInvitationRecord,
  WorkspaceInvitationRepository,
  WorkspaceMembershipRecord,
  WorkspaceMembershipRepository,
  WorkspaceRecord,
  WorkspaceRepository,
  WorkspaceSettingsRecord,
  WorkspaceSettingsRepository,
} from "@prood/application";
import type { WorkspaceMembershipSummary } from "@prood/contracts";
import {
  DEFAULT_LOCALE,
  DEFAULT_WORKSPACE_TIMEZONE,
  isSupportedUiLocale,
  isUiTheme,
  isValidAvatarColor,
  normalizeEmail,
  type ApprovalDelegationId,
  type BootstrapTokenId,
  type InvitationId,
  type LocaleCode,
  type MembershipId,
  type PasswordResetTokenId,
  type SignupMode,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import type {
  AuthIdentityTable,
  BootstrapTokenTable,
  InstanceSettingsTable,
  PasswordResetTokenTable,
  UserTable,
  UserUiPreferencesTable,
  UserWorkspaceOooDelegationTable,
  WorkspaceInvitationTable,
  WorkspaceMembershipTable,
  WorkspaceSettingsTable,
  WorkspaceTable,
} from "../schema.js";

function toWorkspaceRecord(row: WorkspaceTable): WorkspaceRecord {
  return {
    id: row.id as WorkspaceId,
    slug: row.slug,
    name: row.name,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toWorkspaceSettingsRecord(
  row: import("kysely").Selectable<WorkspaceSettingsTable>,
): WorkspaceSettingsRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    defaultLocale: row.default_locale as LocaleCode,
    devProjectsEnabled: Number(row.dev_projects_enabled) === 1,
    timezone:
      (row as { timezone?: string }).timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
    updatedAt: row.updated_at,
  };
}

function toUserRecord(row: import("kysely").Selectable<UserTable>): UserRecord {
  const ext = row as {
    title?: string | null;
    department?: string | null;
    bio?: string | null;
    timezone?: string | null;
    avatar_color?: string | null;
    ooo_enabled?: number;
    ooo_starts_at?: string | null;
    ooo_ends_at?: string | null;
    ooo_message?: string | null;
  };
  return {
    id: row.id as UserId,
    email: row.email,
    displayName: row.display_name,
    disabledAt: row.disabled_at ?? null,
    isInstanceAdmin: Number(row.is_instance_admin) === 1,
    tokensValidAfter: row.tokens_valid_after ?? null,
    title: ext.title ?? null,
    department: ext.department ?? null,
    bio: ext.bio ?? null,
    timezone: ext.timezone ?? null,
    avatarColor:
      typeof ext.avatar_color === "string" && isValidAvatarColor(ext.avatar_color)
        ? ext.avatar_color
        : null,
    oooEnabled: Number(ext.ooo_enabled ?? 0) === 1,
    oooStartsAt: ext.ooo_starts_at ?? null,
    oooEndsAt: ext.ooo_ends_at ?? null,
    oooMessage: ext.ooo_message ?? null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toUserWorkspaceOooDelegationRecord(
  row: UserWorkspaceOooDelegationTable,
): UserWorkspaceOooDelegationRecord {
  return {
    workspaceId: row.workspace_id as WorkspaceId,
    userId: row.user_id as UserId,
    delegationId: row.delegation_id as ApprovalDelegationId,
    updatedAt: row.updated_at,
  };
}

function toAuthIdentityRecord(row: AuthIdentityTable): AuthIdentityRecord {
  return {
    authProvider: row.auth_provider,
    authSubject: row.auth_subject,
    userId: row.user_id as UserId,
    createdAt: row.created_at,
  };
}

function toUserUiPreferencesRecord(
  row: UserUiPreferencesTable,
): UserUiPreferencesRecord {
  return {
    userId: row.user_id as UserId,
    theme: isUiTheme(row.theme) ? row.theme : "light",
    sidebarWidth: Number(row.sidebar_width),
    sidebarCollapsed: Number(row.sidebar_collapsed) === 1,
    locale: isSupportedUiLocale(row.locale) ? row.locale : null,
    updatedAt: row.updated_at,
  };
}

function toWorkspaceMembershipRecord(
  row: WorkspaceMembershipTable,
): WorkspaceMembershipRecord {
  return {
    id: row.id as MembershipId,
    workspaceId: row.workspace_id as WorkspaceId,
    userId: row.user_id as UserId,
    role: row.role as WorkspaceRole,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const DEFAULT_INSTANCE_SETTINGS_UPDATED_AT = "1970-01-01T00:00:00.000Z";

function parseAllowedDomains(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((entry): entry is string => typeof entry === "string");
  } catch {
    return [];
  }
}

function toInstanceSettingsRecord(
  row: import("kysely").Selectable<InstanceSettingsTable>,
): InstanceSettingsRecord {
  return {
    signupMode: row.signup_mode as SignupMode,
    allowedDomains: parseAllowedDomains(row.allowed_domains_json),
    updatedAt: row.updated_at,
  };
}

function toBootstrapTokenRecord(row: BootstrapTokenTable): BootstrapTokenRecord {
  return {
    id: row.id as BootstrapTokenId,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    usedByUserId: row.used_by_user_id as UserId | null,
    createdAt: row.created_at,
  };
}

function toWorkspaceInvitationRecord(
  row: WorkspaceInvitationTable,
): WorkspaceInvitationRecord {
  return {
    id: row.id as InvitationId,
    workspaceId: row.workspace_id as WorkspaceId,
    email: row.email,
    role: row.role as WorkspaceRole,
    tokenHash: row.token_hash,
    invitedBy: row.invited_by as UserId | null,
    expiresAt: row.expires_at,
    acceptedAt: row.accepted_at,
    acceptedByUserId: row.accepted_by_user_id as UserId | null,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function toPasswordResetTokenRecord(
  row: PasswordResetTokenTable,
): PasswordResetTokenRecord {
  return {
    id: row.id as PasswordResetTokenId,
    userId: row.user_id as UserId,
    workspaceId: row.workspace_id as WorkspaceId | null,
    tokenHash: row.token_hash,
    issuedBy: row.issued_by as UserId | null,
    expiresAt: row.expires_at,
    usedAt: row.used_at,
    revokedAt: row.revoked_at,
    createdAt: row.created_at,
  };
}

function normalizeSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

export function createWorkspacesAndAdminRepositories(ctx: KyselyRepoContext) {
  const { executor, mapError, assertActive, driver } = ctx;
  const workspaces: WorkspaceRepository = {
    async create(input: CreateWorkspaceInput): Promise<WorkspaceRecord> {
      const slug = normalizeSlug(input.slug);
      const row = await runQuery(
        () =>
          executor
            .insertInto("workspaces")
            .values({
              id: input.id,
              slug,
              name: input.name,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceRecord(row);
    },

    async findById(id: WorkspaceId): Promise<WorkspaceRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspaces")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceRecord(row) : null;
    },

    async findByIdForUpdate(id: WorkspaceId): Promise<WorkspaceRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("workspaces")
            .selectAll()
            .where("id", "=", id);
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toWorkspaceRecord(row) : null;
    },

    async findBySlug(slug: string): Promise<WorkspaceRecord | null> {
      const normalized = normalizeSlug(slug);
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspaces")
            .selectAll()
            .where((eb) => eb(eb.fn<string>("lower", ["slug"]), "=", normalized))
            .orderBy("id", "asc")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceRecord(row) : null;
    },

    async updateName(
      id: WorkspaceId,
      name: string,
      updatedAt: string,
    ): Promise<WorkspaceRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("workspaces")
            .set({ name, updated_at: updatedAt })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceRecord(row) : null;
    },
  };

  const workspaceSettings: WorkspaceSettingsRepository = {
    async upsert(
      input: UpsertWorkspaceSettingsInput,
    ): Promise<WorkspaceSettingsRecord> {
      const enabledInt = input.devProjectsEnabled ? 1 : 0;
      const insertValues: {
        workspace_id: string;
        default_locale: string;
        dev_projects_enabled: number;
        timezone?: string;
        updated_at: string;
      } = {
        workspace_id: input.workspaceId,
        default_locale: input.defaultLocale,
        dev_projects_enabled: enabledInt,
        updated_at: input.updatedAt,
      };
      const updateValues: {
        default_locale: string;
        dev_projects_enabled: number;
        timezone?: string;
        updated_at: string;
      } = {
        default_locale: input.defaultLocale,
        dev_projects_enabled: enabledInt,
        updated_at: input.updatedAt,
      };
      if (input.timezone !== undefined) {
        insertValues.timezone = input.timezone;
        updateValues.timezone = input.timezone;
      }
      const row = await runQuery(
        () =>
          executor
            .insertInto("workspace_settings")
            .values(insertValues)
            .onConflict((oc) =>
              oc.column("workspace_id").doUpdateSet(updateValues),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceSettingsRecord(row);
    },

    async patch(
      input: PatchWorkspaceSettingsInput,
    ): Promise<WorkspaceSettingsRecord> {
      const updatePatch: {
        updated_at: string;
        default_locale?: string;
        dev_projects_enabled?: number;
        timezone?: string;
      } = {
        updated_at: input.updatedAt,
      };
      if (input.defaultLocale !== undefined) {
        updatePatch.default_locale = input.defaultLocale;
      }
      if (input.devProjectsEnabled !== undefined) {
        updatePatch.dev_projects_enabled = input.devProjectsEnabled ? 1 : 0;
      }
      if (input.timezone !== undefined) {
        updatePatch.timezone = input.timezone;
      }

      const insertValues: {
        workspace_id: string;
        default_locale: string;
        dev_projects_enabled: number;
        timezone?: string;
        updated_at: string;
      } = {
        workspace_id: input.workspaceId,
        default_locale: input.defaultLocale ?? DEFAULT_LOCALE,
        dev_projects_enabled: input.devProjectsEnabled ? 1 : 0,
        updated_at: input.updatedAt,
      };
      if (input.timezone !== undefined) {
        insertValues.timezone = input.timezone;
      }

      const row = await runQuery(
        () =>
          executor
            .insertInto("workspace_settings")
            .values(insertValues)
            .onConflict((oc) =>
              oc.column("workspace_id").doUpdateSet(updatePatch),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceSettingsRecord(row);
    },

    async findByWorkspaceId(
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceSettingsRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_settings")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceSettingsRecord(row) : null;
    },
  };

  const users: UserRepository = {
    async findById(id: UserId): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("users")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async findByIdForUpdate(id: UserId): Promise<UserRecord | null> {
      const row = await runQuery(
        () => {
          const base = executor
            .selectFrom("users")
            .selectAll()
            .where("id", "=", id);
          return (driver === "postgres" ? base.forUpdate() : base).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async findByIds(ids: readonly UserId[]): Promise<Map<UserId, UserRecord>> {
      const uniqueIds = Array.from(new Set(ids));
      const result = new Map<UserId, UserRecord>();
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const rows = await runQuery(
          () =>
            executor
              .selectFrom("users")
              .selectAll()
              .where("id", "in", chunk)
              .execute(),
          mapError,
          assertActive,
        );
        for (const row of rows) {
          const record = toUserRecord(row);
          result.set(record.id, record);
        }
      }
      return result;
    },

    async findByEmail(email: string): Promise<UserRecord | null> {
      const normalized = normalizeEmail(email);
      const row = await runQuery(
        () =>
          executor
            .selectFrom("users")
            .selectAll()
            .where((eb) => eb(eb.fn<string>("lower", ["email"]), "=", normalized))
            .orderBy("id", "asc")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async findByAuthIdentity(
      authProvider: string,
      authSubject: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("auth_identities")
            .innerJoin("users", "users.id", "auth_identities.user_id")
            .select([
              "users.id",
              "users.email",
              "users.display_name",
              "users.disabled_at",
              "users.is_instance_admin",
              "users.tokens_valid_after",
              "users.title",
              "users.department",
              "users.bio",
              "users.timezone",
              "users.avatar_color",
              "users.ooo_enabled",
              "users.ooo_starts_at",
              "users.ooo_ends_at",
              "users.ooo_message",
              "users.created_at",
              "users.updated_at",
            ])
            .where("auth_identities.auth_provider", "=", authProvider)
            .where("auth_identities.auth_subject", "=", authSubject)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async create(input: CreateUserInput): Promise<UserRecord> {
      const email = normalizeEmail(input.email);
      const row = await runQuery(
        () =>
          executor
            .insertInto("users")
            .values({
              id: input.id,
              email,
              display_name: input.displayName,
              disabled_at: null,
              is_instance_admin: input.isInstanceAdmin ? 1 : 0,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toUserRecord(row);
    },

    async linkAuthIdentity(
      input: LinkAuthIdentityInput,
    ): Promise<AuthIdentityRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("auth_identities")
            .values({
              auth_provider: input.authProvider,
              auth_subject: input.authSubject,
              user_id: input.userId,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toAuthIdentityRecord(row);
    },

    async listAuthIdentitiesForUser(
      userId: UserId,
    ): Promise<AuthIdentityRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("auth_identities")
            .selectAll()
            .where("user_id", "=", userId)
            .orderBy("auth_provider", "asc")
            .orderBy("auth_subject", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toAuthIdentityRecord);
    },

    async setDisabled(
      id: UserId,
      disabledAt: string | null,
      updatedAt: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set({ disabled_at: disabledAt, updated_at: updatedAt })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async setTokensValidAfter(
      id: UserId,
      tokensValidAfter: string | null,
      updatedAt: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set({
              tokens_valid_after: tokensValidAfter,
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async advanceTokensValidAfter(
      id: UserId,
      minTokensValidAfter: string,
      updatedAt: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set({
              tokens_valid_after: minTokensValidAfter,
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .where((eb) =>
              eb.or([
                eb("tokens_valid_after", "is", null),
                eb("tokens_valid_after", "<", minTokensValidAfter),
              ]),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : await this.findById(id);
    },

    async setInstanceAdmin(
      id: UserId,
      isInstanceAdmin: boolean,
      updatedAt: string,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set({
              is_instance_admin: isInstanceAdmin ? 1 : 0,
              updated_at: updatedAt,
            })
            .where("id", "=", id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async countActiveInstanceAdmins(): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("users")
            .select((eb) => eb.fn.countAll<number>().as("count"))
            .where("is_instance_admin", "=", 1)
            .where("disabled_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.count ?? 0);
    },

    async updateProfile(input: UpdateUserProfileInput): Promise<UserRecord | null> {
      const patch: {
        display_name?: string;
        title?: string | null;
        department?: string | null;
        bio?: string | null;
        timezone?: string | null;
        avatar_color?: string | null;
        updated_at: string;
      } = {
        updated_at: input.updatedAt,
      };
      if (input.displayName !== undefined) {
        patch.display_name = input.displayName;
      }
      if (input.title !== undefined) {
        patch.title = input.title;
      }
      if (input.department !== undefined) {
        patch.department = input.department;
      }
      if (input.bio !== undefined) {
        patch.bio = input.bio;
      }
      if (input.timezone !== undefined) {
        patch.timezone = input.timezone;
      }
      if (input.avatarColor !== undefined) {
        patch.avatar_color = input.avatarColor;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set(patch)
            .where("id", "=", input.id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async updateOutOfOffice(
      input: UpdateUserOutOfOfficeInput,
    ): Promise<UserRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("users")
            .set({
              ooo_enabled: input.oooEnabled ? 1 : 0,
              ooo_starts_at: input.oooStartsAt,
              ooo_ends_at: input.oooEndsAt,
              ooo_message: input.oooMessage,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserRecord(row) : null;
    },

    async findOooDelegationLink(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<UserWorkspaceOooDelegationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("user_workspace_ooo_delegations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toUserWorkspaceOooDelegationRecord(row) : null;
    },

    async listOooDelegationLinksByUser(
      userId: UserId,
    ): Promise<UserWorkspaceOooDelegationRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("user_workspace_ooo_delegations")
            .selectAll()
            .where("user_id", "=", userId)
            .orderBy("workspace_id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toUserWorkspaceOooDelegationRecord);
    },

    async upsertOooDelegationLink(
      input: UserWorkspaceOooDelegationRecord,
    ): Promise<UserWorkspaceOooDelegationRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("user_workspace_ooo_delegations")
            .values({
              workspace_id: input.workspaceId,
              user_id: input.userId,
              delegation_id: input.delegationId,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "user_id"]).doUpdateSet({
                delegation_id: input.delegationId,
                updated_at: input.updatedAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toUserWorkspaceOooDelegationRecord(row);
    },

    async deleteOooDelegationLink(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<boolean> {
      const deleted = await runQuery(
        () =>
          executor
            .deleteFrom("user_workspace_ooo_delegations")
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(deleted?.numDeletedRows ?? 0) > 0;
    },

    async deleteOooDelegationLinksByUser(
      userId: UserId,
      workspaceId?: WorkspaceId,
    ): Promise<number> {
      const deleted = await runQuery(
        () => {
          let query = executor
            .deleteFrom("user_workspace_ooo_delegations")
            .where("user_id", "=", userId);
          if (workspaceId !== undefined) {
            query = query.where("workspace_id", "=", workspaceId);
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return Number(deleted?.numDeletedRows ?? 0);
    },

    async deleteOooDelegationLinksByDelegationIds(
      delegationIds: readonly ApprovalDelegationId[],
    ): Promise<number> {
      const uniqueIds = Array.from(new Set(delegationIds));
      let totalDeleted = 0;
      for (let i = 0; i < uniqueIds.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = uniqueIds.slice(i, i + IN_CLAUSE_BATCH_SIZE);
        const deleted = await runQuery(
          () =>
            executor
              .deleteFrom("user_workspace_ooo_delegations")
              .where("delegation_id", "in", chunk)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        totalDeleted += Number(deleted?.numDeletedRows ?? 0);
      }
      return totalDeleted;
    },
  };

  const userUiPreferences: UserUiPreferencesRepository = {
    async personalLists(workspace, user) {
      const rows = await runQuery(() => executor.selectFrom("personal_lists")
        .select(["kind", "revision", "items_json"]).where("workspace_id", "=", workspace)
        .where("user_id", "=", user).execute(), mapError, assertActive);
      return rows.map(row => ({ kind: row.kind, revision: row.revision, items: JSON.parse(row.items_json) }));
    },
    async savePersonalList(workspace, user, kind, expected, items) {
      const data = { revision: expected + 1, items_json: JSON.stringify(items) };
      const row = await runQuery(() => expected === 0
        ? executor.insertInto("personal_lists").values({ workspace_id: workspace, user_id: user, kind, ...data })
          .onConflict(oc => oc.columns(["workspace_id", "user_id", "kind"]).doNothing())
          .returning("revision").executeTakeFirst()
        : executor.updateTable("personal_lists").set(data)
          .where("workspace_id", "=", workspace).where("user_id", "=", user)
          .where("kind", "=", kind).where("revision", "=", expected)
          .returning("revision").executeTakeFirst(), mapError, assertActive);
      return !!row;
    },
    async findByUserId(
      userId: UserId,
    ): Promise<UserUiPreferencesRecord | null> {
      // Probe relation existence first. On PostgreSQL a failed statement aborts
      // the surrounding transaction, so a caught missing-relation error cannot
      // safely fall back to defaults.
      const tableProbe = await runQuery(
        async () => {
          if (driver === "postgres") {
            const res = await sql<{ present: string | null }>`
              SELECT to_regclass('user_ui_preferences')::text AS present
            `.execute(executor);
            return res.rows[0]?.present ?? null;
          }
          const res = await sql<{ name: string | null }>`
            SELECT name
            FROM sqlite_master
            WHERE type = 'table' AND name = 'user_ui_preferences'
          `.execute(executor);
          return res.rows[0]?.name ?? null;
        },
        mapError,
        assertActive,
      );
      if (!tableProbe) {
        return null;
      }
      try {
        const row = await runQuery(
          () =>
            executor
              .selectFrom("user_ui_preferences")
              .selectAll()
              .where("user_id", "=", userId)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        return row ? toUserUiPreferencesRecord(row) : null;
      } catch (error) {
        // Migration tests intentionally exercise pre-v19 schemas. A missing
        // relation means "no stored preferences" so GET /api/v1/me stays safe.
        if (isMissingRelationError(error, "user_ui_preferences")) {
          return null;
        }
        throw error;
      }
    },

    async upsert(
      input: UpsertUserUiPreferencesInput,
    ): Promise<UserUiPreferencesRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("user_ui_preferences")
            .values({
              user_id: input.userId,
              theme: input.theme,
              sidebar_width: input.sidebarWidth,
              sidebar_collapsed: input.sidebarCollapsed ? 1 : 0,
              locale: input.locale,
              updated_at: input.updatedAt,
            })
            .onConflict((oc) =>
              oc.column("user_id").doUpdateSet({
                theme: input.theme,
                sidebar_width: input.sidebarWidth,
                sidebar_collapsed: input.sidebarCollapsed ? 1 : 0,
                locale: input.locale,
                updated_at: input.updatedAt,
              }),
            )
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toUserUiPreferencesRecord(row);
    },
  };

  const memberships: WorkspaceMembershipRepository = {
    async create(
      input: CreateMembershipInput,
    ): Promise<WorkspaceMembershipRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("workspace_memberships")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              user_id: input.userId,
              role: input.role,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceMembershipRecord(row);
    },

    async findByWorkspaceAndUser(
      workspaceId: WorkspaceId,
      userId: UserId,
      forUpdate = false,
    ): Promise<WorkspaceMembershipRecord | null> {
      const row = await runQuery(
        () => {
          const query = executor
            .selectFrom("workspace_memberships")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId);
          return (driver === "postgres" && forUpdate ? query.forUpdate() : query)
            .executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? toWorkspaceMembershipRecord(row) : null;
    },

    async listByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceMembershipRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toWorkspaceMembershipRecord);
    },

    async updateRole(
      workspaceId: WorkspaceId,
      userId: UserId,
      role: WorkspaceRole,
      updatedAt: string,
    ): Promise<WorkspaceMembershipRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("workspace_memberships")
            .set({ role, updated_at: updatedAt })
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceMembershipRecord(row) : null;
    },

    async countActiveAdmins(workspaceId: WorkspaceId): Promise<number> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships")
            .innerJoin("users", "users.id", "workspace_memberships.user_id")
            .select((eb) => eb.fn.countAll<number>().as("count"))
            .where("workspace_memberships.workspace_id", "=", workspaceId)
            .where("workspace_memberships.role", "=", "admin")
            .where("users.disabled_at", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(row?.count ?? 0);
    },

    async deleteByWorkspaceAndUser(
      workspaceId: WorkspaceId,
      userId: UserId,
    ): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .deleteFrom("workspace_memberships")
            .where("workspace_id", "=", workspaceId)
            .where("user_id", "=", userId)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async listSummariesForUser(
      userId: UserId,
    ): Promise<WorkspaceMembershipSummary[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships")
            .innerJoin(
              "workspaces",
              "workspaces.id",
              "workspace_memberships.workspace_id",
            )
            .select([
              "workspace_memberships.id as membership_id",
              "workspaces.id as workspace_id",
              "workspaces.slug as workspace_slug",
              "workspaces.name as workspace_name",
              "workspace_memberships.role as role",
            ])
            .where("workspace_memberships.user_id", "=", userId)
            .orderBy("workspaces.created_at", "asc")
            .orderBy("workspaces.id", "asc")
            .execute(),
        mapError,
        assertActive,
      );

      return rows.map((row) => ({
        membershipId: row.membership_id as MembershipId,
        workspaceId: row.workspace_id as WorkspaceId,
        workspaceSlug: row.workspace_slug,
        workspaceName: row.workspace_name,
        role: row.role as WorkspaceRole,
      }));
    },
  };

  const instanceSettings: InstanceSettingsRepository = {
    async lockForUpdate(): Promise<void> {
      if (driver !== "postgres") {
        return;
      }
      await runQuery(
        () =>
          executor
            .selectFrom("instance_settings")
            .select("id")
            .where("id", "=", 1)
            .forUpdate()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
    },

    async mcpPolicy() {
      const row = await runQuery(() => executor.selectFrom("instance_settings")
        .select(["mcp_enabled", "mcp_clients"]).where("id", "=", 1).executeTakeFirstOrThrow(), mapError, assertActive);
      const clients: unknown = JSON.parse(row.mcp_clients);
      if (!Array.isArray(clients) || !clients.every(id => typeof id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(id))) {
        throw new Error("Invalid MCP policy");
      }
      return { enabled: row.mcp_enabled === 1, clients };
    },
    async setMcpClients(clients) {
      await runQuery(() => executor.updateTable("instance_settings")
        .set({ mcp_clients: JSON.stringify(clients) }).where("id", "=", 1)
        .returning("id").executeTakeFirstOrThrow(), mapError, assertActive);
    },
    async setMcpEnabled(enabled) {
      await runQuery(() => executor.updateTable("instance_settings")
        .set({ mcp_enabled: enabled ? 1 : 0 }).where("id", "=", 1)
        .returning("id").executeTakeFirstOrThrow(), mapError, assertActive);
    },

    async get(): Promise<InstanceSettingsRecord> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("instance_settings")
            .selectAll()
            .where("id", "=", 1)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) {
        return {
          signupMode: "invite_only",
          allowedDomains: [],
          updatedAt: DEFAULT_INSTANCE_SETTINGS_UPDATED_AT,
        };
      }
      return toInstanceSettingsRecord(row);
    },

    async update(
      input: UpdateInstanceSettingsInput,
    ): Promise<InstanceSettingsRecord> {
      const values = {
        signup_mode: input.signupMode,
        allowed_domains_json: JSON.stringify(Array.from(input.allowedDomains)),
        updated_at: input.updatedAt,
      };
      const row = await runQuery(
        () =>
          executor
            .insertInto("instance_settings")
            .values({ id: 1, ...values })
            .onConflict((oc) => oc.column("id").doUpdateSet(values))
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toInstanceSettingsRecord(row);
    },
  };

  const bootstrapTokens: BootstrapTokenRepository = {
    async create(
      input: CreateBootstrapTokenInput,
    ): Promise<BootstrapTokenRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("bootstrap_tokens")
            .values({
              id: input.id,
              token_hash: input.tokenHash,
              expires_at: input.expiresAt,
              used_at: null,
              used_by_user_id: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toBootstrapTokenRecord(row);
    },

    async findByHash(tokenHash: string): Promise<BootstrapTokenRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("bootstrap_tokens")
            .selectAll()
            .where("token_hash", "=", tokenHash)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toBootstrapTokenRecord(row) : null;
    },

    async consumeByHash(
      tokenHash: string,
      usedAt: string,
      usedByUserId: UserId,
    ): Promise<BootstrapTokenRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("bootstrap_tokens")
            .set({ used_at: usedAt, used_by_user_id: usedByUserId })
            .where("token_hash", "=", tokenHash)
            .where("used_at", "is", null)
            .where("expires_at", ">", usedAt)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toBootstrapTokenRecord(row) : null;
    },
  };

  const workspaceInvitations: WorkspaceInvitationRepository = {
    async create(
      input: CreateWorkspaceInvitationInput,
    ): Promise<WorkspaceInvitationRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("workspace_invitations")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              email: normalizeEmail(input.email),
              role: input.role,
              token_hash: input.tokenHash,
              invited_by: input.invitedBy,
              expires_at: input.expiresAt,
              accepted_at: null,
              accepted_by_user_id: null,
              revoked_at: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkspaceInvitationRecord(row);
    },

    async findById(
      id: InvitationId,
    ): Promise<WorkspaceInvitationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_invitations")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceInvitationRecord(row) : null;
    },

    async findByHash(
      tokenHash: string,
    ): Promise<WorkspaceInvitationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workspace_invitations")
            .selectAll()
            .where("token_hash", "=", tokenHash)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceInvitationRecord(row) : null;
    },

    async listByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<WorkspaceInvitationRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspace_invitations")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .orderBy("created_at", "desc")
            .orderBy("id", "desc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toWorkspaceInvitationRecord);
    },

    async revokeById(
      id: InvitationId,
      revokedAt: string,
    ): Promise<WorkspaceInvitationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("workspace_invitations")
            .set({ revoked_at: revokedAt })
            .where("id", "=", id)
            .where("accepted_at", "is", null)
            .where("revoked_at", "is", null)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceInvitationRecord(row) : null;
    },

    async consumeById(
      id: InvitationId,
      acceptedAt: string,
      acceptedByUserId: UserId,
    ): Promise<WorkspaceInvitationRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("workspace_invitations")
            .set({
              accepted_at: acceptedAt,
              accepted_by_user_id: acceptedByUserId,
            })
            .where("id", "=", id)
            .where("accepted_at", "is", null)
            .where("revoked_at", "is", null)
            .where("expires_at", ">", acceptedAt)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toWorkspaceInvitationRecord(row) : null;
    },
  };

  const passwordResetTokens: PasswordResetTokenRepository = {
    async create(
      input: CreatePasswordResetTokenInput,
    ): Promise<PasswordResetTokenRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("password_reset_tokens")
            .values({
              id: input.id,
              user_id: input.userId,
              workspace_id: input.workspaceId,
              token_hash: input.tokenHash,
              issued_by: input.issuedBy,
              expires_at: input.expiresAt,
              used_at: null,
              revoked_at: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toPasswordResetTokenRecord(row);
    },

    async findByHash(
      tokenHash: string,
    ): Promise<PasswordResetTokenRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("password_reset_tokens")
            .selectAll()
            .where("token_hash", "=", tokenHash)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toPasswordResetTokenRecord(row) : null;
    },

    async revokeUnusedForUser(
      userId: UserId,
      revokedAt: string,
    ): Promise<number> {
      const rows = await runQuery(
        () =>
          executor
            .updateTable("password_reset_tokens")
            .set({ revoked_at: revokedAt })
            .where("user_id", "=", userId)
            .where("used_at", "is", null)
            .where("revoked_at", "is", null)
            .returning("id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.length;
    },

    async consumeById(
      id: PasswordResetTokenId,
      usedAt: string,
    ): Promise<PasswordResetTokenRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("password_reset_tokens")
            .set({ used_at: usedAt })
            .where("id", "=", id)
            .where("used_at", "is", null)
            .where("revoked_at", "is", null)
            .where("expires_at", ">", usedAt)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? toPasswordResetTokenRecord(row) : null;
    },
  };

  return {
    workspaces,
    workspaceSettings,
    users,
    userUiPreferences,
    memberships,
    instanceSettings,
    bootstrapTokens,
    workspaceInvitations,
    passwordResetTokens,
  };
}
