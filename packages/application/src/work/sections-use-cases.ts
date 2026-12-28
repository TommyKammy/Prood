import {
  CONTRACT_VERSION,
  type CreateProjectSectionRequest,
  type DeleteProjectSectionRequest,
  type DeleteProjectSectionResponse,
  type ProjectSectionDto,
  type ProjectSectionListResponse,
  type ProjectSectionResponse,
  type ReorderProjectSectionRequest,
  type UpdateProjectSectionRequest,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  canonicalizeIdempotencyPayload,
  compareSortOrder,
  generateInitialSortOrders,
  generateSortOrderBetween,
  isValidEntityId,
  MAX_PROJECT_SECTIONS,
  needsRebalance,
  normalizeIdempotencyKey,
  normalizeProjectSectionName,
  unsectionedGroupId,
  type AuditActorContext,
  type ProjectId,
  type SectionId,
} from "@prood/domain";
import type {
  ProjectRecord,
  ProjectSectionRecord,
  TransactionRepositories,
} from "../persistence.js";
import { resolveActorProjectRole } from "../work-helpers.js";
import {
  fail,
  IdempotencyRaceRollbackError,
  isPlainObject,
  MAX_IDEMPOTENCY_RACE_RETRIES,
  RollbackWorkResultError,
  runWorkTx,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const PROJECT_SECTION_CREATE_OPERATION = "project.section.create" as const;

function hasUnexpectedKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  return Object.keys(obj).some((key) => !allowedKeys.has(key));
}

function parseSectionAnchorIds(
  rawBefore: unknown,
  rawAfter: unknown,
  excludeSectionId?: string,
):
  | { ok: true; beforeSectionId: SectionId | null; afterSectionId: SectionId | null }
  | { ok: false } {
  const beforeSectionId = rawBefore ?? null;
  const afterSectionId = rawAfter ?? null;
  if (
    beforeSectionId !== null &&
    (typeof beforeSectionId !== "string" ||
      !isValidEntityId("sec", beforeSectionId))
  ) {
    return { ok: false };
  }
  if (
    afterSectionId !== null &&
    (typeof afterSectionId !== "string" || !isValidEntityId("sec", afterSectionId))
  ) {
    return { ok: false };
  }
  if (
    beforeSectionId !== null &&
    afterSectionId !== null &&
    beforeSectionId === afterSectionId
  ) {
    return { ok: false };
  }
  if (
    excludeSectionId !== undefined &&
    (beforeSectionId === excludeSectionId || afterSectionId === excludeSectionId)
  ) {
    return { ok: false };
  }
  return {
    ok: true,
    beforeSectionId: beforeSectionId as SectionId | null,
    afterSectionId: afterSectionId as SectionId | null,
  };
}

// The unassigned group participates in ordering, but is never a task destination.
// Its first edit materializes just the heading, under the same project lock as section writes.
async function sectionLayout(repos: TransactionRepositories, project: ProjectRecord) {
  const ordered = await repos.sections.listByProject(project.id, { includeUnsectioned: true });
  const id = unsectionedGroupId(project.id);
  const saved = ordered.find(section => section.id === id);
  const last = ordered.at(-1)?.sortOrder ?? null;
  const unsectioned: ProjectSectionRecord = saved ?? {
    id, projectId: project.id, workspaceId: project.workspaceId,
    name: "", version: 0, createdBy: null, deletedAt: null,
    createdAt: project.createdAt, updatedAt: project.createdAt,
    sortOrder: generateSortOrderBetween(last, null) ?? `${last}V`,
  };
  return { ordered, unsectioned };
}

function toProjectSectionDto(record: ProjectSectionRecord): ProjectSectionDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    name: record.name,
    sortOrder: record.sortOrder,
    version: record.version,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

/**
 * Derives full `(beforeKey, afterKey, insertAt)` placement bounds from an ordered
 * section list, filling any omitted single-anchor neighbor so fractional indexing
 * never collides with an adjacent existing section.
 */
