import {
  CONTRACT_VERSION,
  type ApiErrorCode,
  type AttachmentDto,
  type DeleteAttachmentResponse,
  type ListAttachmentsResponse,
  type ListProjectFilesResponse,
  type ProjectFileItemDto,
  type ProjectFileStatusFilter,
  type ProjectFileTypeFilter,
  type RestoreAttachmentResponse,
  type UploadAttachmentResponse,
} from "@prood/contracts";
import {
  ReplayRejected,
  buildAttachmentProxyPath,
  buildAttachmentStorageKey,
  canReadProject,
  canWriteProjectTasks,
  DEFAULT_ATTACHMENT_MAX_BYTES,
  extractMarkdownImageUrls,
  HARD_ATTACHMENT_MAX_BYTES,
  inspectAttachmentBytes,
  isValidAttachmentOwnerType,
  isValidEntityId,
  MarkdownImageScanLimitError,
  normalizeIdempotencyKey,
  OUTBOX_SCHEMA_VERSION,
  parseAttachmentProxyPath,
  resolveEffectiveProjectRole,
  sanitizeAttachmentFilename,
  type AttachmentId,
  type AttachmentOwnerType,
  type AuditActorContext,
  type EventOutcome,
  type NoteId,
  type ProjectId,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import type { AuditBackpressureGuard } from "./audit-backpressure.js";
import type { AuthorizationEvaluatorPort } from "./authz-port.js";
import type { IdGenerator } from "./id.js";
import type { Clock } from "./index.js";
import type {
  AttachmentRecord,
  AttachmentStoragePort,
  StorageReadResult,
  TransactionRepositories,
  UnitOfWork,
} from "./persistence.js";
import {
  evaluateProjectAuthzInTx,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "./work-helpers.js";

export type AttachmentUseCaseResult<T> =
  | { ok: true; status: 200 | 201; data: T }
  | {
      ok: false;
      status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 503;
      code: ApiErrorCode;
      messageKey: string;
      currentVersion?: number;
      details?: Record<string, unknown>;
    };

function ok<T>(
  status: 200 | 201,
  data: T,
): Extract<AttachmentUseCaseResult<T>, { ok: true }> {
  return { ok: true, status, data };
}

function fail<T>(
  status: 400 | 401 | 403 | 404 | 409 | 413 | 415 | 503,
  code: ApiErrorCode,
  messageKey: string,
  extra?: { currentVersion?: number; details?: Record<string, unknown> },
): Extract<AttachmentUseCaseResult<T>, { ok: false }> {
  return {
    ok: false,
    status,
    code,
    messageKey,
    ...(extra?.currentVersion !== undefined
      ? { currentVersion: extra.currentVersion }
      : {}),
    ...(extra?.details !== undefined ? { details: extra.details } : {}),
  };
}

async function appendOutboxAudit(
  repos: TransactionRepositories,
  idGenerator: IdGenerator,
  input: {
    workspaceId: WorkspaceId | null;
    projectId: ProjectId | null;
    eventType: string;
    action: string;
    outcome: EventOutcome;
    actor: AuditActorContext;
    targetType: string;
    targetId: string | null;
    reasonCode?: string;
    payload: Record<string, unknown>;
    occurredAt: string;
  },
): Promise<void> {
  await repos.outbox.append({
    id: idGenerator.next("out"),
    eventId: idGenerator.next("evt"),
    schemaVersion: OUTBOX_SCHEMA_VERSION,
    workspaceId: input.workspaceId,
    projectId: input.projectId,
    eventType: input.eventType,
    action: input.action,
    outcome: input.outcome,
    actorUserId: input.actor.userId,
    actorType: input.actor.actorType,
    channel: input.actor.channel,
    targetType: input.targetType,
    targetId: input.targetId,
    reasonCode: input.reasonCode ?? null,
    payload: {
      ...input.payload,
      ...(input.actor.userId ? { actorUserId: input.actor.userId } : {}),
    },
    occurredAt: input.occurredAt,
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEFAULT_ATTACHMENT_UPLOAD_GRACE_MS = 60 * 60 * 1000; // 1 hour
export const DEFAULT_ATTACHMENT_DELETED_RETENTION_MS = 30 * DAY_MS;

const OP_ATTACHMENT_UPLOAD = "attachment.upload";
const OP_ATTACHMENT_DELETE = "attachment.delete";
const OP_ATTACHMENT_RESTORE = "attachment.restore";

const PROJECT_FILE_TYPE_FILTERS = new Set<ProjectFileTypeFilter>(["all", "image", "pdf", "other"]);
const PROJECT_FILE_STATUS_FILTERS = new Set<ProjectFileStatusFilter>(["active", "deleted"]);
const PROJECT_FILES_DEFAULT_LIMIT = 50;
const PROJECT_FILES_MAX_LIMIT = 100;
const PROJECT_FILES_MAX_QUERY_LEN = 200;

function parseProjectFilesCursor(
  raw: string,
): { createdAt: string; id: AttachmentId } | null {
  const sep = raw.indexOf("|");
  if (sep <= 0 || sep === raw.length - 1 || raw.indexOf("|", sep + 1) !== -1) {
    return null;
  }
  const createdAt = raw.slice(0, sep);
  const id = raw.slice(sep + 1);
  if (
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/.test(createdAt) ||
    Number.isNaN(Date.parse(createdAt))
  ) {
    return null;
  }
  if (!isValidEntityId("att", id)) {
    return null;
  }
  return { createdAt, id: id as AttachmentId };
}

export interface AttachmentOwnerAccess {
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  canRead: boolean;
  canWrite: boolean;
  writeDualDeny?: boolean;
  writeReasonCode?: string | null;
  policyRevision?: number | null;
}

/**
 * Extension point for Stage 3 PR 18 (notes) and future attachment owners.
 * Defaults to resolving `ownerType === "task"` against the tasks/projects tables.
 */
export type AttachmentOwnerAccessResolver = (
  repos: TransactionRepositories,
  actor: AuditActorContext,
  ownerType: AttachmentOwnerType,
  ownerId: string,
) => Promise<AttachmentOwnerAccess | null>;

export interface AttachmentUseCasesDeps {
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock: Clock;
  storage: AttachmentStoragePort;
  maxBytes?: number;
  resolveOwnerAccess?: AttachmentOwnerAccessResolver;
  authzEvaluator?: AuthorizationEvaluatorPort;
  auditBackpressure?: AuditBackpressureGuard;
}

export interface UploadAttachmentInput {
  workspaceId: string;
  ownerType: string;
  ownerId: string;
  filename?: string | null;
  declaredMime?: string | null;
  bytes: Uint8Array;
  idempotencyKey?: string | null;
}

export interface DownloadAttachmentResult {
  attachment: AttachmentDto;
  body: StorageReadResult["body"];
  sizeBytes: number;
}

export interface DeleteAttachmentInput {
  attachmentId: string;
  expectedVersion?: number;
  idempotencyKey?: string | null;
}

export interface AttachmentGcDeps {
  uow: UnitOfWork;
  storage: AttachmentStoragePort;
  clock?: Clock;
  uploadGraceMs?: number;
  deletedRetentionMs?: number;
  limit?: number;
}

export interface AttachmentGcInput {
  nowIso?: string;
  uploadGraceMs?: number;
  deletedRetentionMs?: number;
  limit?: number;
  sweepUnregistered?: boolean;
  /** Maximum unregistered-sweep entries evaluated per run before yielding cursor. */
  sweepBatchSize?: number;
}

export interface AttachmentGcResult {
  nowIso: string;
  expiredUploadingClaimed: number;
  expiredDeletedClaimed: number;
  deletingPurged: number;
  unregisteredSwept: number;
  abandonedTempFilesRemoved: number;
}

class DeterministicStep3Error extends Error {
  constructor(
    readonly result: AttachmentUseCaseResult<UploadAttachmentResponse>,
  ) {
    super("Deterministic attachment upload finalization failure");
  }
}

class UploadClaimLostError extends Error {
  constructor() {
    super("Attachment upload claim was lost before finalization");
  }
}

class ConcurrentIdempotencyConflict extends Error {
  constructor() {
    super("Concurrent attachment upload idempotency race");
  }
}

function toHex(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  return toHex(digest);
}

async function sha256StringHex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  return sha256Hex(bytes);
}

export function toAttachmentDto(record: AttachmentRecord): AttachmentDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    ownerType: record.ownerType,
    ownerId: record.ownerId,
    filename: record.filename,
    mimeType: record.verifiedMime,
    sizeBytes: record.sizeBytes,
    sha256: record.sha256,
    isInlineImage: record.isInlineImage,
    version: record.version,
    url: buildAttachmentProxyPath(record.id),
    uploadedBy: record.uploadedBy,
    createdAt: record.createdAt,
    deletedAt: record.deletedAt,
  };
}

async function defaultResolveOwnerAccess(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  ownerType: AttachmentOwnerType,
  ownerId: string,
  authzEvaluator?: AuthorizationEvaluatorPort,
  options?: { requireWrite?: boolean },
): Promise<AttachmentOwnerAccess | null> {
  if (ownerType === "task") {
    if (!isValidEntityId("tsk", ownerId)) {
      return null;
    }
    const task = await repos.tasks.findById(ownerId as TaskPublicId);
    if (!task || task.deletedAt !== null) {
      return null;
    }
    const resolved = await resolveTaskEffectiveProject(repos, task);
    if (!resolved) {
      return null;
    }
    const role = await resolveActorProjectRole(
      repos,
      actor.userId,
      resolved.project,
    );
    const legacyRead = canReadProject(role);
    const legacyWrite = canWriteProjectTasks(role);
    const readAuthz = await evaluateProjectAuthzInTx({
      evaluator: authzEvaluator,
      repos,
      actor,
      project: resolved.project,
      resourceType: "task",
      resourceId: task.id,
      resourceVersion: task.version,
      action: "read",
      legacyAllowed: legacyRead,
      entryPoint: "api",
    });
    if (!readAuthz.allowed) {
      return {
        workspaceId: resolved.project.workspaceId,
        projectId: resolved.project.id,
        canRead: false,
        canWrite: false,
      };
    }
    if (!options?.requireWrite) {
      return {
        workspaceId: resolved.project.workspaceId,
        projectId: resolved.project.id,
        canRead: true,
        canWrite: legacyWrite,
      };
    }
    const writeAuthz = await evaluateProjectAuthzInTx({
      evaluator: authzEvaluator,
      repos,
      actor,
      project: resolved.project,
      resourceType: "task",
      resourceId: task.id,
      resourceVersion: task.version,
      action: "write",
      legacyAllowed: legacyWrite,
      entryPoint: "api",
    });
    return {
      workspaceId: resolved.project.workspaceId,
      projectId: resolved.project.id,
      canRead: true,
      canWrite: writeAuthz.allowed,
      writeDualDeny: writeAuthz.deniedByDualEnforcement,
      writeReasonCode: writeAuthz.reasonCode,
      policyRevision: writeAuthz.policyRevision,
    };
  }

  if (ownerType === "note") {
    if (!isValidEntityId("not", ownerId)) {
      return null;
    }
    const note = await repos.notes.findById(ownerId as NoteId);
    if (!note || note.deletedAt !== null) {
      return null;
    }
    if (note.projectId !== null) {
      const project = await repos.projects.findById(note.projectId);
      if (!project || project.workspaceId !== note.workspaceId) {
        return null;
      }
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const legacyRead = canReadProject(role);
      const legacyWrite = canWriteProjectTasks(role);
      const readAuthz = await evaluateProjectAuthzInTx({
        evaluator: authzEvaluator,
        repos,
        actor,
        project,
        resourceType: "note",
        resourceId: note.id,
        resourceVersion: note.version,
        action: "read",
        legacyAllowed: legacyRead,
        entryPoint: "api",
      });
      if (!readAuthz.allowed) {
        return {
          workspaceId: note.workspaceId,
          projectId: project.id,
          canRead: false,
          canWrite: false,
        };
      }
      if (!options?.requireWrite) {
        return {
          workspaceId: note.workspaceId,
          projectId: project.id,
          canRead: true,
          canWrite: legacyWrite,
        };
      }
      const writeAuthz = await evaluateProjectAuthzInTx({
        evaluator: authzEvaluator,
        repos,
        actor,
        project,
        resourceType: "note",
        resourceId: note.id,
        resourceVersion: note.version,
        action: "write",
        legacyAllowed: legacyWrite,
        entryPoint: "api",
      });
      return {
        workspaceId: note.workspaceId,
        projectId: project.id,
        canRead: true,
        canWrite: writeAuthz.allowed,
        writeDualDeny: writeAuthz.deniedByDualEnforcement,
        writeReasonCode: writeAuthz.reasonCode,
        policyRevision: writeAuthz.policyRevision,
      };
    }
    const actorUser = actor.userId
      ? await repos.users.findById(actor.userId)
      : null;
    if (!actorUser || actorUser.disabledAt != null) {
      return {
        workspaceId: note.workspaceId,
        projectId: null,
        canRead: false,
        canWrite: false,
      };
    }
    const membership = await repos.memberships.findByWorkspaceAndUser(
      note.workspaceId,
      actorUser.id,
    );
    return {
      workspaceId: note.workspaceId,
      projectId: null,
      canRead: membership !== null,
      canWrite:
        membership !== null &&
        (membership.role === "admin" || membership.role === "member"),
    };
  }

  return null;
}

function resolveMaxBytes(configured?: number): number {
  if (configured === undefined) {
    return DEFAULT_ATTACHMENT_MAX_BYTES;
  }
  if (!Number.isSafeInteger(configured) || configured <= 0) {
    throw new RangeError("maxBytes must be a positive integer");
  }
  return Math.min(configured, HARD_ATTACHMENT_MAX_BYTES);
}

/**
 * Attachment storage and same-origin authorization proxy use cases
 * implementing ADR-0004 (3-state upload exclusion, fail-closed MIME sniffing,
 * per-request re-authorization, idempotency, and optimistic concurrency).
 */
export function createAttachmentUseCases(deps: AttachmentUseCasesDeps) {
  const maxBytes = resolveMaxBytes(deps.maxBytes);
  const resolveOwner = (
    repos: TransactionRepositories,
    actor: AuditActorContext,
    ownerType: AttachmentOwnerType,
    ownerId: string,
    requireWrite = false,
  ): Promise<AttachmentOwnerAccess | null> =>
    deps.resolveOwnerAccess
      ? deps.resolveOwnerAccess(repos, actor, ownerType, ownerId)
      : defaultResolveOwnerAccess(
          repos,
          actor,
          ownerType,
          ownerId,
          deps.authzEvaluator,
          { requireWrite },
        );

  async function cleanupUncommittedUploading(
    attachmentId: AttachmentId,
    storageKey: string,
    nowIso: string,
  ): Promise<void> {
    const claimed = await deps.uow
      .run(async (repos) =>
        repos.attachments.markDeletingFromUploading(attachmentId, nowIso),
      )
      .catch(() => null);
    if (!claimed) {
      return;
    }
    try {
      await deps.storage.delete(storageKey);
    } catch {
      // Leave the row in `deleting` state so the worker GC retries safely.
      return;
    }
    await deps.uow
      .run(async (repos) => {
        await repos.attachments.deleteDeletingRow(attachmentId);
        if (
          claimed.idempotencyActorId &&
          claimed.idempotencyKey &&
          repos.idempotency.deleteByKey
        ) {
          await repos.idempotency.deleteByKey(
            claimed.idempotencyActorId,
            OP_ATTACHMENT_UPLOAD,
            claimed.idempotencyKey,
          );
        }
      })
      .catch(() => undefined);
  }

  async function recordUploadDenied(
    actor: AuditActorContext,
    input: {
      workspaceId: WorkspaceId | null;
      projectId: ProjectId | null;
      ownerId: string | null;
      reasonCode: string;
      filename?: string;
    },
  ): Promise<void> {
    const nowIso = deps.clock.now().toISOString();
    await deps.uow
      .run(async (repos) => {
        await appendOutboxAudit(repos, deps.idGenerator, {
          workspaceId: input.workspaceId,
          projectId: input.projectId,
          eventType: "attachment.upload.denied",
          action: "attachment.upload",
          outcome: "denied",
          actor,
          targetType: "attachment",
          targetId: input.ownerId,
          reasonCode: input.reasonCode,
          payload: {
            ...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
            ...(input.projectId ? { projectId: input.projectId } : {}),
            ...(input.ownerId ? { ownerId: input.ownerId } : {}),
            ...(input.filename ? { filename: input.filename } : {}),
            reasonCode: input.reasonCode,
          },
          occurredAt: nowIso,
        });
      })
      .catch(() => undefined);
  }

  return {
    maxBytes,

    async uploadAttachment(
      actor: AuditActorContext,
      input: UploadAttachmentInput,
    ): Promise<AttachmentUseCaseResult<UploadAttachmentResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("wks", input.workspaceId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isValidAttachmentOwnerType(input.ownerType)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const ownerId = input.ownerId.trim();
      if (!ownerId) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let idempotencyKey: string | null = null;
      if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
        if (typeof input.idempotencyKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const trimmed = input.idempotencyKey.trim();
        if (trimmed.length > 0) {
          idempotencyKey = normalizeIdempotencyKey(trimmed);
          if (!idempotencyKey) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }
      }

      const bytes = input.bytes;
      if (!(bytes instanceof Uint8Array) || bytes.byteLength === 0) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (bytes.byteLength > maxBytes) {
        return fail(413, "PAYLOAD_TOO_LARGE", "error.attachmentTooLarge");
      }

      const inspection = inspectAttachmentBytes(bytes, {
        filename: input.filename,
        declaredMime: input.declaredMime,
      });
      if (!inspection.ok) {
        const accessPreview = await deps.uow
          .run(async (repos) =>
            resolveOwner(
              repos,
              actor,
              input.ownerType as AttachmentOwnerType,
              ownerId,
              true,
            ),
          )
          .catch(() => null);
        if (!accessPreview || accessPreview.workspaceId !== input.workspaceId || !accessPreview.canRead) {
          await recordUploadDenied(actor, {
            workspaceId: null,
            projectId: null,
            ownerId: null,
            reasonCode: "NOT_FOUND",
          });
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!accessPreview.canWrite) {
          await recordUploadDenied(actor, {
            workspaceId: accessPreview.workspaceId,
            projectId: accessPreview.projectId,
            ownerId,
            reasonCode: "FORBIDDEN",
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        await recordUploadDenied(actor, {
          workspaceId: accessPreview.workspaceId,
          projectId: accessPreview.projectId,
          ownerId,
          reasonCode: inspection.reasonCode,
          filename: sanitizeAttachmentFilename(input.filename),
        });
        return fail(
          415,
          "UNSUPPORTED_MEDIA_TYPE",
          "error.unsupportedMediaType",
        );
      }

      const contentSha256 = await sha256Hex(bytes);
      const requestFingerprint = await sha256StringHex(
        JSON.stringify({
          workspaceId: input.workspaceId,
          ownerType: input.ownerType,
          ownerId,
          filename: inspection.filename,
          verifiedMime: inspection.verifiedMime,
          sizeBytes: bytes.byteLength,
          contentSha256,
        }),
      );

      type Step1Outcome =
        | { kind: "respond"; response: AttachmentUseCaseResult<UploadAttachmentResponse> }
        | { kind: "reserved"; attachment: AttachmentRecord };

      let step1: Step1Outcome | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          step1 = await deps.uow.run(async (repos): Promise<Step1Outcome> => {
            const nowIso = deps.clock.now().toISOString();
            const access = await resolveOwner(
              repos,
              actor,
              input.ownerType as AttachmentOwnerType,
              ownerId,
              true,
            );
            if (
              !access ||
              access.workspaceId !== input.workspaceId ||
              !access.canRead
            ) {
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId: null,
                projectId: null,
                eventType: "attachment.upload.denied",
                action: "attachment.upload",
                outcome: "denied",
                actor,
                targetType: "attachment",
                targetId: null,
                reasonCode: "NOT_FOUND",
                payload: { reasonCode: "NOT_FOUND" },
                occurredAt: nowIso,
              });
              return {
                kind: "respond",
                response: fail(404, "NOT_FOUND", "error.notFound"),
              };
            }
            if (!access.canWrite) {
              const reasonCode = access.writeDualDeny ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN";
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId: access.workspaceId,
                projectId: access.projectId,
                eventType: "attachment.upload.denied",
                action: "attachment.upload",
                outcome: "denied",
                actor,
                targetType: "attachment",
                targetId: ownerId,
                reasonCode,
                payload: {
                  workspaceId: access.workspaceId,
                  ...(access.writeDualDeny
                    ? {
                        accessKitReasonCode: access.writeReasonCode ?? undefined,
                        policyRevision: access.policyRevision ?? undefined,
                      }
                    : {}),
                  ...(access.projectId ? { projectId: access.projectId } : {}),
                  ownerId,
                  reasonCode: "FORBIDDEN",
                },
                occurredAt: nowIso,
              });
              return {
                kind: "respond",
                response: fail(403, "FORBIDDEN", "error.forbidden"),
              };
            }

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                OP_ATTACHMENT_UPLOAD,
                idempotencyKey,
              );
              if (existingKey) {
                if (existingKey.requestFingerprint !== requestFingerprint) {
                  return {
                    kind: "respond",
                    response: fail(409, "CONFLICT", "error.idempotencyConflict"),
                  };
                }
                const existingAttachment = isValidEntityId("att", existingKey.targetId)
                  ? await repos.attachments.findById(existingKey.targetId)
                  : null;
                if (!existingAttachment) {
                  return {
                    kind: "respond",
                    response: fail(409, "CONFLICT", "error.attachmentUploadExpired"),
                  };
                }
                if (existingAttachment.uploadStatus === "uploading") {
                  return {
                    kind: "respond",
                    response: fail(
                      409,
                      "CONFLICT",
                      "error.attachmentUploadInProgress",
                    ),
                  };
                }
                if (existingAttachment.uploadStatus === "deleting") {
                  return {
                    kind: "respond",
                    response: fail(409, "CONFLICT", "error.attachmentUploadExpired"),
                  };
                }
                // `ready`: re-verify current read access & non-deleted state.
                if (existingAttachment.deletedAt !== null) {
                  return {
                    kind: "respond",
                    response: fail(404, "NOT_FOUND", "error.notFound"),
                  };
                }
                return {
                  kind: "respond",
                  response: ok(200, {
                    contractVersion: CONTRACT_VERSION,
                    attachment: toAttachmentDto(existingAttachment),
                    idempotentReplay: true,
                  }),
                };
              }
            }

            const attachmentId = deps.idGenerator.next("att");
            const storageKey = buildAttachmentStorageKey(
              access.workspaceId,
              attachmentId,
            );
            const reserved = await repos.attachments.createUploading({
              id: attachmentId,
              workspaceId: access.workspaceId,
              projectId: access.projectId,
              ownerType: input.ownerType as AttachmentOwnerType,
              ownerId,
              storageKey,
              filename: inspection.filename,
              declaredMime: input.declaredMime?.trim() || null,
              verifiedMime: inspection.verifiedMime,
              isInlineImage: inspection.isInlineImage,
              sizeBytes: bytes.byteLength,
              sha256: contentSha256,
              uploadedBy: actor.userId,
              idempotencyActorId: idempotencyKey ? actor.userId : null,
              idempotencyKey,
              createdAt: nowIso,
            });

            if (idempotencyKey !== null && actor.userId !== null) {
              const insertedKey = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: OP_ATTACHMENT_UPLOAD,
                idempotencyKey,
                requestFingerprint,
                workspaceId: access.workspaceId,
                projectId: access.projectId,
                targetType: "attachment",
                targetId: reserved.id,
                responseJson: JSON.stringify({
                  attachmentId: reserved.id,
                  status: "uploading",
                }),
                createdAt: nowIso,
              });
              if (!insertedKey) {
                // Roll back our reservation and re-check the winning idempotency key.
                throw new ConcurrentIdempotencyConflict();
              }
            }

            return { kind: "reserved", attachment: reserved };
          });
          break;
        } catch (error) {
          if (error instanceof ConcurrentIdempotencyConflict && attempt === 0) {
            continue;
          }
          throw error;
        }
      }

      if (!step1) {
        return fail(409, "CONFLICT", "error.idempotencyConflict");
      }
      if (step1.kind === "respond") {
        return step1.response;
      }

      const reserved = step1.attachment;

      // Step 2: Storage write strictly outside any DB transaction.
      try {
        await deps.storage.put(reserved.storageKey, bytes, {
          contentType: reserved.verifiedMime,
        });
      } catch {
        await cleanupUncommittedUploading(
          reserved.id,
          reserved.storageKey,
          deps.clock.now().toISOString(),
        );
        return fail(503, "SERVICE_UNAVAILABLE", "error.storageUnavailable");
      }

      // Step 3: Conditional `uploading -> ready` finalization transaction.
      try {
        const finalized = await deps.uow.run(async (repos) => {
          const nowIso = deps.clock.now().toISOString();
          const access = await resolveOwner(
            repos,
            actor,
            reserved.ownerType,
            reserved.ownerId,
            true,
          );
          if (
            !access ||
            access.workspaceId !== reserved.workspaceId ||
            !access.canRead
          ) {
            throw new DeterministicStep3Error(
              fail(404, "NOT_FOUND", "error.notFound"),
            );
          }
          if (!access.canWrite) {
            throw new DeterministicStep3Error(
              fail(403, "FORBIDDEN", "error.forbidden"),
            );
          }

          const ready = await repos.attachments.markReadyFromUploading(
            reserved.id,
            nowIso,
          );
          if (!ready) {
            throw new UploadClaimLostError();
          }

          const dto = toAttachmentDto(ready);
          if (
            idempotencyKey !== null &&
            actor.userId !== null &&
            repos.idempotency.updateResponse
          ) {
            const updated = await repos.idempotency.updateResponse(
              actor.userId,
              OP_ATTACHMENT_UPLOAD,
              idempotencyKey,
              JSON.stringify({
                contractVersion: CONTRACT_VERSION,
                attachment: dto,
              }),
            );
            if (!updated) throw new UploadClaimLostError();
          }

          await appendOutboxAudit(repos, deps.idGenerator, {
            workspaceId: ready.workspaceId,
            projectId: access.projectId,
            eventType: "attachment.uploaded",
            action: "attachment.upload",
            outcome: "succeeded",
            actor,
            targetType: "attachment",
            targetId: ready.id,
            payload: {
              workspaceId: ready.workspaceId,
              ...(access.projectId ? { projectId: access.projectId } : {}),
              attachmentId: ready.id,
              ownerType: ready.ownerType,
              ownerId: ready.ownerId,
              filename: ready.filename,
              mimeType: ready.verifiedMime,
              sizeBytes: ready.sizeBytes,
              sha256: ready.sha256,
            },
            occurredAt: nowIso,
          });

          return dto;
        });

        return ok(201, {
          contractVersion: CONTRACT_VERSION,
          attachment: finalized,
          ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
        });
      } catch (error) {
        if (error instanceof UploadClaimLostError) {
          // GC claimed/deleted the reservation before Step 3 finished. Re-verify
          // the row is NOT `ready` before any best-effort object cleanup.
          const current = await deps.uow
            .run(async (repos) => repos.attachments.findById(reserved.id))
            .catch(() => null);
          if (!current || current.uploadStatus !== "ready") {
            await deps.storage.delete(reserved.storageKey).catch(() => undefined);
          }
          return fail(409, "CONFLICT", "error.attachmentUploadExpired");
        }
        if (error instanceof ReplayRejected) {
          await cleanupUncommittedUploading(reserved.id, reserved.storageKey, deps.clock.now().toISOString());
          throw error;
        }
        if (error instanceof DeterministicStep3Error) {
          await cleanupUncommittedUploading(
            reserved.id,
            reserved.storageKey,
            deps.clock.now().toISOString(),
          );
          return error.result;
        }

        // Ambiguous commit error (e.g. dropped connection / timeout):
        // NEVER delete the storage object blindly. Reconcile via a fresh read.
        const reconciled = await deps.uow
          .run(async (repos) => repos.attachments.findById(reserved.id))
          .catch(() => null);
        if (reconciled && reconciled.uploadStatus === "ready") {
          if (reconciled.deletedAt !== null) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          return ok(201, {
            contractVersion: CONTRACT_VERSION,
            attachment: toAttachmentDto(reconciled),
            ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
          });
        }
        // Leave storage untouched for the worker GC after grace expiry.
        throw error;
      }
    },

    async downloadAttachment(
      actor: AuditActorContext,
      attachmentIdRaw: string,
    ): Promise<AttachmentUseCaseResult<DownloadAttachmentResult>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("att", attachmentIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const attachmentId = attachmentIdRaw;

      const authorized = await deps.uow.run(async (repos) => {
        const nowIso = deps.clock.now().toISOString();
        const record = await repos.attachments.findById(attachmentId);
        const access = record
          ? await resolveOwner(
              repos,
              actor,
              record.ownerType,
              record.ownerId,
            )
          : null;
        const currentProjectId =
          record && access && access.workspaceId === record.workspaceId
            ? access.projectId
            : (record?.projectId ?? null);
        if (
          !record ||
          record.uploadStatus !== "ready" ||
          record.deletedAt !== null
        ) {
          await appendOutboxAudit(repos, deps.idGenerator, {
            workspaceId: record ? record.workspaceId : null,
            projectId: currentProjectId,
            eventType: "attachment.download.denied",
            action: "attachment.download",
            outcome: "denied",
            actor,
            targetType: "attachment",
            targetId: attachmentId,
            reasonCode: "NOT_FOUND",
            payload: {
              ...(record ? { workspaceId: record.workspaceId } : {}),
              ...(currentProjectId ? { projectId: currentProjectId } : {}),
              attachmentId,
              reasonCode: "NOT_FOUND",
            },
            occurredAt: nowIso,
          });
          return null;
        }

        if (
          !access ||
          access.workspaceId !== record.workspaceId ||
          !access.canRead
        ) {
          await appendOutboxAudit(repos, deps.idGenerator, {
            workspaceId: record.workspaceId,
            projectId: currentProjectId,
            eventType: "attachment.download.denied",
            action: "attachment.download",
            outcome: "denied",
            actor,
            targetType: "attachment",
            targetId: record.id,
            reasonCode: "NOT_FOUND",
            payload: {
              workspaceId: record.workspaceId,
              ...(currentProjectId ? { projectId: currentProjectId } : {}),
              attachmentId: record.id,
              reasonCode: "NOT_FOUND",
            },
            occurredAt: nowIso,
          });
          return null;
        }

        await appendOutboxAudit(repos, deps.idGenerator, {
          workspaceId: record.workspaceId,
          projectId: currentProjectId,
          eventType: "attachment.downloaded",
          action: "attachment.download",
          outcome: "succeeded",
          actor,
          targetType: "attachment",
          targetId: record.id,
          payload: {
            workspaceId: record.workspaceId,
            ...(currentProjectId ? { projectId: currentProjectId } : {}),
            attachmentId: record.id,
            ownerType: record.ownerType,
            ownerId: record.ownerId,
            filename: record.filename,
            mimeType: record.verifiedMime,
            sizeBytes: record.sizeBytes,
          },
          occurredAt: nowIso,
        });

        return record;
      });

      if (!authorized) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      // Storage read strictly outside any DB transaction.
      const stored = await deps.storage.get(authorized.storageKey);
      if (!stored) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      return ok(200, {
        attachment: toAttachmentDto(authorized),
        body: stored.body,
        sizeBytes: stored.sizeBytes ?? authorized.sizeBytes,
      });
    },

    async listOwnerAttachments(
      actor: AuditActorContext,
      input: { ownerType: AttachmentOwnerType; ownerId: string },
    ): Promise<AttachmentUseCaseResult<ListAttachmentsResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);
      return runRead(async (repos) => {
        const access = await resolveOwner(
          repos,
          actor,
          input.ownerType,
          input.ownerId,
        );
        if (!access || !access.canRead) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const rows = await repos.attachments.listReadyByOwner(
          input.ownerType,
          input.ownerId,
        );
        return ok(200, {
          contractVersion: CONTRACT_VERSION,
          attachments: rows.map(toAttachmentDto),
        });
      });
    },

    async listProjectFiles(
      actor: AuditActorContext,
      input: {
        projectId: string;
        type?: string;
        status?: string;
        q?: string;
        limit?: number;
        cursor?: string;
      },
    ): Promise<AttachmentUseCaseResult<ListProjectFilesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("prj", input.projectId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const typeRaw = input.type?.trim() || "all";
      if (!PROJECT_FILE_TYPE_FILTERS.has(typeRaw as ProjectFileTypeFilter)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const type = typeRaw as ProjectFileTypeFilter;

      const statusRaw = input.status?.trim() || "active";
      if (!PROJECT_FILE_STATUS_FILTERS.has(statusRaw as ProjectFileStatusFilter)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const status = statusRaw as ProjectFileStatusFilter;

      const q = input.q?.trim() ?? "";
      if (q.length > PROJECT_FILES_MAX_QUERY_LEN) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const rawLimit = input.limit ?? PROJECT_FILES_DEFAULT_LIMIT;
      if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const limit = Math.min(rawLimit, PROJECT_FILES_MAX_LIMIT);

      let cursor: { createdAt: string; id: AttachmentId } | null = null;
      if (input.cursor !== undefined && input.cursor.trim() !== "") {
        cursor = parseProjectFilesCursor(input.cursor.trim());
        if (!cursor) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      const projectId = input.projectId as ProjectId;
      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);
      return runRead(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthzInTx({
          evaluator: deps.authzEvaluator,
          repos,
          actor,
          project,
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "api",
        });
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (status === "deleted") {
          const writeAuthz = await evaluateProjectAuthzInTx({
            evaluator: deps.authzEvaluator,
            repos,
            actor,
            project,
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
            entryPoint: "api",
          });
          if (!writeAuthz.allowed) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }

        const collected: ProjectFileItemDto[] = [];
        const ownerAccessCache = new Map<string, AttachmentOwnerAccess | null>();
        const sortTs = (rec: AttachmentRecord) =>
          status === "deleted" ? (rec.deletedAt ?? rec.createdAt) : rec.createdAt;
        let pageCursor = cursor;
        let hasMore = false;
        let exhausted = false;
        let lastScannedCursor: string | null = null;
        const maxScanRounds = 5;
        for (let round = 0; round < maxScanRounds; round += 1) {
          const batch = await repos.attachments.listByProject({
            workspaceId: project.workspaceId,
            projectId: project.id,
            type,
            status,
            ...(q ? { q } : {}),
            limit,
            cursor: pageCursor,
          });
          if (batch.length === 0) {
            exhausted = true;
            break;
          }
          for (let i = 0; i < batch.length; i += 1) {
            const entry = batch[i]!;
            const cacheKey = `${entry.record.ownerType}:${entry.record.ownerId}`;
            let access = ownerAccessCache.get(cacheKey);
            if (access === undefined) {
              // H1: Authorize against the owner's true effective project (placements are never grants).
              access = await resolveOwner(
                repos,
                actor,
                entry.record.ownerType,
                entry.record.ownerId,
                true,
              );
              ownerAccessCache.set(cacheKey, access);
            }
            if (
              !access ||
              access.workspaceId !== project.workspaceId ||
              !access.canRead ||
              (status === "deleted" && !access.canWrite)
            ) {
              continue;
            }
            if (collected.length >= limit) {
              hasMore = true;
              break;
            }
            collected.push({
              attachment: toAttachmentDto(entry.record),
              ownerType: entry.record.ownerType,
              ownerId: entry.record.ownerId,
              ownerTitle: entry.ownerTitle,
              ownerIssueKey: entry.ownerIssueKey,
              uploadedByDisplayName: entry.uploadedByDisplayName,
              canWrite: access.canWrite,
            });
          }
          if (hasMore) {
            break;
          }
          if (batch.length <= limit) {
            exhausted = true;
            break;
          }
          const last = batch[batch.length - 1]!;
          const lastTs = sortTs(last.record);
          pageCursor = { createdAt: lastTs, id: last.record.id };
          lastScannedCursor = `${lastTs}|${last.record.id}`;
        }

        const lastItem = collected[collected.length - 1];
        const nextCursor =
          hasMore && lastItem
            ? `${status === "deleted" ? (lastItem.attachment.deletedAt ?? lastItem.attachment.createdAt) : lastItem.attachment.createdAt}|${lastItem.attachment.id}`
            : !exhausted && lastScannedCursor
              ? lastScannedCursor
              : null;
        return ok(200, {
          contractVersion: CONTRACT_VERSION,
          items: collected,
          nextCursor,
        });
      });
    },

    async restoreAttachment(
      actor: AuditActorContext,
      input: {
        attachmentId: string;
        expectedVersion?: number;
        idempotencyKey?: string | null;
      },
    ): Promise<AttachmentUseCaseResult<RestoreAttachmentResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("att", input.attachmentId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input.expectedVersion !== undefined &&
        (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let idempotencyKey: string | null = null;
      if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
        if (typeof input.idempotencyKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const trimmed = input.idempotencyKey.trim();
        if (trimmed.length > 0) {
          idempotencyKey = normalizeIdempotencyKey(trimmed);
          if (!idempotencyKey) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }
      }

      const attachmentId = input.attachmentId;
      if (deps.auditBackpressure) {
        const blocked =
          await deps.auditBackpressure.assertAllowed<RestoreAttachmentResponse>(
            "attachment.restore",
          );
        if (blocked) {
          return fail(503, blocked.code, blocked.messageKey, {
            details: blocked.details,
          });
        }
      }
      const requestFingerprint = await sha256StringHex(
        JSON.stringify({ attachmentId, action: "restore" }),
      );

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          return await deps.uow.run(async (repos) => {
            const nowIso = deps.clock.now().toISOString();

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                OP_ATTACHMENT_RESTORE,
                idempotencyKey,
              );
              if (existingKey) {
                if (existingKey.requestFingerprint !== requestFingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const existing = await repos.attachments.findById(attachmentId);
                if (!existing) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const access = await resolveOwner(
                  repos,
                  actor,
                  existing.ownerType,
                  existing.ownerId,
                  true,
                );
                if (
                  !access ||
                  access.workspaceId !== existing.workspaceId ||
                  !access.canRead
                ) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                if (!access.canWrite) {
                  return fail(403, "FORBIDDEN", "error.forbidden");
                }
                if (existing.deletedAt !== null || existing.uploadStatus !== "ready") {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                return ok(200, {
                  contractVersion: CONTRACT_VERSION,
                  attachment: toAttachmentDto(existing),
                  idempotentReplay: true,
                });
              }
            }

            const current = await repos.attachments.findById(attachmentId);
            if (!current || current.uploadStatus !== "ready") {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const access = await resolveOwner(
              repos,
              actor,
              current.ownerType,
              current.ownerId,
              true,
            );
            const currentProjectId =
              access && access.workspaceId === current.workspaceId
                ? access.projectId
                : current.projectId;
            if (
              !access ||
              access.workspaceId !== current.workspaceId ||
              !access.canRead
            ) {
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId: current.workspaceId,
                projectId: currentProjectId,
                eventType: "attachment.restore.denied",
                action: "attachment.restore",
                outcome: "denied",
                actor,
                targetType: "attachment",
                targetId: current.id,
                reasonCode: "NOT_FOUND",
                payload: {
                  workspaceId: current.workspaceId,
                  ...(currentProjectId ? { projectId: currentProjectId } : {}),
                  attachmentId: current.id,
                  reasonCode: "NOT_FOUND",
                },
                occurredAt: nowIso,
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (!access.canWrite) {
              const reasonCode = access.writeDualDeny ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN";
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId: current.workspaceId,
                projectId: currentProjectId,
                eventType: "attachment.restore.denied",
                action: "attachment.restore",
                outcome: "denied",
                actor,
                targetType: "attachment",
                targetId: current.id,
                reasonCode,
                payload: {
                  workspaceId: current.workspaceId,
                  ...(currentProjectId ? { projectId: currentProjectId } : {}),
                  ...(access.writeDualDeny
                    ? {
                        accessKitReasonCode: access.writeReasonCode ?? undefined,
                        policyRevision: access.policyRevision ?? undefined,
                      }
                    : {}),
                  attachmentId: current.id,
                  reasonCode: "FORBIDDEN",
                },
                occurredAt: nowIso,
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            if (current.deletedAt === null) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const winnerKey = await repos.idempotency.findByKey(
                  actor.userId,
                  OP_ATTACHMENT_RESTORE,
                  idempotencyKey,
                );
                if (winnerKey) {
                  throw new ConcurrentIdempotencyConflict();
                }
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            if (input.expectedVersion === undefined) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            const restored = await repos.attachments.restore({
              id: current.id,
              expectedVersion: input.expectedVersion,
              restoredAt: nowIso,
            });
            if (!restored.ok) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const winnerKey = await repos.idempotency.findByKey(
                  actor.userId,
                  OP_ATTACHMENT_RESTORE,
                  idempotencyKey,
                );
                if (winnerKey) {
                  throw new ConcurrentIdempotencyConflict();
                }
              }
              if (restored.reason === "VERSION_CONFLICT") {
                return fail(
                  409,
                  "VERSION_CONFLICT",
                  "error.versionConflict",
                  { currentVersion: restored.currentVersion },
                );
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const response: RestoreAttachmentResponse = {
              contractVersion: CONTRACT_VERSION,
              attachment: toAttachmentDto(restored.record),
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            };

            if (idempotencyKey !== null && actor.userId !== null) {
              const insertedKey = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: OP_ATTACHMENT_RESTORE,
                idempotencyKey,
                requestFingerprint,
                workspaceId: current.workspaceId,
                projectId: currentProjectId,
                targetType: "attachment",
                targetId: current.id,
                responseJson: JSON.stringify(response),
                createdAt: nowIso,
              });
              if (!insertedKey) {
                throw new ConcurrentIdempotencyConflict();
              }
            }

            await appendOutboxAudit(repos, deps.idGenerator, {
              workspaceId: current.workspaceId,
              projectId: currentProjectId,
              eventType: "attachment.restored",
              action: "attachment.restore",
              outcome: "succeeded",
              actor,
              targetType: "attachment",
              targetId: current.id,
              payload: {
                workspaceId: current.workspaceId,
                ...(currentProjectId ? { projectId: currentProjectId } : {}),
                attachmentId: current.id,
                ownerType: current.ownerType,
                ownerId: current.ownerId,
                version: restored.record.version,
              },
              occurredAt: nowIso,
            });

            return ok(200, response);
          });
        } catch (error) {
          if (error instanceof ConcurrentIdempotencyConflict && attempt === 0) {
            continue;
          }
          if (error instanceof ConcurrentIdempotencyConflict) {
            return fail(409, "CONFLICT", "error.idempotencyConflict");
          }
          throw error;
        }
      }
      return fail(409, "CONFLICT", "error.idempotencyConflict");
    },

    async deleteAttachment(
      actor: AuditActorContext,
      input: DeleteAttachmentInput,
    ): Promise<AttachmentUseCaseResult<DeleteAttachmentResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("att", input.attachmentId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input.expectedVersion !== undefined &&
        (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let idempotencyKey: string | null = null;
      if (input.idempotencyKey !== undefined && input.idempotencyKey !== null) {
        if (typeof input.idempotencyKey !== "string") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        const trimmed = input.idempotencyKey.trim();
        if (trimmed.length > 0) {
          idempotencyKey = normalizeIdempotencyKey(trimmed);
          if (!idempotencyKey) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }
      }

      const attachmentId = input.attachmentId;
      if (deps.auditBackpressure) {
        const blocked =
          await deps.auditBackpressure.assertAllowed<DeleteAttachmentResponse>(
            "attachment.delete",
          );
        if (blocked) {
          return fail(503, blocked.code, blocked.messageKey, {
            details: blocked.details,
          });
        }
      }
      const requestFingerprint = await sha256StringHex(
        JSON.stringify({ attachmentId }),
      );

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          return await deps.uow.run(async (repos) => {
            const nowIso = deps.clock.now().toISOString();

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                OP_ATTACHMENT_DELETE,
                idempotencyKey,
              );
              if (existingKey) {
                if (existingKey.requestFingerprint !== requestFingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const existing = await repos.attachments.findById(attachmentId);
                if (!existing) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const access = await resolveOwner(
                  repos,
                  actor,
                  existing.ownerType,
                  existing.ownerId,
                  true,
                );
                if (
                  !access ||
                  access.workspaceId !== existing.workspaceId ||
                  !access.canRead
                ) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                if (!access.canWrite) {
                  return fail(403, "FORBIDDEN", "error.forbidden");
                }
                if (existing.deletedAt === null) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                return ok(200, {
                  contractVersion: CONTRACT_VERSION,
                  attachmentId: existing.id,
                  version: existing.version,
                  deletedAt: existing.deletedAt,
                  idempotentReplay: true,
                });
              }
            }

            const current = await repos.attachments.findById(attachmentId);
            if (!current || current.uploadStatus !== "ready") {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const access = await resolveOwner(
              repos,
              actor,
              current.ownerType,
              current.ownerId,
              true,
            );
            const currentProjectId =
              access && access.workspaceId === current.workspaceId
                ? access.projectId
                : current.projectId;
            if (
              !access ||
              access.workspaceId !== current.workspaceId ||
              !access.canRead
            ) {
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId: current.workspaceId,
                projectId: currentProjectId,
                eventType: "attachment.delete.denied",
                action: "attachment.delete",
                outcome: "denied",
                actor,
                targetType: "attachment",
                targetId: current.id,
                reasonCode: "NOT_FOUND",
                payload: {
                  workspaceId: current.workspaceId,
                  ...(currentProjectId ? { projectId: currentProjectId } : {}),
                  attachmentId: current.id,
                  reasonCode: "NOT_FOUND",
                },
                occurredAt: nowIso,
              });
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (!access.canWrite) {
              const reasonCode = access.writeDualDeny ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN";
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId: current.workspaceId,
                projectId: currentProjectId,
                eventType: "attachment.delete.denied",
                action: "attachment.delete",
                outcome: "denied",
                actor,
                targetType: "attachment",
                targetId: current.id,
                reasonCode,
                payload: {
                  workspaceId: current.workspaceId,
                  ...(currentProjectId ? { projectId: currentProjectId } : {}),
                  ...(access.writeDualDeny
                    ? {
                        accessKitReasonCode: access.writeReasonCode ?? undefined,
                        policyRevision: access.policyRevision ?? undefined,
                      }
                    : {}),
                  attachmentId: current.id,
                  reasonCode: "FORBIDDEN",
                },
                occurredAt: nowIso,
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            if (current.deletedAt !== null) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const winnerKey = await repos.idempotency.findByKey(
                  actor.userId,
                  OP_ATTACHMENT_DELETE,
                  idempotencyKey,
                );
                if (winnerKey) {
                  throw new ConcurrentIdempotencyConflict();
                }
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            if (input.expectedVersion === undefined) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            const deleted = await repos.attachments.softDelete({
              id: current.id,
              expectedVersion: input.expectedVersion,
              deletedAt: nowIso,
            });
            if (!deleted.ok) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const winnerKey = await repos.idempotency.findByKey(
                  actor.userId,
                  OP_ATTACHMENT_DELETE,
                  idempotencyKey,
                );
                if (winnerKey) {
                  throw new ConcurrentIdempotencyConflict();
                }
              }
              if (deleted.reason === "VERSION_CONFLICT") {
                return fail(
                  409,
                  "VERSION_CONFLICT",
                  "error.versionConflict",
                  { currentVersion: deleted.currentVersion },
                );
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const response: DeleteAttachmentResponse = {
              contractVersion: CONTRACT_VERSION,
              attachmentId: deleted.record.id,
              version: deleted.record.version,
              deletedAt: deleted.record.deletedAt!,
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            };

            if (idempotencyKey !== null && actor.userId !== null) {
              const insertedKey = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: OP_ATTACHMENT_DELETE,
                idempotencyKey,
                requestFingerprint,
                workspaceId: current.workspaceId,
                projectId: currentProjectId,
                targetType: "attachment",
                targetId: current.id,
                responseJson: JSON.stringify(response),
                createdAt: nowIso,
              });
              if (!insertedKey) {
                // Another concurrent DELETE claimed this idempotency key first:
                // roll back this soft-delete and resolve against the winning key.
                throw new ConcurrentIdempotencyConflict();
              }
            }

            await appendOutboxAudit(repos, deps.idGenerator, {
              workspaceId: current.workspaceId,
              projectId: currentProjectId,
              eventType: "attachment.deleted",
              action: "attachment.delete",
              outcome: "succeeded",
              actor,
              targetType: "attachment",
              targetId: current.id,
              payload: {
                workspaceId: current.workspaceId,
                ...(currentProjectId ? { projectId: currentProjectId } : {}),
                attachmentId: current.id,
                ownerType: current.ownerType,
                ownerId: current.ownerId,
                version: deleted.record.version,
              },
              occurredAt: nowIso,
            });

            return ok(200, response);
          });
        } catch (error) {
          if (error instanceof ConcurrentIdempotencyConflict && attempt === 0) {
            continue;
          }
          if (error instanceof ConcurrentIdempotencyConflict) {
            return fail(409, "CONFLICT", "error.idempotencyConflict");
          }
          throw error;
        }
      }
      return fail(409, "CONFLICT", "error.idempotencyConflict");
    },
  };
}

