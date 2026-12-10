import { parseDoc } from "@nobita/core";
import {
  evaluateProjectAuthzInTx,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
  type AuditBackpressureGuard,
  type AuthorizationEvaluatorPort,
  type Clock,
  type IdGenerator,
  type NoteRecord,
  type NoteRevisionRecord,
  type ProjectRecord,
  type RealtimeHub,
  type TransactionRepositories,
  type UnitOfWork,
} from "@prood/application";
import {
  CONTRACT_VERSION,
  type ApiErrorCode,
  type CreateNoteRequest,
  type DeleteNoteRequest,
  type DeleteNoteResponse,
  type ListNoteRevisionsResponse,
  type ListNotesResponse,
  type NoteDto,
  type NotePageSuggestionDto,
  type NotePageSuggestionsResponse,
  type NoteResolvedPageDto,
  type NoteResponse,
  type NoteRevisionDto,
  type NoteRevisionResponse,
  type NoteRevisionSummaryDto,
  type NoteSummaryDto,
  type RestoreNoteRevisionRequest,
  type SearchNotesResponse,
  type UpdateNoteRequest,
} from "@prood/contracts";
import {
  buildNoteSearchSnippet,
  canReadProject,
  canWriteProjectTasks,
  isValidEntityId,
  normalizeIdempotencyKey,
  normalizeNoteIcon,
  normalizeNoteTitle,
  normalizeSearchText,
  OUTBOX_SCHEMA_VERSION,
  type AuditActorContext,
  type EventOutcome,
  type NoteId,
  type NoteRevisionId,
  type ProjectId,
  type ProjectRole,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import {
  collectReferencedPageIds,
  computeNewMediaRefs,
  createEmptyNoteDocJson,
  extractPersistedMediaRefs,
  parseAndNormalizeNoteDoc,
  resolveNoteMaxBytes,
  sanitizeNoteDocJsonForViewer,
  type NoteMediaRefTuple,
} from "./doc-policy.js";

const OP_NOTE_CREATE = "note.create";
const OP_NOTE_UPDATE = "note.update";
const OP_NOTE_RESTORE = "note.restore";
const OP_NOTE_DELETE = "note.delete";

export type KnowledgeUseCaseResult<T> =
  | { ok: true; status: 200 | 201; data: T }
  | {
      ok: false;
      status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 503;
      code: ApiErrorCode;
      messageKey: string;
      currentVersion?: number;
      detail?: string;
      details?: Record<string, unknown>;
    };

export interface KnowledgeUseCasesDeps {
  uow: UnitOfWork;
  idGenerator: IdGenerator;
  clock: Clock;
  realtimeHub?: RealtimeHub;
  maxNoteBytes?: number;
  authzEvaluator?: AuthorizationEvaluatorPort;
  auditBackpressure?: AuditBackpressureGuard;
}

class ConcurrentNoteIdempotencyConflict extends Error {
  constructor() {
    super("Concurrent note idempotency race");
  }
}

function ok<T>(
  status: 200 | 201,
  data: T,
): Extract<KnowledgeUseCaseResult<T>, { ok: true }> {
  return { ok: true, status, data };
}

function fail<T>(
  status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 503,
  code: ApiErrorCode,
  messageKey: string,
  extra?: {
    currentVersion?: number;
    detail?: string;
    details?: Record<string, unknown>;
  },
): Extract<KnowledgeUseCaseResult<T>, { ok: false }> {
  return {
    ok: false,
    status,
    code,
    messageKey,
    ...(extra?.currentVersion !== undefined
      ? { currentVersion: extra.currentVersion }
      : {}),
    ...(extra?.detail !== undefined ? { detail: extra.detail } : {}),
    ...(extra?.details !== undefined ? { details: extra.details } : {}),
  };
}

async function sha256StringHex(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  const digest = await globalThis.crypto.subtle.digest("SHA-256", copy);
  const out = new Uint8Array(digest);
  let hex = "";
  for (let i = 0; i < out.length; i += 1) {
    hex += out[i]!.toString(16).padStart(2, "0");
  }
  return hex;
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
    targetType: "note",
    targetId: input.targetId,
    reasonCode: input.reasonCode ?? null,
    payload: {
      ...input.payload,
      ...(input.actor.userId ? { actorUserId: input.actor.userId } : {}),
    },
    occurredAt: input.occurredAt,
  });
}

function toNoteSummaryDto(record: NoteRecord): NoteSummaryDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    title: record.title,
    icon: record.icon,
    version: record.version,
    createdBy: record.createdBy,
    updatedBy: record.updatedBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  };
}

function toRevisionSummaryDto(record: NoteRevisionRecord): NoteRevisionSummaryDto {
  return {
    id: record.id,
    noteId: record.noteId,
    version: record.version,
    title: record.title,
    createdBy: record.createdBy,
    createdAt: record.createdAt,
  };
}

async function resolveScopeAccess(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  projectId: ProjectId | null,
  options?: {
    authzEvaluator?: AuthorizationEvaluatorPort;
    requireWrite?: boolean;
    requiredAction?: "write" | "delete";
    noteResource?: { id: string; version: number };
  },
): Promise<{
  canRead: boolean;
  canWrite: boolean;
  writeDualDeny?: boolean;
  writeReasonCode?: string | null;
  policyRevision?: number | null;
} | null> {
  if (!actor.userId) return null;
  if (projectId !== null) {
    const project = await repos.projects.findById(projectId);
    if (!project || project.workspaceId !== workspaceId) {
      return null;
    }
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const legacyRead = canReadProject(role);
    const legacyWrite = canWriteProjectTasks(role);
    if (!options?.authzEvaluator) {
      return {
        canRead: legacyRead,
        canWrite: legacyWrite,
      };
    }
    const readAuthz = await evaluateProjectAuthzInTx({
      evaluator: options.authzEvaluator,
      repos,
      actor,
      project,
      resourceType: options.noteResource ? "note" : "project",
      resourceId: options.noteResource?.id ?? project.id,
      resourceVersion: options.noteResource?.version ?? project.version,
      action: "read",
      legacyAllowed: legacyRead,
      entryPoint: "api",
    });
    if (!readAuthz.allowed) {
      return {
        canRead: false,
        canWrite: false,
      };
    }
    const mutationAction =
      options.requiredAction ?? (options.requireWrite ? "write" : null);
    if (!mutationAction) {
      return {
        canRead: true,
        canWrite: legacyWrite,
      };
    }
    const writeAuthz = await evaluateProjectAuthzInTx({
      evaluator: options.authzEvaluator,
      repos,
      actor,
      project,
      resourceType: "note",
      resourceId: options.noteResource?.id ?? project.id,
      resourceVersion: options.noteResource?.version ?? project.version,
      action: mutationAction,
      legacyAllowed: legacyWrite,
      entryPoint: "api",
    });
    return {
      canRead: true,
      canWrite: writeAuthz.allowed,
      writeDualDeny: writeAuthz.deniedByDualEnforcement,
      writeReasonCode: writeAuthz.reasonCode,
      policyRevision: writeAuthz.policyRevision,
    };
  }
  const membership = await repos.memberships.findByWorkspaceAndUser(
    workspaceId,
    actor.userId,
  );
  if (!membership) return null;
  return {
    canRead: true,
    canWrite: membership.role === "admin" || membership.role === "member",
  };
}