function resolveSectionPlacement(
  orderedSections: readonly ProjectSectionRecord[],
  beforeSection: ProjectSectionRecord | null,
  afterSection: ProjectSectionRecord | null,
):
  | {
      ok: true;
      insertAt: number;
      beforeKey: string | null;
      afterKey: string | null;
      equalBoundaryKeys: boolean;
    }
  | { ok: false } {
  const beforeIdx = beforeSection
    ? orderedSections.findIndex((s) => s.id === beforeSection.id)
    : -1;
  const afterIdx = afterSection
    ? orderedSections.findIndex((s) => s.id === afterSection.id)
    : -1;
  if (beforeSection && afterSection) {
    const cmp = compareSortOrder(
      beforeSection.sortOrder,
      afterSection.sortOrder,
    );
    if (cmp > 0 || beforeIdx >= afterIdx) {
      return { ok: false };
    }
  }
  const insertAt = beforeSection ? beforeIdx + 1 : afterIdx;
  const effectiveBefore =
    beforeSection ??
    (afterIdx > 0 ? (orderedSections[afterIdx - 1] ?? null) : null);
  let effectiveAfter = afterSection;
  if (beforeSection) {
    const immediateNext = orderedSections[beforeIdx + 1] ?? null;
    if (!effectiveAfter) {
      effectiveAfter = immediateNext;
    } else if (afterIdx > beforeIdx + 1 && immediateNext) {
      effectiveAfter = immediateNext;
    }
  }
  const beforeKey = effectiveBefore?.sortOrder ?? null;
  const afterKey = effectiveAfter?.sortOrder ?? null;
  const equalBoundaryKeys = Boolean(
    beforeKey !== null &&
      afterKey !== null &&
      compareSortOrder(beforeKey, afterKey) === 0,
  );
  return {
    ok: true,
    insertAt,
    beforeKey,
    afterKey,
    equalBoundaryKeys,
  };
}

/**
 * Creates use cases for managing project sections (`sec_*`).
 */