/**
 * Attachment garbage collector implementing ADR-0004 §4.4:
 * 1. Atomically claims expired `uploading` reservations (`uploading -> deleting`)
 * 2. Atomically claims retention-expired soft-deleted attachments (`ready -> deleting`)
 * 3. Deletes physical objects outside DB transactions, then removes `deleting` rows
 * 4. Periodically sweeps unregistered storage objects older than the upload grace
 *    window after verifying right before delete that no DB row exists.
 */
export function createAttachmentGcUseCase(deps: AttachmentGcDeps) {
  const clock = deps.clock ?? { now: () => new Date() };
  const defaultGraceMs =
    deps.uploadGraceMs ?? DEFAULT_ATTACHMENT_UPLOAD_GRACE_MS;
  const defaultDeletedRetentionMs =
    deps.deletedRetentionMs ?? DEFAULT_ATTACHMENT_DELETED_RETENTION_MS;
  const defaultLimit = deps.limit ?? 100;
  let sweepCursor: string | null = null;

  async function runOnce(
    input: AttachmentGcInput = {},
  ): Promise<AttachmentGcResult> {
    const now = input.nowIso ? new Date(input.nowIso) : clock.now();
    if (!Number.isFinite(now.getTime())) {
      throw new RangeError(`Invalid GC timestamp: ${input.nowIso}`);
    }
    const nowMs = now.getTime();
    const nowIso = now.toISOString();
    const uploadGraceMs = input.uploadGraceMs ?? defaultGraceMs;
    const deletedRetentionMs =
      input.deletedRetentionMs ?? defaultDeletedRetentionMs;
    const limit = input.limit ?? defaultLimit;
    const sweepUnregistered = input.sweepUnregistered ?? true;
    const sweepBatchSize = input.sweepBatchSize ?? Math.max(limit * 10, 1000);

    const uploadCutoffIso = new Date(nowMs - uploadGraceMs).toISOString();
    const deletedCutoffIso = new Date(nowMs - deletedRetentionMs).toISOString();

    // Step 1: Claim expired `uploading` rows into `deleting` atomically.
    const expiredUploadingClaimed = await deps.uow.run(async (repos) => {
      const candidates = await repos.attachments.listExpiredUploading(
        uploadCutoffIso,
        limit,
      );
      let claimed = 0;
      for (const candidate of candidates) {
        const updated = await repos.attachments.markDeletingFromUploading(
          candidate.id,
          nowIso,
          { createdBeforeIso: uploadCutoffIso },
        );
        if (updated) {
          claimed += 1;
        }
      }
      return claimed;
    });

    // Step 2: Claim retention-expired soft-deleted rows into `deleting`.
    const expiredDeletedClaimed = await deps.uow.run(async (repos) => {
      const candidates = await repos.attachments.listExpiredDeletedReady(
        deletedCutoffIso,
        limit,
      );
      let claimed = 0;
      for (const candidate of candidates) {
        const updated = await repos.attachments.markDeletingFromDeletedReady(
          candidate.id,
          deletedCutoffIso,
          nowIso,
        );
        if (updated) {
          claimed += 1;
        }
      }
      return claimed;
    });

    // Step 3: Physically delete objects for `deleting` rows outside DB TX,
    // then finalize DB row removal only after physical delete succeeds.
    const toDelete = await deps.uow.run(async (repos) =>
      repos.attachments.listDeleting(limit),
    );
    let deletingPurged = 0;
    for (const row of toDelete) {
      await deps.storage.delete(row.storageKey);
      const removed = await deps.uow.run(async (repos) => {
        const deletedRow = await repos.attachments.deleteDeletingRow(row.id);
        if (
          deletedRow &&
          row.deletedAt === null &&
          row.idempotencyActorId &&
          row.idempotencyKey &&
          repos.idempotency.deleteByKey
        ) {
          await repos.idempotency.deleteByKey(
            row.idempotencyActorId,
            OP_ATTACHMENT_UPLOAD,
            row.idempotencyKey,
          );
        }
        return deletedRow;
      });
      if (removed) {
        deletingPurged += 1;
      }
    }

    // Step 4: Mandatory periodic sweep of unregistered objects older than grace.
    // Maintains a deterministic key cursor across batches so registered objects
    // at the start of the listing can never starve orphan cleanup later in the keyspace.
    let unregisteredSwept = 0;
    let abandonedTempFilesRemoved = 0;
    if (sweepUnregistered) {
      const sweepCutoffMs = nowMs - uploadGraceMs;
      if (deps.storage.cleanupAbandonedTempFiles) {
        abandonedTempFilesRemoved = await deps.storage.cleanupAbandonedTempFiles(
          new Date(sweepCutoffMs),
        );
      }
      let evaluated = 0;
      let hitBatchLimit = false;
      let lastKeySeen: string | null = sweepCursor;
      for await (const obj of deps.storage.list("ws/")) {
        if (sweepCursor !== null && obj.storageKey <= sweepCursor) {
          continue;
        }
        if (evaluated >= sweepBatchSize) {
          hitBatchLimit = true;
          break;
        }
        evaluated += 1;
        lastKeySeen = obj.storageKey;
        if (obj.lastModified.getTime() >= sweepCutoffMs) {
          continue;
        }
        const runRead = deps.uow.runReadOnly
          ? deps.uow.runReadOnly.bind(deps.uow)
          : deps.uow.run.bind(deps.uow);
        const existing = await runRead(async (repos) =>
          repos.attachments.findByStorageKey(obj.storageKey),
        );
        if (existing) {
          continue;
        }
        const removed = await deps.storage.delete(obj.storageKey);
        if (removed) {
          unregisteredSwept += 1;
        }
      }
      sweepCursor = hitBatchLimit ? lastKeySeen : null;
    }

    return {
      nowIso,
      expiredUploadingClaimed,
      expiredDeletedClaimed,
      deletingPurged,
      unregisteredSwept,
      abandonedTempFilesRemoved,
    };
  }

  return { runOnce };
}