async function listSearchableProjectMap(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  authzEvaluator: AuthorizationEvaluatorPort | undefined,
): Promise<Map<ProjectId, { project: ProjectRecord; role: ProjectRole | null }> | null> {
  if (!actor.userId) return null;
  const membership = await repos.memberships.findByWorkspaceAndUser(
    workspaceId,
    actor.userId,
  );
  if (!membership) return null;
  const projects = await repos.projects.listByWorkspace(workspaceId);
  const allowed = new Map<ProjectId, { project: ProjectRecord; role: ProjectRole | null }>();
  for (const project of projects) {
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const authz = await evaluateProjectAuthzInTx({
      evaluator: authzEvaluator,
      repos,
      actor,
      project,
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "search",
      legacyAllowed: canReadProject(role),
      entryPoint: "search",
    });
    if (authz.allowed) {
      allowed.set(project.id, { project, role });
    }
  }
  return allowed;
}

function computeNoteTitleMatchRank(title: string, queryNorm: string): number {
  const titleNorm = normalizeSearchText(title);
  if (titleNorm === queryNorm) return 0;
  if (titleNorm.startsWith(queryNorm)) return 1;
  if (titleNorm.includes(queryNorm)) return 2;
  return 3;
}

async function listReadableProjectMap(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<Map<ProjectId, { project: ProjectRecord; role: ProjectRole | null }> | null> {
  if (!actor.userId) return null;
  const membership = await repos.memberships.findByWorkspaceAndUser(
    workspaceId,
    actor.userId,
  );
  if (!membership) return null;
  const projects = await repos.projects.listByWorkspace(workspaceId);
  const allowed = new Map<ProjectId, { project: ProjectRecord; role: ProjectRole | null }>();
  for (const project of projects) {
    const role = await resolveActorProjectRole(repos, actor.userId, project);
    const authz = await evaluateProjectAuthzInTx({
      evaluator: authzEvaluator,
      repos,
      actor,
      project,
      resourceType: "project",
      resourceId: project.id,
      resourceVersion: project.version,
      action: "read",
      legacyAllowed: canReadProject(role),
      entryPoint: "list",
    });
    if (authz.allowed) {
      allowed.set(project.id, { project, role });
    }
  }
  return allowed;
}

async function canActorReadAttachment(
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
      entryPoint: "api",
    });
    return taskReadAuthz.allowed;
  }
  if (ownerType === "note") {
    if (!isValidEntityId("not", ownerId)) return false;
    const note = await repos.notes.findById(ownerId as NoteId);
    if (!note || note.deletedAt !== null || note.workspaceId !== workspaceId) {
      return false;
    }
    const access = await resolveScopeAccess(repos, actor, note.workspaceId, note.projectId);
    if (!access?.canRead) return false;
    if (note.projectId !== null) {
      const project = await repos.projects.findById(note.projectId);
      if (!project) return false;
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
        entryPoint: "api",
      });
      return noteReadAuthz.allowed;
    }
    return true;
  }
  return false;
}

async function validateNewMediaRefs(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  newRefs: readonly NoteMediaRefTuple[],
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<string | null> {
  if (newRefs.length === 0) return null;
  const attachmentCache = new Map<string, Awaited<ReturnType<TransactionRepositories["attachments"]["findById"]>>>();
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
    if (
      (ref.usageKind === "image" || ref.usageKind === "avatar") &&
      !record.isInlineImage
    ) {
      return `Attachment ${ref.attachmentId} is not a verified inline image`;
    }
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
      return `Attachment ${ref.attachmentId} is not readable by actor`;
    }
  }
  return null;
}

async function resolveAuthorizedPagesForViewer(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  pageIds: readonly string[],
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<Map<string, NoteResolvedPageDto>> {
  const authorized = new Map<string, NoteResolvedPageDto>();
  if (!actor.userId || pageIds.length === 0) {
    return authorized;
  }

  const noteIds: NoteId[] = [];
  const taskIds: TaskPublicId[] = [];
  for (const rawId of pageIds) {
    if (isValidEntityId("not", rawId)) {
      noteIds.push(rawId as NoteId);
    } else if (isValidEntityId("tsk", rawId)) {
      taskIds.push(rawId as TaskPublicId);
    }
  }

  if (noteIds.length > 0) {
    const notes = await repos.notes.findByIds(noteIds);
    for (const note of notes) {
      if (note.deletedAt !== null || note.workspaceId !== workspaceId) {
        continue;
      }
      const access = await resolveScopeAccess(repos, actor, note.workspaceId, note.projectId);
      if (!access?.canRead) {
        continue;
      }
      if (note.projectId !== null) {
        const project = await repos.projects.findById(note.projectId);
        if (!project) {
          continue;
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
          entryPoint: "api",
        });
        if (!noteReadAuthz.allowed) {
          continue;
        }
      }
      authorized.set(note.id, {
        id: note.id,
        title: note.title,
        ...(note.icon ? { icon: note.icon } : {}),
        kind: "note",
      });
    }
  }

  for (const taskId of taskIds) {
    const task = await repos.tasks.findById(taskId);
    if (!task || task.deletedAt !== null || task.workspaceId !== workspaceId) {
      continue;
    }
    const resolved = await resolveTaskEffectiveProject(repos, task);
    if (!resolved || resolved.project.workspaceId !== workspaceId) {
      continue;
    }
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
      entryPoint: "api",
    });
    if (taskReadAuthz.allowed) {
      authorized.set(task.id, {
        id: task.id,
        title: task.title,
        kind: "task",
      });
    }
  }

  return authorized;
}

async function buildSanitizedNoteDto(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  record: NoteRecord,
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<NoteDto> {
  const doc = parseDoc(record.docJson);
  const pageIds = collectReferencedPageIds(doc);
  const authorizedMap = await resolveAuthorizedPagesForViewer(
    repos,
    actor,
    record.workspaceId,
    pageIds,
    authzEvaluator,
  );
  const sanitizedJson = sanitizeNoteDocJsonForViewer(record.docJson, authorizedMap);
  const resolvedPages: Record<string, NoteResolvedPageDto> = {};
  for (const [id, info] of authorizedMap.entries()) {
    resolvedPages[id] = info;
  }
  return {
    ...toNoteSummaryDto(record),
    docJson: sanitizedJson,
    resolvedPages,
  };
}

async function buildSanitizedRevisionDto(
  repos: TransactionRepositories,
  actor: AuditActorContext,
  record: NoteRevisionRecord,
  authzEvaluator?: AuthorizationEvaluatorPort,
): Promise<NoteRevisionDto> {
  const doc = parseDoc(record.docJson);
  const pageIds = collectReferencedPageIds(doc);
  const authorizedMap = await resolveAuthorizedPagesForViewer(
    repos,
    actor,
    record.workspaceId,
    pageIds,
    authzEvaluator,
  );
  const sanitizedJson = sanitizeNoteDocJsonForViewer(record.docJson, authorizedMap);
  const resolvedPages: Record<string, NoteResolvedPageDto> = {};
  for (const [id, info] of authorizedMap.entries()) {
    resolvedPages[id] = info;
  }
  return {
    ...toRevisionSummaryDto(record),
    docJson: sanitizedJson,
    resolvedPages,
  };
}

function parseOptionalIdempotencyKey(
  raw: string | null | undefined,
): { ok: true; key: string | null } | { ok: false } {
  if (raw === undefined || raw === null) return { ok: true, key: null };
  if (typeof raw !== "string") return { ok: false };
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, key: null };
  const normalized = normalizeIdempotencyKey(trimmed);
  if (!normalized) return { ok: false };
  return { ok: true, key: normalized };
}