export function createSectionUseCases(runtime: WorkRuntime) {
  const { deps, trackedUow, appendOutbox, evaluateProjectAuthz } = runtime;

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly
      ? deps.uow.runReadOnly(fn)
      : deps.uow.run(fn);
  }

  async function loadLockedWritableProject<T>(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    projectId: ProjectId,
    deniedAction: string,
    deniedEventType: string,
    targetType: "project" | "project_section",
    targetId: string,
    mutationAction: "write" | "delete" = "write",
  ): Promise<
    { ok: true; project: ProjectRecord } | { ok: false; result: WorkUseCaseResult<T> }
  > {
    const project = await repos.projects.findByIdForUpdate(projectId);
    if (!project) {
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: canReadProject(role) && role !== null,
    });
    if (!readAuthz.allowed || role === null) {
      await appendOutbox(repos, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: deniedEventType,
        action: deniedAction,
        outcome: "denied",
        actor,
        targetType,
        targetId,
        reasonCode: readAuthz.deniedByDualEnforcement
          ? "ACCESSKIT_DUAL_DENY"
          : "FORBIDDEN",
        payload: {
          projectId: project.id,
          ...(readAuthz.deniedByDualEnforcement
            ? {
                accessKitReasonCode: readAuthz.reasonCode,
                policyRevision: readAuthz.policyRevision,
              }
            : {}),
        },
      });
      return { ok: false, result: fail(404, "NOT_FOUND", "error.notFound") };
    }
    const writeAuthz = await evaluateProjectAuthz(repos, actor, project, {
      resourceType: "section",
      resourceId: targetId,
      resourceVersion: project.version,
      action: mutationAction,
      legacyAllowed: canWriteProjectTasks(role),
    });
    if (!writeAuthz.allowed) {
      await appendOutbox(repos, {
        workspaceId: project.workspaceId,
        projectId: project.id,
        eventType: deniedEventType,
        action: deniedAction,
        outcome: "denied",
        actor,
        targetType,
        targetId,
        reasonCode: writeAuthz.deniedByDualEnforcement
          ? "ACCESSKIT_DUAL_DENY"
          : "FORBIDDEN",
        payload: {
          projectId: project.id,
          ...(writeAuthz.deniedByDualEnforcement
            ? {
                accessKitReasonCode: writeAuthz.reasonCode,
                policyRevision: writeAuthz.policyRevision,
              }
            : {}),
        },
      });
      return { ok: false, result: fail(403, "FORBIDDEN", "error.forbidden") };
    }
    return { ok: true, project };
  }

  return {
    async listProjectSections(
      actor: AuditActorContext,
      projectId: ProjectId,
    ): Promise<WorkUseCaseResult<ProjectSectionListResponse>> {
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const outcome = await runRead(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return { deniedProject: null as ProjectRecord | null, result: fail<ProjectSectionListResponse>(404, "NOT_FOUND", "error.notFound") };
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        });
        if (!readAuthz.allowed) {
          return { deniedProject: project, result: fail<ProjectSectionListResponse>(404, "NOT_FOUND", "error.notFound") };
        }
        const { ordered, unsectioned } = await sectionLayout(repos, project);
        return {
          deniedProject: null as ProjectRecord | null,
          result: {
            ok: true as const,
            data: {
              contractVersion: CONTRACT_VERSION,
              projectId,
              sections: ordered.filter(s => s.id !== unsectioned.id).map(toProjectSectionDto),
              unsectioned: toProjectSectionDto(unsectioned),
            },
          },
        };
      });
      if (outcome.deniedProject) {
        const deniedProject = outcome.deniedProject;
        await trackedUow.run((repos) =>
          appendOutbox(repos, {
            workspaceId: deniedProject.workspaceId,
            projectId: deniedProject.id,
            eventType: "project.section.read.denied",
            action: "project.section.list",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: deniedProject.id,
            reasonCode: "FORBIDDEN",
            payload: { projectId: deniedProject.id },
          }),
        );
      }
      return outcome.result;
    },

    async createProjectSection(
      actor: AuditActorContext,
      projectId: ProjectId,
      input: CreateProjectSectionRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<ProjectSectionResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isValidEntityId("prj", projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnexpectedKeys(
          input,
          new Set(["name", "beforeSectionId", "afterSectionId", "idempotencyKey"]),
        )
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = normalizeProjectSectionName(input.name);
      if (name === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const anchors = parseSectionAnchorIds(
        input.beforeSectionId,
        input.afterSectionId,
      );
      if (!anchors.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const { beforeSectionId, afterSectionId } = anchors;
      let idempotencyKey: string | null = null;
      if (input.idempotencyKey !== undefined) {
        idempotencyKey = normalizeIdempotencyKey(input.idempotencyKey);
        if (idempotencyKey === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      const fingerprint =
        idempotencyKey !== null
          ? canonicalizeIdempotencyPayload({
              projectId,
              name,
              beforeSectionId,
              afterSectionId,
            })
          : null;

      for (
        let attempt = 0;
        attempt < MAX_IDEMPOTENCY_RACE_RETRIES + 2;
        attempt += 1
      ) {
        try {
          return await trackedUow.run(async (repos) => {
            const locked =
              await loadLockedWritableProject<ProjectSectionResponse>(
                repos,
                actor,
                projectId,
                "project.section.create",
                "project.section.create.denied",
                "project",
                projectId,
              );
            if (!locked.ok) {
              return locked.result;
            }
            const project = locked.project;

            if (
              idempotencyKey !== null &&
              actor.userId !== null &&
              fingerprint !== null
            ) {
              const existing = await repos.idempotency.findByKey(
                actor.userId,
                PROJECT_SECTION_CREATE_OPERATION,
                idempotencyKey,
              );
              if (existing) {
                if (existing.requestFingerprint !== fingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                if (!isValidEntityId("sec", existing.targetId)) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const replay = await repos.sections.findById(
                  existing.targetId as SectionId,
                );
                if (!replay || replay.projectId !== projectId) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                return {
                  ok: true,
                  data: {
                    contractVersion: CONTRACT_VERSION,
                    section: toProjectSectionDto(replay),
                    idempotentReplay: true,
                  },
                };
              }
            }

            const existingSections = await repos.sections.listByProject(projectId, { includeUnsectioned: true });
            const headingId = unsectionedGroupId(projectId);
            if (existingSections.filter(s => s.id !== headingId).length >= MAX_PROJECT_SECTIONS) {
              return fail(409, "CONFLICT", "error.conflict");
            }

            const nowIso = deps.clock.now().toISOString();
            let beforeKey: string | null = null;
            let afterKey: string | null = null;
            let insertAt = existingSections.length;
            let equalBoundaryKeys = false;

            if (beforeSectionId === null && afterSectionId === null) {
              const last = existingSections[existingSections.length - 1];
              beforeKey = last?.sortOrder ?? null;
            } else {
              const byId = new Map(existingSections.map((s) => [s.id, s]));
              const beforeSection =
                beforeSectionId !== null ? (byId.get(beforeSectionId) ?? null) : null;
              const afterSection =
                afterSectionId !== null ? (byId.get(afterSectionId) ?? null) : null;
              if (
                (beforeSectionId !== null && !beforeSection) ||
                (afterSectionId !== null && !afterSection)
              ) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
              const placement = resolveSectionPlacement(
                existingSections,
                beforeSection,
                afterSection,
              );
              if (!placement.ok) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
              insertAt = placement.insertAt;
              beforeKey = placement.beforeKey;
              afterKey = placement.afterKey;
              equalBoundaryKeys = placement.equalBoundaryKeys;
            }

            let sortOrder = equalBoundaryKeys
              ? null
              : generateSortOrderBetween(beforeKey, afterKey);
            let rebalanced = false;
            if (sortOrder === null || needsRebalance(sortOrder)) {
              const freshKeys = generateInitialSortOrders(
                existingSections.length + 1,
              );
              if (existingSections.length > 0) {
                await repos.sections.bulkUpdateSortOrders(
                  existingSections.map((section, idx) => ({
                    id: section.id,
                    sortOrder: freshKeys[idx < insertAt ? idx : idx + 1]!,
                  })),
                  nowIso,
                );
              }
              sortOrder = freshKeys[insertAt]!;
              rebalanced = true;
            }

            const section = await repos.sections.create({
              id: deps.idGenerator.next("sec"),
              workspaceId: project.workspaceId,
              projectId,
              name,
              sortOrder,
              createdBy: actor.userId,
              createdAt: nowIso,
            });

            const response: ProjectSectionResponse = {
              contractVersion: CONTRACT_VERSION,
              section: toProjectSectionDto(section),
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            };

            if (
              idempotencyKey !== null &&
              actor.userId !== null &&
              fingerprint !== null
            ) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: PROJECT_SECTION_CREATE_OPERATION,
                idempotencyKey,
                requestFingerprint: fingerprint,
                workspaceId: project.workspaceId,
                projectId,
                targetType: "project_section",
                targetId: section.id,
                responseJson: JSON.stringify(response),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new IdempotencyRaceRollbackError();
              }
            }

            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId,
              eventType: "project.section.created",
              action: "project.section.create",
              outcome: "succeeded",
              actor,
              targetType: "project_section",
              targetId: section.id,
              reasonCode: null,
              payload: {
                projectId,
                sectionId: section.id,
                name: section.name,
                sortOrder: section.sortOrder,
                sectionVersion: section.version,
                ...(rebalanced ? { rebalanced: true } : {}),
              },
            });

            return { ok: true, data: response };
          });
        } catch (error) {
          if (error instanceof IdempotencyRaceRollbackError) {
            continue;
          }
          throw error;
        }
      }

      throw new Error("Idempotency race retry budget exceeded");
    },

    async updateProjectSection(
      actor: AuditActorContext,
      projectId: ProjectId,
      sectionId: string,
      input: UpdateProjectSectionRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<ProjectSectionResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isValidEntityId("prj", projectId) || !isValidEntityId("sec", sectionId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnexpectedKeys(input, new Set(["name", "expectedVersion"]))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        typeof input.expectedVersion !== "number" ||
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < (sectionId === unsectionedGroupId(projectId) ? 0 : 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = normalizeProjectSectionName(input.name);
      if (name === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return trackedUow.run(async (repos) => {
        const locked = await loadLockedWritableProject<ProjectSectionResponse>(
          repos,
          actor,
          projectId,
          "project.section.update",
          "project.section.update.denied",
          "project_section",
          sectionId,
        );
        if (!locked.ok) {
          return locked.result;
        }
        const project = locked.project;

        const existing = sectionId === unsectionedGroupId(projectId)
          ? (await sectionLayout(repos, project)).unsectioned
          : await repos.sections.findById(sectionId);
        if (!existing || existing.projectId !== projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (existing.version !== input.expectedVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }

        const nowIso = deps.clock.now().toISOString();
        const updated = existing.version === 0
          ? await repos.sections.create({
              id: existing.id, workspaceId: project.workspaceId, projectId, name,
              sortOrder: existing.sortOrder, createdAt: nowIso, createdBy: actor.userId,
            })
          : await repos.sections.update(existing.id, {
              name, expectedVersion: input.expectedVersion, updatedAt: nowIso,
            });
        if (!updated) {
          const current = await repos.sections.findById(existing.id);
          if (current && current.projectId === projectId) {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: current.version,
            });
          }
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: "project.section.updated",
          action: "project.section.update",
          outcome: "succeeded",
          actor,
          targetType: "project_section",
          targetId: updated.id,
          reasonCode: null,
          payload: {
            projectId,
            sectionId: updated.id,
            name: updated.name,
            sortOrder: updated.sortOrder,
            sectionVersion: updated.version,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            section: toProjectSectionDto(updated),
          },
        };
      });
    },

    async reorderProjectSection(
      actor: AuditActorContext,
      projectId: ProjectId,
      sectionId: string,
      input: ReorderProjectSectionRequest & Record<string, unknown>,
    ): Promise<WorkUseCaseResult<ProjectSectionResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isValidEntityId("prj", projectId) || !isValidEntityId("sec", sectionId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnexpectedKeys(
          input,
          new Set(["beforeSectionId", "afterSectionId", "expectedVersion", "expectedBeforeVersion", "expectedAfterVersion"]),
        )
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const beforeSectionId = input.beforeSectionId ?? null;
      const afterSectionId = input.afterSectionId ?? null;
      if (
        beforeSectionId !== null &&
        (typeof beforeSectionId !== "string" || !isValidEntityId("sec", beforeSectionId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        afterSectionId !== null &&
        (typeof afterSectionId !== "string" || !isValidEntityId("sec", afterSectionId))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (beforeSectionId === null && afterSectionId === null) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        beforeSectionId !== null &&
        afterSectionId !== null &&
        beforeSectionId === afterSectionId
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (beforeSectionId === sectionId || afterSectionId === sectionId) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.expectedVersion !== undefined &&
        (typeof input.expectedVersion !== "number" ||
          !Number.isSafeInteger(input.expectedVersion) ||
          input.expectedVersion < (sectionId === unsectionedGroupId(projectId) ? 0 : 1))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return runWorkTx(trackedUow, async (repos) => {
        const locked = await loadLockedWritableProject<ProjectSectionResponse>(
          repos,
          actor,
          projectId,
          "project.section.reorder",
          "project.section.reorder.denied",
          "project_section",
          sectionId,
        );
        if (!locked.ok) {
          return locked.result;
        }
        const project = locked.project;

        const { ordered: allSections, unsectioned } = await sectionLayout(repos, project);
        const newAnchor = unsectioned.version === 0 &&
          (beforeSectionId === unsectioned.id || afterSectionId === unsectioned.id);
        if (newAnchor || (sectionId === unsectioned.id && unsectioned.version === 0)) {
          allSections.push(unsectioned);
        }
        const byId = new Map(allSections.map((s) => [s.id, s]));
        const existing = byId.get(sectionId as SectionId);
        if (!existing) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (input.expectedVersion === undefined) return fail(400, "VALIDATION_ERROR", "error.validation");
        if (existing.version !== input.expectedVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }

        const beforeSection =
          beforeSectionId !== null
            ? (byId.get(beforeSectionId as SectionId) ?? null)
            : null;
        const afterSection =
          afterSectionId !== null
            ? (byId.get(afterSectionId as SectionId) ?? null)
            : null;
        if (
          (beforeSectionId !== null && !beforeSection) ||
          (afterSectionId !== null && !afterSection)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        for (const [anchor, version] of [
          [beforeSection, input.expectedBeforeVersion],
          [afterSection, input.expectedAfterVersion],
        ] as const) {
          if (!anchor && version === undefined) continue;
          if (!anchor || typeof version !== "number" || !Number.isSafeInteger(version) || version < 0) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (anchor.version !== version) {
            return fail(409, "VERSION_CONFLICT", "error.versionConflict");
          }
        }
        const others = allSections.filter((s) => s.id !== existing.id);
        const placement = resolveSectionPlacement(
          others,
          beforeSection,
          afterSection,
        );
        if (!placement.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        const nowIso = deps.clock.now().toISOString();
        // A real section can also be dragged past the virtual last group.
        if (newAnchor) {
          await repos.sections.create({
            id: unsectioned.id, workspaceId: project.workspaceId, projectId, name: "",
            sortOrder: unsectioned.sortOrder, createdBy: actor.userId, createdAt: nowIso,
          });
        }
        let targetKey = placement.equalBoundaryKeys
          ? null
          : generateSortOrderBetween(placement.beforeKey, placement.afterKey);
        let rebalanced = false;

        if (targetKey === null || needsRebalance(targetKey)) {
          rebalanced = true;
          const reordered = [
            ...others.slice(0, placement.insertAt),
            existing,
            ...others.slice(placement.insertAt),
          ];
          const freshKeys = generateInitialSortOrders(reordered.length);
          const otherUpdates: Array<{ id: SectionId; sortOrder: string }> = [];
          targetKey = freshKeys[placement.insertAt]!;
          for (let idx = 0; idx < reordered.length; idx += 1) {
            const item = reordered[idx]!;
            const key = freshKeys[idx]!;
            if (item.id !== existing.id) {
              otherUpdates.push({ id: item.id, sortOrder: key });
            }
          }
          if (otherUpdates.length > 0) {
            await repos.sections.bulkUpdateSortOrders(otherUpdates, nowIso);
          }
        }
        const updated = existing.version === 0
          ? await repos.sections.create({
              id: existing.id, workspaceId: project.workspaceId, projectId, name: "",
              sortOrder: targetKey, createdBy: actor.userId, createdAt: nowIso,
            })
          : await repos.sections.updateSortOrder(existing.id, targetKey, nowIso, input.expectedVersion);

        if (!updated) {
          const current = await repos.sections.findById(existing.id);
          if (current && current.projectId === projectId) {
            throw new RollbackWorkResultError(
              fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: current.version,
              }),
            );
          }
          throw new RollbackWorkResultError(
            fail(404, "NOT_FOUND", "error.notFound"),
          );
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: "project.section.reordered",
          action: "project.section.reorder",
          outcome: "succeeded",
          actor,
          targetType: "project_section",
          targetId: updated.id,
          reasonCode: null,
          payload: {
            projectId,
            sectionId: updated.id,
            sortOrder: updated.sortOrder,
            sectionVersion: updated.version,
            ...(rebalanced ? { rebalanced: true } : {}),
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            section: toProjectSectionDto(updated),
          },
        };
      });
    },

    async deleteProjectSection(
      actor: AuditActorContext,
      projectId: ProjectId,
      sectionId: string,
      input: DeleteProjectSectionRequest & Record<string, unknown> = {},
    ): Promise<WorkUseCaseResult<DeleteProjectSectionResponse>> {
      if (actor.channel === "automation") {
        return fail(403, "FORBIDDEN", "error.forbidden");
      }
      if (!isValidEntityId("prj", projectId) || !isValidEntityId("sec", sectionId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(input) ||
        hasUnexpectedKeys(input, new Set(["fallbackSectionId", "expectedVersion"]))
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.fallbackSectionId !== undefined &&
        input.fallbackSectionId !== null &&
        (typeof input.fallbackSectionId !== "string" ||
          !isValidEntityId("sec", input.fallbackSectionId) ||
          input.fallbackSectionId === sectionId)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        input.expectedVersion !== undefined &&
        (typeof input.expectedVersion !== "number" ||
          !Number.isSafeInteger(input.expectedVersion) ||
          input.expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      return runWorkTx(trackedUow, async (repos) => {
        const locked =
          await loadLockedWritableProject<DeleteProjectSectionResponse>(
            repos,
            actor,
            projectId,
            "project.section.delete",
            "project.section.delete.denied",
            "project_section",
            sectionId,
            "delete",
          );
        if (!locked.ok) {
          return locked.result;
        }
        const project = locked.project;

        const existing = await repos.sections.findById(sectionId as SectionId);
        if (!existing || existing.projectId !== projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (input.expectedVersion === undefined) return fail(400, "VALIDATION_ERROR", "error.validation");
        if (existing.version !== input.expectedVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: existing.version,
          });
        }

        let fallbackSectionId: SectionId | null = null;
        if (
          input.fallbackSectionId !== undefined &&
          input.fallbackSectionId !== null
        ) {
          const fallback = await repos.sections.findById(
            input.fallbackSectionId as SectionId,
          );
          if (
            !fallback ||
            fallback.projectId !== projectId ||
            fallback.id === existing.id
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          fallbackSectionId = fallback.id;
        }

        const nowIso = deps.clock.now().toISOString();
        const reassignedTaskCount =
          await repos.tasks.reassignSectionForProject(
            projectId,
            existing.id,
            fallbackSectionId,
            nowIso,
          );
        const deleted = await repos.sections.softDelete(
          existing.id,
          nowIso,
          input.expectedVersion,
        );
        if (!deleted) {
          const current = await repos.sections.findById(existing.id);
          if (current && current.projectId === projectId) {
            throw new RollbackWorkResultError(
              fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: current.version,
              }),
            );
          }
          throw new RollbackWorkResultError(
            fail(404, "NOT_FOUND", "error.notFound"),
          );
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: "project.section.deleted",
          action: "project.section.delete",
          outcome: "succeeded",
          actor,
          targetType: "project_section",
          targetId: existing.id,
          reasonCode: null,
          payload: {
            projectId,
            sectionId: existing.id,
            fallbackSectionId,
            reassignedTaskCount,
            sectionVersion: existing.version + 1,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            deletedSectionId: existing.id,
            fallbackSectionId,
          },
        };
      });
    },
  };
}