// ---------------------------------------------------------------------------
// Shared ADR-0004 media reference validation (notes, tasks, comments)
// ---------------------------------------------------------------------------

export interface MediaRefToValidate {
  readonly attachmentId: AttachmentId;
  readonly usageKind: "image" | "file" | "avatar";
}

export async function canActorReadAttachment(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  ownerType: "task" | "note",
  ownerId: string,
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<boolean> {
  if (!actor.userId) return false;
  if (ownerType === "task") {
    if (!isValidEntityId("tsk", ownerId)) return false;
    const task = await repos.tasks.findById(ownerId as TaskPublicId);
    if (!task || task.deletedAt !== null) return false;
    const resolved = await resolveTaskEffectiveProject(repos, task);
    if (!resolved || resolved.project.workspaceId !== workspaceId) return false;
    const role = await resolveActorProjectRole(repos, actor.userId, resolved.project);
    const taskReadAuthz = await evaluateProjectAuthzInTx({
      evaluator: authzEvaluator,
      repos,
      actor,
      project: resolved.project,
      resourceType: "task",
      resourceId: task.id,
      resourceVersion: task.version,
      action: "read",
      legacyAllowed: canReadProject(role),
    });
    return taskReadAuthz.allowed;
  }
  if (ownerType === "note") {
    if (!isValidEntityId("not", ownerId)) return false;
    const note = await repos.notes.findById(ownerId as NoteId);
    if (!note || note.deletedAt !== null || note.workspaceId !== workspaceId) {
      return false;
    }
    if (note.projectId !== null) {
      const project = await repos.projects.findById(note.projectId);
      if (!project || project.workspaceId !== workspaceId || project.deletedAt !== null) {
        return false;
      }
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const noteReadAuthz = await evaluateProjectAuthzInTx({
        evaluator: authzEvaluator,
        repos,
        actor,
        project,
        resourceType: "note",
        resourceId: note.id,
        resourceVersion: note.version,
        action: "read",
        legacyAllowed: canReadProject(role),
      });
      return noteReadAuthz.allowed;
    }
    const actorUser = await repos.users.findById(actor.userId);
    if (!actorUser || actorUser.disabledAt !== null) {
      return false;
    }
    const membership = await repos.memberships.findByWorkspaceAndUser(
      workspaceId,
      actor.userId,
    );
    return membership !== null;
  }
  return false;
}

export async function validateNewMediaRefs(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  newRefs: readonly MediaRefToValidate[],
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<string | null> {
  if (newRefs.length === 0) return null;
  const attachmentCache = new Map<
    string,
    Awaited<ReturnType<TransactionRepositories["attachments"]["findById"]>>
  >();
  const ownerReadCache = new Map<string, boolean>();

  for (const ref of newRefs) {
    let record = attachmentCache.get(ref.attachmentId);
    if (record === undefined) {
      record = await repos.attachments.findById(ref.attachmentId);
      attachmentCache.set(ref.attachmentId, record);
    }
    if (
      !record ||
      record.workspaceId !== workspaceId ||
      record.uploadStatus !== "ready" ||
      record.deletedAt !== null
    ) {
      return `Attachment ${ref.attachmentId} is unavailable`;
    }
    // Check actor readability BEFORE inspecting attachment type so excluded
    // users cannot probe whether a private attachment exists or is an image.
    const ownerKey = `${record.ownerType}:${record.ownerId}`;
    let readable = ownerReadCache.get(ownerKey);
    if (readable === undefined) {
      readable = await canActorReadAttachment(
        repos,
        actor,
        workspaceId,
        record.ownerType,
        record.ownerId,
        authzEvaluator,
      );
      ownerReadCache.set(ownerKey, readable);
    }
    if (!readable) {
      return `Attachment ${ref.attachmentId} is unavailable`;
    }
    if (
      (ref.usageKind === "image" || ref.usageKind === "avatar") &&
      !record.isInlineImage
    ) {
      return `Attachment ${ref.attachmentId} is not a verified inline image`;
    }
  }
  return null;
}

/**
 * Validates newly introduced Markdown image references (`![alt](url)`) against
 * ADR-0004: rejects non-`/api/v1/attachments/<attId>` URLs (external `http(s):`,
 * `//`, `data:`, `blob:`, etc.) and validates newly added attachment IDs for
 * same-workspace, ready, non-deleted, verified inline-image, and actor read
 * access. Pre-existing URLs present in `prevMarkdown` are skipped so edits
 * never break when an older attachment expires or is removed.
 */
export async function extractAndValidateMarkdownImageRefsInTx(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  prevMarkdown: string,
  nextMarkdown: string,
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<string | null> {
  let nextUrls: string[];
  let prevUrlSet: Set<string>;
  try {
    nextUrls = extractMarkdownImageUrls(nextMarkdown);
    if (nextUrls.length === 0) {
      return null;
    }
    prevUrlSet = new Set(extractMarkdownImageUrls(prevMarkdown));
  } catch (err) {
    if (err instanceof MarkdownImageScanLimitError) {
      return "Markdown image syntax exceeded complexity limit";
    }
    throw err;
  }
  const prevAttIds = new Set<string>();
  for (const prevUrl of prevUrlSet) {
    const parsedPrev = parseAttachmentProxyPath(prevUrl);
    if (parsedPrev) {
      prevAttIds.add(parsedPrev);
    }
  }

  const newRefs: MediaRefToValidate[] = [];
  const seenNewAttIds = new Set<string>();

  for (const rawUrl of nextUrls) {
    if (prevUrlSet.has(rawUrl)) {
      continue;
    }
    const attachmentId = parseAttachmentProxyPath(rawUrl);
    if (!attachmentId) {
      return "Image URL must reference a verified /api/v1/attachments/<id> attachment";
    }
    if (prevAttIds.has(attachmentId) || seenNewAttIds.has(attachmentId)) {
      continue;
    }
    seenNewAttIds.add(attachmentId);
    newRefs.push({ attachmentId, usageKind: "image" });
  }

  if (newRefs.length === 0) {
    return null;
  }

  return validateNewMediaRefs(
    repos,
    actor,
    workspaceId,
    newRefs,
    authzEvaluator,
  );
}