export function createKnowledgeUseCases(deps: KnowledgeUseCasesDeps) {
  const maxNoteBytes = resolveNoteMaxBytes(deps.maxNoteBytes);

  function generateFileId(): string {
    return `f_${deps.idGenerator.next("att").slice(4)}`;
  }

  return {
    async createNote(
      actor: AuditActorContext,
      workspaceIdRaw: string,
      input: CreateNoteRequest,
      idempotencyKeyRaw?: string | null,
    ): Promise<KnowledgeUseCaseResult<NoteResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("wks", workspaceIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = workspaceIdRaw as WorkspaceId;

      let projectId: ProjectId | null = null;
      if (input.projectId !== undefined && input.projectId !== null) {
        if (typeof input.projectId !== "string" || !isValidEntityId("prj", input.projectId)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        projectId = input.projectId as ProjectId;
      }

      const keyParsed = parseOptionalIdempotencyKey(idempotencyKeyRaw);
      if (!keyParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const idempotencyKey = keyParsed.key;

      const title = normalizeNoteTitle(input.title, "Untitled");
      const icon = normalizeNoteIcon(input.icon);
      const rawDocJson =
        input.docJson !== undefined
          ? input.docJson
          : createEmptyNoteDocJson(title, icon);
      if (typeof rawDocJson !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const parsedDoc = parseAndNormalizeNoteDoc(rawDocJson, {
        maxBytes: maxNoteBytes,
        fallbackTitle: title,
        generateFileId,
      });
      if (!parsedDoc.ok) {
        return fail(parsedDoc.status, parsedDoc.code, parsedDoc.messageKey, {
          ...(parsedDoc.detail ? { detail: parsedDoc.detail } : {}),
        });
      }

      const effectiveTitle = normalizeNoteTitle(
        input.title !== undefined ? input.title : parsedDoc.doc.title,
        "Untitled",
      );
      const effectiveDocJson =
        parsedDoc.doc.title === effectiveTitle
          ? parsedDoc.canonicalJson
          : JSON.stringify({ ...parsedDoc.doc, title: effectiveTitle });

      const requestFingerprint = await sha256StringHex(
        JSON.stringify({
          workspaceId,
          projectId,
          title: effectiveTitle,
          icon,
          docJson: input.docJson ?? null,
        }),
      );

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          let notifyWorkspaceId: WorkspaceId | null = null;
          const result = await deps.uow.run(async (repos) => {
            const nowIso = deps.clock.now().toISOString();

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                OP_NOTE_CREATE,
                idempotencyKey,
              );
              if (existingKey) {
                if (existingKey.requestFingerprint !== requestFingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const existingNote = await repos.notes.findById(
                  existingKey.targetId as NoteId,
                );
                if (!existingNote || existingNote.deletedAt !== null) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const access = await resolveScopeAccess(
                  repos,
                  actor,
                  existingNote.workspaceId,
                  existingNote.projectId,
                  {
                    authzEvaluator: deps.authzEvaluator,
                    noteResource: { id: existingNote.id, version: existingNote.version },
                  },
                );
                if (!access || !access.canRead) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const dto = await buildSanitizedNoteDto(repos, actor, existingNote, deps.authzEvaluator);
                return ok(200, {
                  contractVersion: CONTRACT_VERSION,
                  note: dto,
                  idempotentReplay: true,
                });
              }
            }

            const access = await resolveScopeAccess(
              repos,
              actor,
              workspaceId,
              projectId,
              {
                authzEvaluator: deps.authzEvaluator,
                requireWrite: true,
              },
            );
            if (!access || !access.canRead) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (!access.canWrite) {
              const reasonCode = access.writeDualDeny ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN";
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId,
                projectId,
                eventType: "note.create.denied",
                action: "note.create",
                outcome: "denied",
                actor,
                targetId: null,
                reasonCode,
                payload: {
                  workspaceId,
                  ...(projectId ? { projectId } : {}),
                  reasonCode,
                  ...(access.writeDualDeny
                    ? {
                        accessKitReasonCode: access.writeReasonCode ?? undefined,
                        policyRevision: access.policyRevision ?? undefined,
                      }
                    : {}),
                },
                occurredAt: nowIso,
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            const mediaViolation = await validateNewMediaRefs(
              repos,
              actor,
              workspaceId,
              parsedDoc.mediaRefs,
              deps.authzEvaluator,
            );
            if (mediaViolation) {
              return fail(
                422,
                "INVALID_NOTE_MEDIA_REFERENCE",
                "error.invalidNoteMediaReference",
                { detail: mediaViolation },
              );
            }

            const noteId = deps.idGenerator.next("not");
            const created = await repos.notes.create({
              id: noteId,
              workspaceId,
              projectId,
              title: effectiveTitle,
              icon,
              docJson: effectiveDocJson,
              searchText: parsedDoc.searchText,
              createdBy: actor.userId,
              createdAt: nowIso,
            });
            await repos.notes.createRevision({
              id: deps.idGenerator.next("nrv"),
              noteId: created.id,
              workspaceId: created.workspaceId,
              version: created.version,
              title: created.title,
              docJson: created.docJson,
              createdBy: actor.userId,
              createdAt: nowIso,
            });

            if (idempotencyKey !== null && actor.userId !== null) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: OP_NOTE_CREATE,
                idempotencyKey,
                requestFingerprint,
                workspaceId: created.workspaceId,
                projectId: created.projectId,
                targetType: "note",
                targetId: created.id,
                responseJson: JSON.stringify({ noteId: created.id }),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new ConcurrentNoteIdempotencyConflict();
              }
            }

            await appendOutboxAudit(repos, deps.idGenerator, {
              workspaceId: created.workspaceId,
              projectId: created.projectId,
              eventType: "note.created",
              action: "note.create",
              outcome: "succeeded",
              actor,
              targetId: created.id,
              payload: {
                workspaceId: created.workspaceId,
                ...(created.projectId ? { projectId: created.projectId } : {}),
                noteId: created.id,
                version: created.version,
              },
              occurredAt: nowIso,
            });

            await repos.realtimeEvents.append({
              workspaceId: created.workspaceId,
              projectId: created.projectId,
              eventId: deps.idGenerator.next("evt"),
              eventType: "note.created",
              targetType: "note",
              targetId: created.id,
              payload: {
                noteId: created.id,
                projectId: created.projectId,
                title: created.title,
                icon: created.icon,
                version: created.version,
              },
              occurredAt: nowIso,
              createdAt: nowIso,
            });

            const dto = await buildSanitizedNoteDto(repos, actor, created, deps.authzEvaluator);
            notifyWorkspaceId = created.workspaceId;
            return ok(201, {
              contractVersion: CONTRACT_VERSION,
              note: dto,
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            });
          });
          if (notifyWorkspaceId) {
            deps.realtimeHub?.notify(notifyWorkspaceId);
          }
          return result;
        } catch (error) {
          if (error instanceof ConcurrentNoteIdempotencyConflict && attempt === 0) {
            continue;
          }
          if (error instanceof ConcurrentNoteIdempotencyConflict) {
            return fail(409, "CONFLICT", "error.idempotencyConflict");
          }
          throw error;
        }
      }
      return fail(409, "CONFLICT", "error.idempotencyConflict");
    },

    async listNotes(
      actor: AuditActorContext,
      workspaceIdRaw: string,
      options: { projectId?: string | null; limit?: number } = {},
    ): Promise<KnowledgeUseCaseResult<ListNotesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("wks", workspaceIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = workspaceIdRaw as WorkspaceId;

      let projectFilter: ProjectId | null | undefined;
      if (options.projectId === null) {
        projectFilter = null;
      } else if (options.projectId !== undefined) {
        if (!isValidEntityId("prj", options.projectId)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        projectFilter = options.projectId as ProjectId;
      }

      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);

      return runRead(async (repos) => {
        const allowedProjectMap = await listReadableProjectMap(
          repos,
          actor,
          workspaceId,
          deps.authzEvaluator,
        );
        if (allowedProjectMap === null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const allowedProjectIds = Array.from(allowedProjectMap.keys());
        if (
          projectFilter !== undefined &&
          projectFilter !== null &&
          !allowedProjectIds.includes(projectFilter)
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const requestedLimit = options.limit ?? 200;
        const accessKitActive = Boolean(
          deps.authzEvaluator && deps.authzEvaluator.getMode() !== "off",
        );
        const pageSize = Math.min(Math.max(requestedLimit, 50), 200);
        const visibleRows: NoteRecord[] = [];
        const seenNoteIds = new Set<NoteId>();
        let listCursor: { updatedAt: string; id: NoteId } | undefined;
        while (visibleRows.length < requestedLimit) {
          const rows = await repos.notes.listVisible({
            workspaceId,
            allowedProjectIds,
            ...(projectFilter !== undefined ? { projectId: projectFilter } : {}),
            limit: pageSize,
            ...(listCursor ? { before: listCursor } : {}),
          });
          if (rows.length === 0) break;
          for (const row of rows) {
            if (visibleRows.length >= requestedLimit) break;
            if (seenNoteIds.has(row.id)) continue;
            seenNoteIds.add(row.id);
            if (row.projectId !== null) {
              const entry = allowedProjectMap.get(row.projectId);
              if (!entry) continue;
              if (accessKitActive) {
                const noteReadAuthz = await evaluateProjectAuthzInTx({
                  evaluator: deps.authzEvaluator,
                  repos,
                  actor,
                  project: entry.project,
                  resourceType: "note",
                  resourceId: row.id,
                  resourceVersion: row.version,
                  action: "read",
                  legacyAllowed: canReadProject(entry.role),
                  entryPoint: "list",
                });
                if (!noteReadAuthz.allowed) continue;
              }
            }
            visibleRows.push(row);
          }
          if (rows.length < pageSize) break;
          const last = rows[rows.length - 1]!;
          listCursor = { updatedAt: last.updatedAt, id: last.id };
        }
        return ok(200, {
          contractVersion: CONTRACT_VERSION,
          notes: visibleRows.map(toNoteSummaryDto),
        });
      });
    },

    async searchNotes(
      actor: AuditActorContext,
      workspaceIdRaw: string,
      input: { query: string; projectId?: string | null; limit?: number },
    ): Promise<KnowledgeUseCaseResult<SearchNotesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("wks", workspaceIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = workspaceIdRaw as WorkspaceId;

      let projectFilter: ProjectId | null | undefined;
      if (input.projectId === null) {
        projectFilter = null;
      } else if (input.projectId !== undefined) {
        if (!isValidEntityId("prj", input.projectId)) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        projectFilter = input.projectId as ProjectId;
      }

      const query = typeof input.query === "string" ? input.query.trim() : "";
      const rawLimit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.trunc(input.limit)
          : 50;
      const limit = Math.min(Math.max(rawLimit, 1), 100);

      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);

      return runRead(async (repos) => {
        const allowedProjectMap = await listSearchableProjectMap(
          repos,
          actor,
          workspaceId,
          deps.authzEvaluator,
        );
        if (allowedProjectMap === null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const allowedProjectIds = Array.from(allowedProjectMap.keys());
        if (
          projectFilter !== undefined &&
          projectFilter !== null &&
          !allowedProjectMap.has(projectFilter)
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!query) {
          return ok(200, {
            contractVersion: CONTRACT_VERSION,
            notes: [],
            total: 0,
          });
        }
        const queryNorm = normalizeSearchText(query);
        const pageSize = Math.min(Math.max(limit * 4, 50), 200);
        const accessKitActive = Boolean(
          deps.authzEvaluator && deps.authzEvaluator.getMode() !== "off",
        );
        let noteCursor:
          | { updatedAt: string; id: NoteId; matchRank: number }
          | undefined;
        const visibleRows: NoteRecord[] = [];
        const seenIds = new Set<NoteId>();
        while (visibleRows.length < limit) {
          const rows = await repos.notes.searchVisible({
            workspaceId,
            allowedProjectIds,
            ...(projectFilter !== undefined ? { projectId: projectFilter } : {}),
            query,
            limit: pageSize,
            orderByMatchRank: true,
            ...(noteCursor ? { before: noteCursor } : {}),
          });
          if (rows.length === 0) break;
          for (const row of rows) {
            if (visibleRows.length >= limit) break;
            if (seenIds.has(row.id) || row.deletedAt !== null) continue;
            if (row.projectId !== null) {
              const entry = allowedProjectMap.get(row.projectId);
              if (!entry) continue;
              if (accessKitActive) {
                const noteSearchAuthz = await evaluateProjectAuthzInTx({
                  evaluator: deps.authzEvaluator,
                  repos,
                  actor,
                  project: entry.project,
                  resourceType: "note",
                  resourceId: row.id,
                  resourceVersion: row.version,
                  action: "search",
                  legacyAllowed: canReadProject(entry.role),
                  entryPoint: "search",
                });
                if (!noteSearchAuthz.allowed) continue;
              }
            }
            seenIds.add(row.id);
            visibleRows.push(row);
          }
          if (rows.length < pageSize) break;
          const last = rows[rows.length - 1]!;
          noteCursor = {
            updatedAt: last.updatedAt,
            id: last.id,
            matchRank: computeNoteTitleMatchRank(last.title, queryNorm),
          };
        }
        const hits = visibleRows.map((row) => ({
          ...toNoteSummaryDto(row),
          snippet: buildNoteSearchSnippet(row.searchText || row.title, query),
        }));
        return ok(200, {
          contractVersion: CONTRACT_VERSION,
          notes: hits,
          total: hits.length,
        });
      });
    },

    async getNote(
      actor: AuditActorContext,
      noteIdRaw: string,
    ): Promise<KnowledgeUseCaseResult<NoteResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("not", noteIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const noteId = noteIdRaw as NoteId;

      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);

      return runRead(async (repos) => {
        const record = await repos.notes.findById(noteId);
        if (!record || record.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const access = await resolveScopeAccess(
          repos,
          actor,
          record.workspaceId,
          record.projectId,
          {
            authzEvaluator: deps.authzEvaluator,
            noteResource: { id: record.id, version: record.version },
          },
        );
        if (!access || !access.canRead) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const dto = await buildSanitizedNoteDto(repos, actor, record, deps.authzEvaluator);
        return ok(200, {
          contractVersion: CONTRACT_VERSION,
          note: dto,
        });
      });
    },

    async updateNote(
      actor: AuditActorContext,
      noteIdRaw: string,
      input: UpdateNoteRequest,
      idempotencyKeyRaw?: string | null,
    ): Promise<KnowledgeUseCaseResult<NoteResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("not", noteIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const noteId = noteIdRaw as NoteId;

      if (
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const keyParsed = parseOptionalIdempotencyKey(idempotencyKeyRaw);
      if (!keyParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const idempotencyKey = keyParsed.key;

      if (input.docJson !== undefined && typeof input.docJson !== "string") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const requestFingerprint = await sha256StringHex(
        JSON.stringify({
          noteId,
          expectedVersion: input.expectedVersion,
          title: input.title ?? null,
          icon: input.icon ?? null,
          docJson: input.docJson ?? null,
        }),
      );

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          let notifyWorkspaceId: WorkspaceId | null = null;
          const result = await deps.uow.run(async (repos) => {
            const nowIso = deps.clock.now().toISOString();

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                OP_NOTE_UPDATE,
                idempotencyKey,
              );
              if (existingKey) {
                if (existingKey.requestFingerprint !== requestFingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const currentNote = await repos.notes.findById(noteId);
                if (!currentNote || currentNote.deletedAt !== null) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const access = await resolveScopeAccess(
                  repos,
                  actor,
                  currentNote.workspaceId,
                  currentNote.projectId,
                  {
                    authzEvaluator: deps.authzEvaluator,
                    noteResource: { id: currentNote.id, version: currentNote.version },
                  },
                );
                if (!access || !access.canRead) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const dto = await buildSanitizedNoteDto(repos, actor, currentNote, deps.authzEvaluator);
                return ok(200, {
                  contractVersion: CONTRACT_VERSION,
                  note: dto,
                  idempotentReplay: true,
                });
              }
            }

            const existing = await repos.notes.findById(noteId);
            if (!existing || existing.deletedAt !== null) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const access = await resolveScopeAccess(
              repos,
              actor,
              existing.workspaceId,
              existing.projectId,
              {
                authzEvaluator: deps.authzEvaluator,
                requireWrite: true,
                noteResource: { id: existing.id, version: existing.version },
              },
            );
            if (!access || !access.canRead) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (!access.canWrite) {
              const reasonCode = access.writeDualDeny ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN";
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId: existing.workspaceId,
                projectId: existing.projectId,
                eventType: "note.update.denied",
                action: "note.update",
                outcome: "denied",
                actor,
                targetId: existing.id,
                reasonCode,
                payload: {
                  workspaceId: existing.workspaceId,
                  ...(existing.projectId ? { projectId: existing.projectId } : {}),
                  noteId: existing.id,
                  reasonCode,
                  ...(access.writeDualDeny
                    ? {
                        accessKitReasonCode: access.writeReasonCode ?? undefined,
                        policyRevision: access.policyRevision ?? undefined,
                      }
                    : {}),
                },
                occurredAt: nowIso,
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            if (existing.version !== input.expectedVersion) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: existing.version,
              });
            }

            const rawNextDocJson = input.docJson ?? existing.docJson;
            const parsedNext = parseAndNormalizeNoteDoc(rawNextDocJson, {
              maxBytes: maxNoteBytes,
              fallbackTitle: existing.title,
              generateFileId,
            });
            if (!parsedNext.ok) {
              return fail(
                parsedNext.status,
                parsedNext.code,
                parsedNext.messageKey,
                { ...(parsedNext.detail ? { detail: parsedNext.detail } : {}) },
              );
            }

            // ADR-0004 §3.1: Differential validation of (slotKey, usageKind, attachmentId)
            const prevRefs = extractPersistedMediaRefs(existing.docJson);
            const newRefs = computeNewMediaRefs(parsedNext.mediaRefs, prevRefs);
            const mediaViolation = await validateNewMediaRefs(
              repos,
              actor,
              existing.workspaceId,
              newRefs,
              deps.authzEvaluator,
            );
            if (mediaViolation) {
              return fail(
                422,
                "INVALID_NOTE_MEDIA_REFERENCE",
                "error.invalidNoteMediaReference",
                { detail: mediaViolation },
              );
            }

            const nextTitle = normalizeNoteTitle(
              input.title !== undefined
                ? input.title
                : input.docJson !== undefined
                  ? parsedNext.doc.title
                  : existing.title,
              existing.title,
            );
            const nextIcon =
              input.icon !== undefined ? normalizeNoteIcon(input.icon) : existing.icon;
            const canonicalDocJson =
              parsedNext.doc.title === nextTitle
                ? parsedNext.canonicalJson
                : JSON.stringify({ ...parsedNext.doc, title: nextTitle });

            const updated = await repos.notes.updateWithVersion({
              id: existing.id,
              expectedVersion: input.expectedVersion,
              title: nextTitle,
              icon: nextIcon,
              docJson: canonicalDocJson,
              searchText: parsedNext.searchText,
              updatedBy: actor.userId,
              updatedAt: nowIso,
            });
            if (!updated.ok) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const winnerKey = await repos.idempotency.findByKey(
                  actor.userId,
                  OP_NOTE_UPDATE,
                  idempotencyKey,
                );
                if (winnerKey) {
                  throw new ConcurrentNoteIdempotencyConflict();
                }
              }
              if (updated.reason === "VERSION_CONFLICT") {
                return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                  currentVersion: updated.currentVersion,
                });
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            await repos.notes.createRevision({
              id: deps.idGenerator.next("nrv"),
              noteId: updated.record.id,
              workspaceId: updated.record.workspaceId,
              version: updated.record.version,
              title: updated.record.title,
              docJson: updated.record.docJson,
              createdBy: actor.userId,
              createdAt: nowIso,
            });

            if (idempotencyKey !== null && actor.userId !== null) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: OP_NOTE_UPDATE,
                idempotencyKey,
                requestFingerprint,
                workspaceId: updated.record.workspaceId,
                projectId: updated.record.projectId,
                targetType: "note",
                targetId: updated.record.id,
                responseJson: JSON.stringify({
                  noteId: updated.record.id,
                  version: updated.record.version,
                }),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new ConcurrentNoteIdempotencyConflict();
              }
            }

            await appendOutboxAudit(repos, deps.idGenerator, {
              workspaceId: updated.record.workspaceId,
              projectId: updated.record.projectId,
              eventType: "note.updated",
              action: "note.update",
              outcome: "succeeded",
              actor,
              targetId: updated.record.id,
              payload: {
                workspaceId: updated.record.workspaceId,
                ...(updated.record.projectId
                  ? { projectId: updated.record.projectId }
                  : {}),
                noteId: updated.record.id,
                version: updated.record.version,
              },
              occurredAt: nowIso,
            });

            await repos.realtimeEvents.append({
              workspaceId: updated.record.workspaceId,
              projectId: updated.record.projectId,
              eventId: deps.idGenerator.next("evt"),
              eventType: "note.updated",
              targetType: "note",
              targetId: updated.record.id,
              payload: {
                noteId: updated.record.id,
                projectId: updated.record.projectId,
                title: updated.record.title,
                icon: updated.record.icon,
                version: updated.record.version,
              },
              occurredAt: nowIso,
              createdAt: nowIso,
            });

            const dto = await buildSanitizedNoteDto(repos, actor, updated.record, deps.authzEvaluator);
            notifyWorkspaceId = updated.record.workspaceId;
            return ok(200, {
              contractVersion: CONTRACT_VERSION,
              note: dto,
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            });
          });
          if (notifyWorkspaceId) {
            deps.realtimeHub?.notify(notifyWorkspaceId);
          }
          return result;
        } catch (error) {
          if (error instanceof ConcurrentNoteIdempotencyConflict && attempt === 0) {
            continue;
          }
          if (error instanceof ConcurrentNoteIdempotencyConflict) {
            return fail(409, "CONFLICT", "error.idempotencyConflict");
          }
          throw error;
        }
      }
      return fail(409, "CONFLICT", "error.idempotencyConflict");
    },

    async listRevisions(
      actor: AuditActorContext,
      noteIdRaw: string,
      limit = 50,
    ): Promise<KnowledgeUseCaseResult<ListNoteRevisionsResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("not", noteIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const noteId = noteIdRaw as NoteId;

      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);

      return runRead(async (repos) => {
        const note = await repos.notes.findById(noteId);
        if (!note || note.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const access = await resolveScopeAccess(
          repos,
          actor,
          note.workspaceId,
          note.projectId,
          {
            authzEvaluator: deps.authzEvaluator,
            noteResource: { id: note.id, version: note.version },
          },
        );
        if (!access || !access.canRead) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const revisions = await repos.notes.listRevisions(note.id, limit);
        return ok(200, {
          contractVersion: CONTRACT_VERSION,
          revisions: revisions.map(toRevisionSummaryDto),
        });
      });
    },

    async getRevision(
      actor: AuditActorContext,
      noteIdRaw: string,
      revisionIdRaw: string,
    ): Promise<KnowledgeUseCaseResult<NoteRevisionResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("not", noteIdRaw) || !isValidEntityId("nrv", revisionIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const noteId = noteIdRaw as NoteId;
      const revisionId = revisionIdRaw as NoteRevisionId;

      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);

      return runRead(async (repos) => {
        const note = await repos.notes.findById(noteId);
        if (!note || note.deletedAt !== null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const access = await resolveScopeAccess(
          repos,
          actor,
          note.workspaceId,
          note.projectId,
          {
            authzEvaluator: deps.authzEvaluator,
            noteResource: { id: note.id, version: note.version },
          },
        );
        if (!access || !access.canRead) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const revision = await repos.notes.findRevisionById(note.id, revisionId);
        if (!revision) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const dto = await buildSanitizedRevisionDto(repos, actor, revision, deps.authzEvaluator);
        return ok(200, {
          contractVersion: CONTRACT_VERSION,
          revision: dto,
        });
      });
    },

    async restoreRevision(
      actor: AuditActorContext,
      noteIdRaw: string,
      input: RestoreNoteRevisionRequest,
      idempotencyKeyRaw?: string | null,
    ): Promise<KnowledgeUseCaseResult<NoteResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (
        !isValidEntityId("not", noteIdRaw) ||
        !isValidEntityId("nrv", input.revisionId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !Number.isSafeInteger(input.expectedVersion) ||
        input.expectedVersion < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const keyParsed = parseOptionalIdempotencyKey(idempotencyKeyRaw);
      if (!keyParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const idempotencyKey = keyParsed.key;
      const noteId = noteIdRaw as NoteId;
      const revisionId = input.revisionId;

      const requestFingerprint = await sha256StringHex(
        JSON.stringify({
          noteId,
          revisionId,
          expectedVersion: input.expectedVersion,
        }),
      );

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          let notifyWorkspaceId: WorkspaceId | null = null;
          const result = await deps.uow.run(async (repos) => {
            const nowIso = deps.clock.now().toISOString();

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                OP_NOTE_RESTORE,
                idempotencyKey,
              );
              if (existingKey) {
                if (existingKey.requestFingerprint !== requestFingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const currentNote = await repos.notes.findById(noteId);
                if (!currentNote || currentNote.deletedAt !== null) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const access = await resolveScopeAccess(
                  repos,
                  actor,
                  currentNote.workspaceId,
                  currentNote.projectId,
                  {
                    authzEvaluator: deps.authzEvaluator,
                    noteResource: { id: currentNote.id, version: currentNote.version },
                  },
                );
                if (!access || !access.canRead) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const dto = await buildSanitizedNoteDto(repos, actor, currentNote, deps.authzEvaluator);
                return ok(200, {
                  contractVersion: CONTRACT_VERSION,
                  note: dto,
                  idempotentReplay: true,
                });
              }
            }

            const existing = await repos.notes.findById(noteId);
            if (!existing || existing.deletedAt !== null) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const access = await resolveScopeAccess(
              repos,
              actor,
              existing.workspaceId,
              existing.projectId,
              {
                authzEvaluator: deps.authzEvaluator,
                requireWrite: true,
                noteResource: { id: existing.id, version: existing.version },
              },
            );
            if (!access || !access.canRead) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (!access.canWrite) {
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (existing.version !== input.expectedVersion) {
              return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                currentVersion: existing.version,
              });
            }

            const revision = await repos.notes.findRevisionById(noteId, revisionId);
            if (!revision) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            // ADR-0004 §3.1: Format validation is ALWAYS enforced, while R_rev
            // is treated as the baseline so revoked/deleted historical attachments
            // never block restoring a note's own prior revision.
            const parsedRev = parseAndNormalizeNoteDoc(revision.docJson, {
              maxBytes: maxNoteBytes,
              fallbackTitle: revision.title,
              generateFileId,
            });
            if (!parsedRev.ok) {
              return fail(parsedRev.status, parsedRev.code, parsedRev.messageKey, {
                ...(parsedRev.detail ? { detail: parsedRev.detail } : {}),
              });
            }
            const revBaseline = extractPersistedMediaRefs(revision.docJson);
            const newRefs = computeNewMediaRefs(parsedRev.mediaRefs, revBaseline);
            const mediaViolation = await validateNewMediaRefs(
              repos,
              actor,
              existing.workspaceId,
              newRefs,
              deps.authzEvaluator,
            );
            if (mediaViolation) {
              return fail(
                422,
                "INVALID_NOTE_MEDIA_REFERENCE",
                "error.invalidNoteMediaReference",
                { detail: mediaViolation },
              );
            }

            const updated = await repos.notes.updateWithVersion({
              id: existing.id,
              expectedVersion: input.expectedVersion,
              title: revision.title,
              icon: existing.icon,
              docJson: parsedRev.canonicalJson,
              searchText: parsedRev.searchText,
              updatedBy: actor.userId,
              updatedAt: nowIso,
            });
            if (!updated.ok) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const winnerKey = await repos.idempotency.findByKey(
                  actor.userId,
                  OP_NOTE_RESTORE,
                  idempotencyKey,
                );
                if (winnerKey) {
                  throw new ConcurrentNoteIdempotencyConflict();
                }
              }
              if (updated.reason === "VERSION_CONFLICT") {
                return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                  currentVersion: updated.currentVersion,
                });
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            await repos.notes.createRevision({
              id: deps.idGenerator.next("nrv"),
              noteId: updated.record.id,
              workspaceId: updated.record.workspaceId,
              version: updated.record.version,
              title: updated.record.title,
              docJson: updated.record.docJson,
              createdBy: actor.userId,
              createdAt: nowIso,
            });

            if (idempotencyKey !== null && actor.userId !== null) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: OP_NOTE_RESTORE,
                idempotencyKey,
                requestFingerprint,
                workspaceId: updated.record.workspaceId,
                projectId: updated.record.projectId,
                targetType: "note",
                targetId: updated.record.id,
                responseJson: JSON.stringify({
                  noteId: updated.record.id,
                  version: updated.record.version,
                }),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new ConcurrentNoteIdempotencyConflict();
              }
            }

            await appendOutboxAudit(repos, deps.idGenerator, {
              workspaceId: updated.record.workspaceId,
              projectId: updated.record.projectId,
              eventType: "note.restored",
              action: "note.restore",
              outcome: "succeeded",
              actor,
              targetId: updated.record.id,
              payload: {
                workspaceId: updated.record.workspaceId,
                ...(updated.record.projectId
                  ? { projectId: updated.record.projectId }
                  : {}),
                noteId: updated.record.id,
                restoredFromRevisionId: revision.id,
                restoredFromVersion: revision.version,
                version: updated.record.version,
              },
              occurredAt: nowIso,
            });

            await repos.realtimeEvents.append({
              workspaceId: updated.record.workspaceId,
              projectId: updated.record.projectId,
              eventId: deps.idGenerator.next("evt"),
              eventType: "note.updated",
              targetType: "note",
              targetId: updated.record.id,
              payload: {
                noteId: updated.record.id,
                projectId: updated.record.projectId,
                title: updated.record.title,
                icon: updated.record.icon,
                version: updated.record.version,
              },
              occurredAt: nowIso,
              createdAt: nowIso,
            });

            const dto = await buildSanitizedNoteDto(repos, actor, updated.record, deps.authzEvaluator);
            notifyWorkspaceId = updated.record.workspaceId;
            return ok(200, {
              contractVersion: CONTRACT_VERSION,
              note: dto,
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            });
          });
          if (notifyWorkspaceId) {
            deps.realtimeHub?.notify(notifyWorkspaceId);
          }
          return result;
        } catch (error) {
          if (error instanceof ConcurrentNoteIdempotencyConflict && attempt === 0) {
            continue;
          }
          if (error instanceof ConcurrentNoteIdempotencyConflict) {
            return fail(409, "CONFLICT", "error.idempotencyConflict");
          }
          throw error;
        }
      }
      return fail(409, "CONFLICT", "error.idempotencyConflict");
    },

    async deleteNote(
      actor: AuditActorContext,
      noteIdRaw: string,
      input: DeleteNoteRequest = {},
      idempotencyKeyRaw?: string | null,
    ): Promise<KnowledgeUseCaseResult<DeleteNoteResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("not", noteIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        input.expectedVersion !== undefined &&
        (!Number.isSafeInteger(input.expectedVersion) || input.expectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const keyParsed = parseOptionalIdempotencyKey(idempotencyKeyRaw);
      if (!keyParsed.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const idempotencyKey = keyParsed.key;
      const noteId = noteIdRaw as NoteId;
      if (deps.auditBackpressure) {
        const blocked =
          await deps.auditBackpressure.assertAllowed<DeleteNoteResponse>(
            "note.delete",
          );
        if (blocked) {
          return fail(503, blocked.code, blocked.messageKey, {
            details: blocked.details,
          });
        }
      }
      const requestFingerprint = await sha256StringHex(JSON.stringify({ noteId }));

      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          let notifyWorkspaceId: WorkspaceId | null = null;
          const result = await deps.uow.run(async (repos) => {
            const nowIso = deps.clock.now().toISOString();

            if (idempotencyKey !== null && actor.userId !== null) {
              const existingKey = await repos.idempotency.findByKey(
                actor.userId,
                OP_NOTE_DELETE,
                idempotencyKey,
              );
              if (existingKey) {
                if (existingKey.requestFingerprint !== requestFingerprint) {
                  return fail(409, "CONFLICT", "error.idempotencyConflict");
                }
                const existing = await repos.notes.findById(noteId);
                if (!existing) {
                  return fail(404, "NOT_FOUND", "error.notFound");
                }
                const access = await resolveScopeAccess(
                  repos,
                  actor,
                  existing.workspaceId,
                  existing.projectId,
                  {
                    authzEvaluator: deps.authzEvaluator,
                    requiredAction: "delete",
                    noteResource: { id: existing.id, version: existing.version },
                  },
                );
                if (!access || !access.canRead) {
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
                  noteId: existing.id,
                  version: existing.version,
                  deletedAt: existing.deletedAt,
                  idempotentReplay: true,
                });
              }
            }

            const current = await repos.notes.findById(noteId);
            if (!current) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            const access = await resolveScopeAccess(
              repos,
              actor,
              current.workspaceId,
              current.projectId,
              {
                authzEvaluator: deps.authzEvaluator,
                requiredAction: "delete",
                noteResource: { id: current.id, version: current.version },
              },
            );
            if (!access || !access.canRead) {
              return fail(404, "NOT_FOUND", "error.notFound");
            }
            if (!access.canWrite) {
              const reasonCode = access.writeDualDeny ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN";
              await appendOutboxAudit(repos, deps.idGenerator, {
                workspaceId: current.workspaceId,
                projectId: current.projectId,
                eventType: "note.delete.denied",
                action: "note.delete",
                outcome: "denied",
                actor,
                targetId: current.id,
                reasonCode,
                payload: {
                  workspaceId: current.workspaceId,
                  ...(current.projectId ? { projectId: current.projectId } : {}),
                  noteId: current.id,
                  reasonCode,
                  ...(access.writeDualDeny
                    ? {
                        accessKitReasonCode: access.writeReasonCode ?? undefined,
                        policyRevision: access.policyRevision ?? undefined,
                      }
                    : {}),
                },
                occurredAt: nowIso,
              });
              return fail(403, "FORBIDDEN", "error.forbidden");
            }

            if (current.deletedAt !== null) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const winnerKey = await repos.idempotency.findByKey(
                  actor.userId,
                  OP_NOTE_DELETE,
                  idempotencyKey,
                );
                if (winnerKey) {
                  throw new ConcurrentNoteIdempotencyConflict();
                }
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const deleted = await repos.notes.softDelete({
              id: current.id,
              ...(input.expectedVersion !== undefined
                ? { expectedVersion: input.expectedVersion }
                : {}),
              updatedBy: actor.userId,
              deletedAt: nowIso,
            });
            if (!deleted.ok) {
              if (idempotencyKey !== null && actor.userId !== null) {
                const winnerKey = await repos.idempotency.findByKey(
                  actor.userId,
                  OP_NOTE_DELETE,
                  idempotencyKey,
                );
                if (winnerKey) {
                  throw new ConcurrentNoteIdempotencyConflict();
                }
              }
              if (deleted.reason === "VERSION_CONFLICT") {
                return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
                  currentVersion: deleted.currentVersion,
                });
              }
              return fail(404, "NOT_FOUND", "error.notFound");
            }

            const response: DeleteNoteResponse = {
              contractVersion: CONTRACT_VERSION,
              noteId: deleted.record.id,
              version: deleted.record.version,
              deletedAt: deleted.record.deletedAt!,
              ...(idempotencyKey !== null ? { idempotentReplay: false } : {}),
            };

            if (idempotencyKey !== null && actor.userId !== null) {
              const inserted = await repos.idempotency.createIfAbsent({
                actorUserId: actor.userId,
                operation: OP_NOTE_DELETE,
                idempotencyKey,
                requestFingerprint,
                workspaceId: current.workspaceId,
                projectId: current.projectId,
                targetType: "note",
                targetId: current.id,
                responseJson: JSON.stringify(response),
                createdAt: nowIso,
              });
              if (!inserted) {
                throw new ConcurrentNoteIdempotencyConflict();
              }
            }

            await appendOutboxAudit(repos, deps.idGenerator, {
              workspaceId: current.workspaceId,
              projectId: current.projectId,
              eventType: "note.deleted",
              action: "note.delete",
              outcome: "succeeded",
              actor,
              targetId: current.id,
              payload: {
                workspaceId: current.workspaceId,
                ...(current.projectId ? { projectId: current.projectId } : {}),
                noteId: current.id,
                version: deleted.record.version,
              },
              occurredAt: nowIso,
            });

            await repos.realtimeEvents.append({
              workspaceId: current.workspaceId,
              projectId: current.projectId,
              eventId: deps.idGenerator.next("evt"),
              eventType: "note.deleted",
              targetType: "note",
              targetId: current.id,
              payload: {
                noteId: current.id,
                projectId: current.projectId,
                version: deleted.record.version,
              },
              occurredAt: nowIso,
              createdAt: nowIso,
            });

            notifyWorkspaceId = current.workspaceId;
            return ok(200, response);
          });
          if (notifyWorkspaceId) {
            deps.realtimeHub?.notify(notifyWorkspaceId);
          }
          return result;
        } catch (error) {
          if (error instanceof ConcurrentNoteIdempotencyConflict && attempt === 0) {
            continue;
          }
          if (error instanceof ConcurrentNoteIdempotencyConflict) {
            return fail(409, "CONFLICT", "error.idempotencyConflict");
          }
          throw error;
        }
      }
      return fail(409, "CONFLICT", "error.idempotencyConflict");
    },

    /**
     * Returns ONLY viewer-authorized notes & tasks in `workspaceId` matching
     * `query` for `<nobita-editor>`'s `pageProvider` (`[[` / `/page`).
     */
    async suggestPages(
      actor: AuditActorContext,
      workspaceIdRaw: string,
      queryRaw: string,
      limit = 20,
    ): Promise<KnowledgeUseCaseResult<NotePageSuggestionsResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("wks", workspaceIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = workspaceIdRaw as WorkspaceId;
      const query = queryRaw.trim();
      const needle = query.normalize("NFC").toLowerCase();

      const runRead = deps.uow.runReadOnly
        ? deps.uow.runReadOnly.bind(deps.uow)
        : deps.uow.run.bind(deps.uow);

      return runRead(async (repos) => {
        const allowedProjectMap = await listSearchableProjectMap(
          repos,
          actor,
          workspaceId,
          deps.authzEvaluator,
        );
        if (allowedProjectMap === null) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const allowedProjectIds = Array.from(allowedProjectMap.keys());

        const accessKitActive = Boolean(
          deps.authzEvaluator && deps.authzEvaluator.getMode() !== "off",
        );
        const pages: NotePageSuggestionDto[] = [];
        if (query) {
          const noteRows = await repos.notes.searchVisible({
            workspaceId,
            allowedProjectIds,
            query,
            limit: Math.min(Math.max(limit * 4, 50), 200),
          });
          for (const n of noteRows) {
            if (pages.length >= limit) break;
            if (n.projectId !== null) {
              const entry = allowedProjectMap.get(n.projectId);
              if (!entry) continue;
              if (accessKitActive) {
                const noteSearchAuthz = await evaluateProjectAuthzInTx({
                  evaluator: deps.authzEvaluator,
                  repos,
                  actor,
                  project: entry.project,
                  resourceType: "note",
                  resourceId: n.id,
                  resourceVersion: n.version,
                  action: "search",
                  legacyAllowed: canReadProject(entry.role),
                  entryPoint: "search",
                });
                if (!noteSearchAuthz.allowed) continue;
              }
            }
            pages.push({
              id: n.id,
              title: n.title,
              ...(n.icon ? { icon: n.icon } : {}),
              kind: "note",
              projectId: n.projectId,
            });
          }
        } else {
          const notePageSize = Math.min(Math.max(limit * 2, 50), 200);
          const seenNoteIds = new Set<NoteId>();
          let noteCursor: { updatedAt: string; id: NoteId } | undefined;
          while (pages.length < limit) {
            const noteRows = await repos.notes.listVisible({
              workspaceId,
              allowedProjectIds,
              limit: notePageSize,
              ...(noteCursor ? { before: noteCursor } : {}),
            });
            if (noteRows.length === 0) break;
            for (const n of noteRows) {
              if (pages.length >= limit) break;
              if (seenNoteIds.has(n.id)) continue;
              seenNoteIds.add(n.id);
              if (n.projectId !== null) {
                const entry = allowedProjectMap.get(n.projectId);
                if (!entry) continue;
                if (accessKitActive) {
                  const noteSearchAuthz = await evaluateProjectAuthzInTx({
                    evaluator: deps.authzEvaluator,
                    repos,
                    actor,
                    project: entry.project,
                    resourceType: "note",
                    resourceId: n.id,
                    resourceVersion: n.version,
                    action: "search",
                    legacyAllowed: canReadProject(entry.role),
                    entryPoint: "search",
                  });
                  if (!noteSearchAuthz.allowed) continue;
                }
              }
              pages.push({
                id: n.id,
                title: n.title,
                ...(n.icon ? { icon: n.icon } : {}),
                kind: "note",
                projectId: n.projectId,
              });
            }
            if (noteRows.length < notePageSize) break;
            const lastNote = noteRows[noteRows.length - 1]!;
            noteCursor = { updatedAt: lastNote.updatedAt, id: lastNote.id };
          }
        }

        if (allowedProjectIds.length > 0 && pages.length < limit) {
          const seenTasks = new Set<string>();
          if (query) {
            const pageSize = Math.min(Math.max((limit - pages.length) * 2, 20), 100);
            let before: { updatedAt: string; id: TaskPublicId } | undefined;
            while (pages.length < limit) {
              const tasks = await repos.tasks.searchInWorkspace({
                workspaceId,
                allowedProjectIds,
                query,
                titleOnly: true,
                limit: pageSize,
                ...(before ? { before } : {}),
              });
              if (tasks.length === 0) break;
              for (const t of tasks) {
                if (pages.length >= limit) break;
                if (t.deletedAt !== null || seenTasks.has(t.id)) continue;
                if (!t.title.normalize("NFC").toLowerCase().includes(needle)) continue;
                const resolved = await resolveTaskEffectiveProject(repos, t);
                if (!resolved) continue;
                const entry = allowedProjectMap.get(resolved.project.id);
                if (!entry) continue;
                if (accessKitActive) {
                  const taskSearchAuthz = await evaluateProjectAuthzInTx({
                    evaluator: deps.authzEvaluator,
                    repos,
                    actor,
                    project: entry.project,
                    resourceType: "task",
                    resourceId: t.id,
                    resourceVersion: t.version,
                    action: "search",
                    legacyAllowed: canReadProject(entry.role),
                    entryPoint: "search",
                  });
                  if (!taskSearchAuthz.allowed) continue;
                }
                seenTasks.add(t.id);
                pages.push({
                  id: t.id,
                  title: t.title,
                  kind: "task",
                  projectId: entry.project.id,
                });
              }
              if (tasks.length < pageSize) break;
              const last = tasks[tasks.length - 1]!;
              before = { updatedAt: last.updatedAt, id: last.id };
            }
          } else {
            const tasks = (
              await Promise.all(
                allowedProjectIds
                  .slice(0, 10)
                  .map((pid) => repos.tasks.listByProject(pid)),
              )
            ).flat();
            for (const t of tasks) {
              if (pages.length >= limit) break;
              if (t.deletedAt !== null || seenTasks.has(t.id)) continue;
              const resolved = await resolveTaskEffectiveProject(repos, t);
              if (!resolved) continue;
              const entry = allowedProjectMap.get(resolved.project.id);
              if (!entry) continue;
              if (accessKitActive) {
                const taskSearchAuthz = await evaluateProjectAuthzInTx({
                  evaluator: deps.authzEvaluator,
                  repos,
                  actor,
                  project: entry.project,
                  resourceType: "task",
                  resourceId: t.id,
                  resourceVersion: t.version,
                  action: "search",
                  legacyAllowed: canReadProject(entry.role),
                  entryPoint: "search",
                });
                if (!taskSearchAuthz.allowed) continue;
              }
              seenTasks.add(t.id);
              pages.push({
                id: t.id,
                title: t.title,
                kind: "task",
                projectId: entry.project.id,
              });
            }
          }
        }

        return ok(200, {
          contractVersion: CONTRACT_VERSION,
          pages: pages.slice(0, limit),
        });
      });
    },
  };
}

export type KnowledgeUseCases = ReturnType<typeof createKnowledgeUseCases>;
