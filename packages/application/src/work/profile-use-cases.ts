import { nextTimestamp } from "./display-version.js";
import {
  CONTRACT_VERSION,
  type UpdateUserOutOfOfficeRequest,
  type UpdateUserOutOfOfficeResponse,
  type UpdateUserProfileRequest,
  type UserOutOfOfficeDto,
  type UserProfileDto,
  type UserProfileResponse,
} from "@prood/contracts";
import {
  deriveOutOfOfficeStatus,
  isValidAvatarColor,
  isValidEntityId,
  MAX_OOO_DURATION_MS,
  MAX_OOO_MESSAGE_LENGTH,
  MAX_USER_BIO_LENGTH,
  MAX_USER_DEPARTMENT_LENGTH,
  MAX_USER_TITLE_LENGTH,
  OUTBOX_SCHEMA_VERSION,
  validateOptionalProfileText,
  validateOutOfOfficeWindow,
  validateUserDisplayName,
  validateUserTimezone,
  type ApprovalDelegationId,
  type AuditActorContext,
  type AvatarColor,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { TransactionRepositories, UserRecord } from "../persistence.js";
import {
  fail,
  isPlainObject,
  RollbackWorkResultError,
  runWorkTx,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

export interface WorkspaceOooDelegationSummary {
  delegationId: ApprovalDelegationId;
  delegatedToUserId: UserId;
  delegatedToDisplayName: string | null;
}

export function toUserOutOfOfficeDto(
  user: UserRecord,
  nowMs: number,
  delegation?: WorkspaceOooDelegationSummary | null,
): UserOutOfOfficeDto {
  const enabled = Boolean(user.oooEnabled);
  const startsAt = user.oooStartsAt ?? null;
  const endsAt = user.oooEndsAt ?? null;
  const dto: UserOutOfOfficeDto = {
    enabled,
    status: deriveOutOfOfficeStatus(enabled, startsAt, endsAt, nowMs),
    startsAt,
    endsAt,
    message: user.oooMessage ?? null,
  };
  if (delegation) {
    dto.delegationId = delegation.delegationId;
    dto.delegatedToUserId = delegation.delegatedToUserId;
    dto.delegatedToDisplayName = delegation.delegatedToDisplayName;
  }
  return dto;
}

export function toUserProfileDto(
  user: UserRecord,
  nowMs: number,
  delegation?: WorkspaceOooDelegationSummary | null,
): UserProfileDto {
  return {
    id: user.id,
    email: user.email,
    displayName: user.displayName,
    title: user.title ?? null,
    department: user.department ?? null,
    bio: user.bio ?? null,
    timezone: user.timezone ?? null,
    avatarColor: user.avatarColor ?? null,
    outOfOffice: toUserOutOfOfficeDto(user, nowMs, delegation),
    updatedAt: user.updatedAt,
  };
}

async function resolveWorkspaceOooDelegationSummary(
  repos: TransactionRepositories,
  workspaceId: WorkspaceId,
  user: UserRecord,
  nowMs: number,
): Promise<WorkspaceOooDelegationSummary | null> {
  if (!user.oooEnabled || !repos.users.findOooDelegationLink) {
    return null;
  }
  const link = await repos.users.findOooDelegationLink(workspaceId, user.id);
  if (!link) {
    return null;
  }
  const delegation = await repos.workflowApprovals.findDelegationByWorkspaceAndId(
    workspaceId,
    link.delegationId,
  );
  if (
    !delegation ||
    delegation.revokedAtMs !== null ||
    delegation.endsAtMs <= nowMs
  ) {
    return null;
  }
  const [delegateMembership, delegateUser] = await Promise.all([
    repos.memberships.findByWorkspaceAndUser(workspaceId, delegation.toUserId),
    repos.users.findById(delegation.toUserId),
  ]);
  if (!delegateMembership || !delegateUser || delegateUser.disabledAt !== null) {
    return null;
  }
  return {
    delegationId: delegation.id,
    delegatedToUserId: delegation.toUserId,
    delegatedToDisplayName: delegateUser.displayName ?? delegateUser.email ?? null,
  };
}

export function createProfileUseCases(runtime: WorkRuntime) {
  const { deps, trackedUow, checkAuditBackpressure } = runtime;

  async function revokeLinkedDelegationInTx(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    userId: UserId,
    actor: AuditActorContext,
    nowMs: number,
    nowIso: string,
  ): Promise<boolean> {
    if (!repos.users.findOooDelegationLink || !repos.users.deleteOooDelegationLink) {
      return false;
    }
    const link = await repos.users.findOooDelegationLink(workspaceId, userId);
    if (!link) {
      return false;
    }
    const existing = await repos.workflowApprovals.findDelegationByWorkspaceAndIdForUpdate(
      workspaceId,
      link.delegationId,
    );
    let revokedAny = false;
    if (existing && existing.revokedAtMs === null && existing.fromUserId === userId) {
      await repos.workflowApprovals.revokeDelegation({
        workspaceId,
        delegationId: existing.id,
        revokedAtMs: nowMs,
      });
      await repos.outbox.append({
        id: deps.idGenerator.next("out"),
        eventId: deps.idGenerator.next("evt"),
        schemaVersion: OUTBOX_SCHEMA_VERSION,
        workspaceId,
        projectId: null,
        eventType: "approval.delegation.revoked",
        action: "approval.delegation.revoke",
        outcome: "succeeded",
        actorUserId: userId,
        actorType: actor.actorType,
        channel: actor.channel,
        targetType: "approval_delegation",
        targetId: existing.id,
        reasonCode: null,
        payload: {
          delegationId: existing.id,
          from: existing.fromUserId,
          to: existing.toUserId,
          revokedAt: nowMs,
          reason: "out_of_office_updated",
        },
        occurredAt: nowIso,
      });
      revokedAny = true;
    }
    await repos.users.deleteOooDelegationLink(workspaceId, userId);
    return revokedAny;
  }

  async function createAndLinkDelegationInTx(
    repos: TransactionRepositories,
    workspaceId: WorkspaceId,
    fromUserId: UserId,
    toUserId: UserId,
    startsAtMs: number,
    endsAtMs: number,
    actor: AuditActorContext,
    nowIso: string,
  ): Promise<ApprovalDelegationId> {
    const delegationId = deps.idGenerator.next("adg");
    await repos.workflowApprovals.createDelegation({
      id: delegationId,
      workspaceId,
      fromUserId,
      toUserId,
      startsAtMs,
      endsAtMs,
      requestKey: deps.idGenerator.next("evt"),
      createdAt: nowIso,
    });
    await repos.outbox.append({
      id: deps.idGenerator.next("out"),
      eventId: deps.idGenerator.next("evt"),
      schemaVersion: OUTBOX_SCHEMA_VERSION,
      workspaceId,
      projectId: null,
      eventType: "approval.delegation.created",
      action: "approval.delegation.create",
      outcome: "succeeded",
      actorUserId: fromUserId,
      actorType: actor.actorType,
      channel: actor.channel,
      targetType: "approval_delegation",
      targetId: delegationId,
      reasonCode: null,
      payload: {
        delegationId,
        from: fromUserId,
        to: toUserId,
        startsAt: startsAtMs,
        endsAt: endsAtMs,
        source: "out_of_office",
      },
      occurredAt: nowIso,
    });
    if (repos.users.upsertOooDelegationLink) {
      await repos.users.upsertOooDelegationLink({
        workspaceId,
        userId: fromUserId,
        delegationId,
        updatedAt: nowIso,
      });
    }
    return delegationId;
  }

  async function appendWorkspaceMemberUpdatedInTx(
    repos: TransactionRepositories,
    workspaceIds: Iterable<WorkspaceId>,
    userId: UserId,
    actor: AuditActorContext,
    payload: Record<string, unknown>,
    nowIso: string,
  ): Promise<void> {
    for (const wsId of workspaceIds) {
      await repos.realtimeEvents.append({
        workspaceId: wsId,
        projectId: null,
        eventId: deps.idGenerator.next("evt"),
        eventType: "workspace.member.updated",
        targetType: "user",
        targetId: userId,
        payload: {
          schemaVersion: OUTBOX_SCHEMA_VERSION,
          workspaceId: wsId,
          ...(actor.userId ? { actorUserId: actor.userId } : {}),
          userId,
          ...payload,
        },
        occurredAt: nowIso,
        createdAt: nowIso,
      });
    }
  }

  return {
    async getMyProfile(
      actor: AuditActorContext,
      workspaceId?: WorkspaceId,
    ): Promise<WorkUseCaseResult<UserProfileResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (workspaceId !== undefined && !isValidEntityId("wks", workspaceId)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      return trackedUow.runReadOnly(async (repos) => {
        const user = await repos.users.findById(actor.userId!);
        if (!user || user.disabledAt !== null) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        let delegationSummary: WorkspaceOooDelegationSummary | null = null;
        const nowMs = deps.clock.now().getTime();
        if (workspaceId) {
          const membership = await repos.memberships.findByWorkspaceAndUser(
            workspaceId,
            user.id,
          );
          if (!membership) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
          delegationSummary = await resolveWorkspaceOooDelegationSummary(
            repos,
            workspaceId,
            user,
            nowMs,
          );
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            profile: toUserProfileDto(user, nowMs, delegationSummary),
          },
        };
      });
    },

    async updateMyProfile(
      actor: AuditActorContext,
      input: UpdateUserProfileRequest,
      workspaceId?: WorkspaceId,
    ): Promise<WorkUseCaseResult<UserProfileResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainObject(input)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (workspaceId !== undefined && !isValidEntityId("wks", workspaceId)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let displayName: string | undefined;
      if (input.displayName !== undefined) {
        const validatedName = validateUserDisplayName(input.displayName);
        if (!validatedName) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        displayName = validatedName;
      }

      let title: string | null | undefined;
      if (input.title !== undefined) {
        const res = validateOptionalProfileText(input.title, MAX_USER_TITLE_LENGTH);
        if (!res.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        title = res.value;
      }

      let department: string | null | undefined;
      if (input.department !== undefined) {
        const res = validateOptionalProfileText(
          input.department,
          MAX_USER_DEPARTMENT_LENGTH,
        );
        if (!res.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        department = res.value;
      }

      let bio: string | null | undefined;
      if (input.bio !== undefined) {
        const res = validateOptionalProfileText(input.bio, MAX_USER_BIO_LENGTH, {
          allowNewlines: true,
        });
        if (!res.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        bio = res.value;
      }

      let timezone: string | null | undefined;
      if (input.timezone !== undefined) {
        const res = validateUserTimezone(input.timezone);
        if (!res.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        timezone = res.value;
      }

      let avatarColor: AvatarColor | null | undefined;
      if (input.avatarColor !== undefined) {
        if (input.avatarColor === null) {
          avatarColor = null;
        } else if (
          typeof input.avatarColor !== "string" ||
          !isValidAvatarColor(input.avatarColor)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        } else {
          avatarColor = input.avatarColor;
        }
      }

      const notifiedWorkspaces = new Set<WorkspaceId>();

      const result = await runWorkTx<UserProfileResponse>(trackedUow, async (repos) => {
        const lockFn = repos.users.findByIdForUpdate ?? repos.users.findById;
        const user = await lockFn(actor.userId!);
        if (!user || user.disabledAt !== null) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        if (workspaceId) {
          const membership = await repos.memberships.findByWorkspaceAndUser(
            workspaceId,
            user.id,
          );
          if (!membership) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }
        if (typeof input.expectedUpdatedAt !== "string" || !input.expectedUpdatedAt) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (input.expectedUpdatedAt !== user.updatedAt) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        }
        if (!repos.users.updateProfile) {
          return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
        }
        const now = deps.clock.now();
        const nowIso = nextTimestamp(now.toISOString(), user.updatedAt);
        const updated = await repos.users.updateProfile({
          id: user.id,
          ...(displayName !== undefined ? { displayName } : {}),
          ...(title !== undefined ? { title } : {}),
          ...(department !== undefined ? { department } : {}),
          ...(bio !== undefined ? { bio } : {}),
          ...(timezone !== undefined ? { timezone } : {}),
          ...(avatarColor !== undefined ? { avatarColor } : {}),
          updatedAt: nowIso,
        });
        if (!updated) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const changedFields: string[] = [];
        if (displayName !== undefined) changedFields.push("displayName");
        if (title !== undefined) changedFields.push("title");
        if (department !== undefined) changedFields.push("department");
        if (bio !== undefined) changedFields.push("bio");
        if (timezone !== undefined) changedFields.push("timezone");
        if (avatarColor !== undefined) changedFields.push("avatarColor");

        await repos.outbox.append({
          id: deps.idGenerator.next("out"),
          eventId: deps.idGenerator.next("evt"),
          schemaVersion: OUTBOX_SCHEMA_VERSION,
          workspaceId: workspaceId ?? null,
          projectId: null,
          eventType: "user.profile.updated",
          action: "user.profile.update",
          outcome: "succeeded",
          actorUserId: user.id,
          actorType: actor.actorType,
          channel: actor.channel,
          targetType: "user",
          targetId: user.id,
          reasonCode: null,
          payload: {
            userId: user.id,
            workspaceId: workspaceId ?? null,
            changedFields,
          },
          occurredAt: nowIso,
        });

        if (workspaceId) {
          notifiedWorkspaces.add(workspaceId);
        }
        const memberships = await repos.memberships.listSummariesForUser(user.id);
        for (const m of memberships) {
          notifiedWorkspaces.add(m.workspaceId);
        }
        await appendWorkspaceMemberUpdatedInTx(
          repos,
          notifiedWorkspaces,
          user.id,
          actor,
          { reason: "profile_updated", changedFields },
          nowIso,
        );

        const delegationSummary = workspaceId
          ? await resolveWorkspaceOooDelegationSummary(
              repos,
              workspaceId,
              updated,
              now.getTime(),
            )
          : null;

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            profile: toUserProfileDto(updated, now.getTime(), delegationSummary),
          },
        };
      });

      if (result.ok) {
        for (const wsId of notifiedWorkspaces) {
          deps.realtimeHub?.notify(wsId);
        }
      }
      return result;
    },

    async updateMyOutOfOffice(
      actor: AuditActorContext,
      input: UpdateUserOutOfOfficeRequest,
    ): Promise<WorkUseCaseResult<UpdateUserOutOfOfficeResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isPlainObject(input) || typeof input.enabled !== "boolean") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const msgRes = validateOptionalProfileText(
        input.message,
        MAX_OOO_MESSAGE_LENGTH,
      );
      if (!msgRes.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const windowRes = validateOutOfOfficeWindow(
        input.startsAt,
        input.endsAt,
        { required: false },
      );
      if (!windowRes.ok) {
        return fail(
          400,
          "VALIDATION_ERROR",
          "settings.delegations.error.invalidPeriod",
        );
      }

      const workspaceId = input.workspaceId;
      if (workspaceId !== undefined && !isValidEntityId("wks", workspaceId)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const delegateTo = input.delegateApprovalsToUserId;
      if (delegateTo !== undefined && delegateTo !== null) {
        if (typeof delegateTo !== "string" || !isValidEntityId("usr", delegateTo)) {
          return fail(
            400,
            "VALIDATION_ERROR",
            "settings.delegations.error.invalidTarget",
          );
        }
        if (!workspaceId || !input.enabled) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      const notifiedWorkspaces = new Set<WorkspaceId>();

      const result = await runWorkTx<UpdateUserOutOfOfficeResponse>(
        trackedUow,
        async (repos) => {
          const lockFn = repos.users.findByIdForUpdate ?? repos.users.findById;
          const user = await lockFn(actor.userId!);
          if (!user || user.disabledAt !== null) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }

          if (workspaceId) {
            const membership = await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              user.id,
            );
            if (!membership) {
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
          }

          if (typeof input.expectedUpdatedAt !== "string" || !input.expectedUpdatedAt) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (input.expectedUpdatedAt !== user.updatedAt) {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict");
          }
          if (!repos.users.updateOutOfOffice) {
            return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
          }

          const now = deps.clock.now();
          const nowMs = now.getTime();
          const nowIso = nextTimestamp(now.toISOString(), user.updatedAt);

          const nextStartsAt = input.enabled
            ? windowRes.startsAt
            : input.startsAt !== undefined
              ? windowRes.startsAt
              : null;
          const nextEndsAt = input.enabled
            ? windowRes.endsAt
            : input.endsAt !== undefined
              ? windowRes.endsAt
              : null;
          const nextMessage = input.enabled
            ? msgRes.value
            : input.message !== undefined
              ? msgRes.value
              : null;

          let delegationSummary: WorkspaceOooDelegationSummary | null = null;
          let resultDelegationId: ApprovalDelegationId | null = null;
          let resultDelegatedToUserId: UserId | null = null;

          if (workspaceId && input.enabled && delegateTo) {
            if (delegateTo === user.id) {
              return fail(
                400,
                "VALIDATION_ERROR",
                "settings.delegations.error.invalidTarget",
              );
            }
            const targetMembership = await repos.memberships.findByWorkspaceAndUser(
              workspaceId,
              delegateTo,
            );
            const targetUser = await repos.users.findById(delegateTo);
            if (!targetMembership || !targetUser || targetUser.disabledAt !== null) {
              return fail(
                400,
                "VALIDATION_ERROR",
                "settings.delegations.error.invalidTarget",
              );
            }

            const delegStartsMs = windowRes.startsAtMs ?? nowMs;
            const delegEndsMs =
              windowRes.endsAtMs ?? nowMs + MAX_OOO_DURATION_MS;
            if (delegEndsMs <= nowMs) {
              return fail(
                400,
                "VALIDATION_ERROR",
                "settings.delegations.error.invalidPeriod",
              );
            }

            const existingLink = repos.users.findOooDelegationLink
              ? await repos.users.findOooDelegationLink(workspaceId, user.id)
              : null;
            const existingDelegation = existingLink
              ? await repos.workflowApprovals.findDelegationByWorkspaceAndIdForUpdate(
                  workspaceId,
                  existingLink.delegationId,
                )
              : null;

            const wasIndefiniteWindow =
              user.oooStartsAt === null && user.oooEndsAt === null;
            const isIndefiniteWindow =
              windowRes.startsAtMs === null && windowRes.endsAtMs === null;
            if (
              existingDelegation &&
              existingDelegation.revokedAtMs === null &&
              existingDelegation.toUserId === delegateTo &&
              ((isIndefiniteWindow &&
                wasIndefiniteWindow &&
                existingDelegation.startsAtMs <= nowMs &&
                existingDelegation.endsAtMs > nowMs) ||
                (!isIndefiniteWindow &&
                  existingDelegation.startsAtMs === delegStartsMs &&
                  existingDelegation.endsAtMs === delegEndsMs))
            ) {
              resultDelegationId = existingDelegation.id;
              resultDelegatedToUserId = existingDelegation.toUserId;
              delegationSummary = {
                delegationId: existingDelegation.id,
                delegatedToUserId: existingDelegation.toUserId,
                delegatedToDisplayName: targetUser.displayName,
              };
            } else {
              const blocked =
                await checkAuditBackpressure<UpdateUserOutOfOfficeResponse>(
                  "approval.delegate",
                  repos.outbox,
                );
              if (blocked) {
                throw new RollbackWorkResultError(blocked);
              }
              if (existingLink) {
                await revokeLinkedDelegationInTx(
                  repos,
                  workspaceId,
                  user.id,
                  actor,
                  nowMs,
                  nowIso,
                );
              }
              const delegationId = await createAndLinkDelegationInTx(
                repos,
                workspaceId,
                user.id,
                delegateTo,
                delegStartsMs,
                delegEndsMs,
                actor,
                nowIso,
              );
              resultDelegationId = delegationId;
              resultDelegatedToUserId = delegateTo;
              delegationSummary = {
                delegationId,
                delegatedToUserId: delegateTo,
                delegatedToDisplayName: targetUser.displayName,
              };
              notifiedWorkspaces.add(workspaceId);
            }
          } else if (
            !input.enabled &&
            repos.users.listOooDelegationLinksByUser
          ) {
            const links = await repos.users.listOooDelegationLinksByUser(user.id);
            for (const link of links) {
              if (input.revokeExistingOooDelegation === false) {
                if (repos.users.deleteOooDelegationLink) {
                  await repos.users.deleteOooDelegationLink(
                    link.workspaceId,
                    user.id,
                  );
                }
              } else {
                const revoked = await revokeLinkedDelegationInTx(
                  repos,
                  link.workspaceId,
                  user.id,
                  actor,
                  nowMs,
                  nowIso,
                );
                if (revoked) {
                  notifiedWorkspaces.add(link.workspaceId);
                }
              }
            }
          } else if (
            workspaceId &&
            input.enabled &&
            delegateTo === null
          ) {
            if (input.revokeExistingOooDelegation === false) {
              if (repos.users.deleteOooDelegationLink) {
                await repos.users.deleteOooDelegationLink(workspaceId, user.id);
              }
            } else {
              const revoked = await revokeLinkedDelegationInTx(
                repos,
                workspaceId,
                user.id,
                actor,
                nowMs,
                nowIso,
              );
              if (revoked) {
                notifiedWorkspaces.add(workspaceId);
              }
            }
          }

          if (input.enabled && repos.users.listOooDelegationLinksByUser) {
            const syncStartsMs = windowRes.startsAtMs ?? nowMs;
            const syncEndsMs =
              windowRes.endsAtMs ?? nowMs + MAX_OOO_DURATION_MS;
            const hasBoundedWindow =
              windowRes.startsAtMs !== null || windowRes.endsAtMs !== null;
            const wasBoundedOrDisabled =
              user.oooStartsAt !== null ||
              user.oooEndsAt !== null ||
              !user.oooEnabled;

            const links = await repos.users.listOooDelegationLinksByUser(user.id);
            for (const link of links) {
              if (
                workspaceId &&
                delegateTo !== undefined &&
                link.workspaceId === workspaceId
              ) {
                continue;
              }
              const existing =
                await repos.workflowApprovals.findDelegationByWorkspaceAndIdForUpdate(
                  link.workspaceId,
                  link.delegationId,
                );
              if (
                !existing ||
                existing.revokedAtMs !== null ||
                existing.fromUserId !== user.id
              ) {
                if (repos.users.deleteOooDelegationLink) {
                  await repos.users.deleteOooDelegationLink(
                    link.workspaceId,
                    user.id,
                  );
                }
                continue;
              }

              const windowNeedsSync = hasBoundedWindow
                ? existing.startsAtMs !== syncStartsMs ||
                  existing.endsAtMs !== syncEndsMs
                : wasBoundedOrDisabled;
              if (!windowNeedsSync) {
                continue;
              }

              const [fromMembership, toMembership, delegateUser] =
                await Promise.all([
                  repos.memberships.findByWorkspaceAndUser(
                    link.workspaceId,
                    user.id,
                  ),
                  repos.memberships.findByWorkspaceAndUser(
                    link.workspaceId,
                    existing.toUserId,
                  ),
                  repos.users.findById(existing.toUserId),
                ]);

              const willRecreateDelegation =
                syncEndsMs > nowMs &&
                Boolean(fromMembership) &&
                Boolean(toMembership) &&
                Boolean(delegateUser) &&
                delegateUser!.disabledAt === null;
              if (willRecreateDelegation) {
                const blocked =
                  await checkAuditBackpressure<UpdateUserOutOfOfficeResponse>(
                    "approval.delegate",
                    repos.outbox,
                  );
                if (blocked) {
                  throw new RollbackWorkResultError(blocked);
                }
              }

              const revoked = await revokeLinkedDelegationInTx(
                repos,
                link.workspaceId,
                user.id,
                actor,
                nowMs,
                nowIso,
              );
              if (
                syncEndsMs > nowMs &&
                fromMembership &&
                toMembership &&
                delegateUser &&
                delegateUser.disabledAt === null
              ) {
                await createAndLinkDelegationInTx(
                  repos,
                  link.workspaceId,
                  user.id,
                  existing.toUserId,
                  syncStartsMs,
                  syncEndsMs,
                  actor,
                  nowIso,
                );
                notifiedWorkspaces.add(link.workspaceId);
              } else if (revoked) {
                notifiedWorkspaces.add(link.workspaceId);
              }
            }
          }

          if (workspaceId && input.enabled && delegateTo === undefined) {
            delegationSummary = await resolveWorkspaceOooDelegationSummary(
              repos,
              workspaceId,
              {
                ...user,
                oooEnabled: input.enabled,
                oooStartsAt: nextStartsAt,
                oooEndsAt: nextEndsAt,
                oooMessage: nextMessage,
              },
              nowMs,
            );
            if (delegationSummary) {
              resultDelegationId = delegationSummary.delegationId;
              resultDelegatedToUserId = delegationSummary.delegatedToUserId;
            }
          }

          const updated = await repos.users.updateOutOfOffice({
            id: user.id,
            oooEnabled: input.enabled,
            oooStartsAt: nextStartsAt,
            oooEndsAt: nextEndsAt,
            oooMessage: nextMessage,
            updatedAt: nowIso,
          });
          if (!updated) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }

          if (workspaceId) {
            notifiedWorkspaces.add(workspaceId);
          }
          const memberships = await repos.memberships.listSummariesForUser(user.id);
          for (const m of memberships) {
            notifiedWorkspaces.add(m.workspaceId);
          }
          await appendWorkspaceMemberUpdatedInTx(
            repos,
            notifiedWorkspaces,
            user.id,
            actor,
            {
              reason: "out_of_office_updated",
              enabled: input.enabled,
              startsAt: nextStartsAt,
              endsAt: nextEndsAt,
            },
            nowIso,
          );

          await repos.outbox.append({
            id: deps.idGenerator.next("out"),
            eventId: deps.idGenerator.next("evt"),
            schemaVersion: OUTBOX_SCHEMA_VERSION,
            workspaceId: workspaceId ?? null,
            projectId: null,
            eventType: "user.out_of_office.updated",
            action: "user.out_of_office.update",
            outcome: "succeeded",
            actorUserId: user.id,
            actorType: actor.actorType,
            channel: actor.channel,
            targetType: "user",
            targetId: user.id,
            reasonCode: null,
            payload: {
              userId: user.id,
              workspaceId: workspaceId ?? null,
              enabled: input.enabled,
              startsAt: nextStartsAt,
              endsAt: nextEndsAt,
              delegationId: resultDelegationId,
              delegatedToUserId: resultDelegatedToUserId,
            },
            occurredAt: nowIso,
          });

          return {
            ok: true,
            data: {
              contractVersion: CONTRACT_VERSION,
              profile: toUserProfileDto(updated, nowMs, delegationSummary),
              delegationId: resultDelegationId,
              delegatedToUserId: resultDelegatedToUserId,
            },
          };
        },
      );

      if (result.ok) {
        for (const wsId of notifiedWorkspaces) {
          deps.realtimeHub?.notify(wsId);
        }
      }
      return result;
    },
  };
}
