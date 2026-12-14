import "@timelinekit/element/define";
import type {
  ReadonlyTimelineEntry,
  Scope,
  SubmissionStatus,
  TimelinePage,
} from "@timelinekit/core";
import type {
  CommentingTimelineProvider,
  GetSubmissionStatusRequest,
  ProviderErrorCode,
  SubmitCommentRequest,
  TimelineListRequest,
  TimelineProviderError,
} from "@timelinekit/core/controller";
import type {
  EntryRendererRegistry,
  TimelineCustomEvent,
  TimelineDictionary,
  TimelineEntryActionsResolver,
  TimelineKitElement,
  TimelineTheme,
} from "@timelinekit/element";
import { ja as timelineJa } from "@timelinekit/element/locales/ja";
import type {
  TaskTimelineListResponse,
  TaskTimelineSubmissionResponse,
} from "@prood/contracts";
import type {
  LocaleCode,
  TaskCommentId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";

export interface TaskTimelineViewOptions {
  workspaceId: WorkspaceId;
  taskId: TaskPublicId;
  viewerKey: string;
  currentUserId?: UserId | null;
  isWorkspaceAdmin?: boolean;
  readonly: boolean;
  locale: LocaleCode;
  theme: "light" | "dark";
  timeZone?: string;
  t: (key: string, params?: Record<string, string | number>) => string;
  onEditComment: (input: {
    commentId: TaskCommentId;
    expectedVersion: number;
    body: string;
  }) => void;
  onDeleteComment: (input: {
    commentId: TaskCommentId;
    expectedVersion: number;
  }) => void;
  onDraftStateChange?: (detail: {
    hasDraft: boolean;
    frozen: boolean;
    phase: string;
  }) => void;
  onCommentCommitted?: () => void;
}

export interface TaskTimelineViewController {
  readonly element: HTMLElement;
  readonly timelineElement: TimelineKitElement;
  refresh(): void;
  findComment(id: string): HTMLElement | null;
  setCommentsOnly(value: boolean): void;
  setReadonly(readonly: boolean): void;
  setTheme(theme: "light" | "dark"): void;
  setLocale(locale: LocaleCode): void;
  setAuthContext(next: {
    currentUserId?: UserId | null;
    isWorkspaceAdmin?: boolean;
    readonly?: boolean;
  }): void;
  hasDraft(): boolean;
  destroy(): void;
}

function makeProviderError(
  code: ProviderErrorCode,
  message: string,
  retryAfterMs?: number,
): TimelineProviderError {
  return {
    name: "TimelineProviderError",
    code,
    message,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

function mapHttpFailure(
  status: number,
  apiCode: string | undefined,
  retryAfterHeader: string | null,
): TimelineProviderError {
  if (status === 401) {
    return makeProviderError("SESSION_EXPIRED", "Session expired.");
  }
  if (status === 403 || status === 404) {
    return makeProviderError("ACCESS_DENIED", "Access denied.");
  }
  if (status === 410 || apiCode === "CURSOR_EXPIRED") {
    return makeProviderError("CURSOR_EXPIRED", "Timeline cursor expired.");
  }
  if (status === 409 && apiCode === "IDEMPOTENCY_CONFLICT") {
    return makeProviderError(
      "IDEMPOTENCY_CONFLICT",
      "A different comment was already submitted with this ID.",
    );
  }
  if (status === 429) {
    const parsed = retryAfterHeader ? Number(retryAfterHeader) : NaN;
    const retryAfterMs =
      Number.isFinite(parsed) && parsed >= 0 ? Math.round(parsed * 1000) : undefined;
    return makeProviderError(
      "RATE_LIMITED",
      "Rate limit exceeded. Please try again shortly.",
      retryAfterMs,
    );
  }
  if (apiCode === "CONTRACT_INVALID" || status === 400 || status === 422) {
    return makeProviderError("CONTRACT_INVALID", "Invalid timeline request.");
  }
  return makeProviderError(
    "UNAVAILABLE",
    "Timeline service is temporarily unavailable.",
  );
}

async function parseErrorCode(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { error?: { code?: unknown } };
    return typeof body?.error?.code === "string" ? body.error.code : undefined;
  } catch {
    return undefined;
  }
}

function generateSubmissionId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `sub_${globalThis.crypto.randomUUID()}`;
  }
  return `sub_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
}

function resolveBrowserTimeZone(preferred?: string): string {
  if (preferred) return preferred;
  try {
    const detected = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (detected) return detected;
  } catch {
    // Fall back to UTC if Intl timezone lookup is unavailable.
  }
  return "UTC";
}

function buildDictionary(locale: LocaleCode, commentsOnly = false): TimelineDictionary {
  const eventLabelsJa: Record<string, string> = {
    "eventType.comment.created": "コメント",
    "eventType.task.created": "タスク作成",
    "eventType.task.updated": "タスク更新",
    "eventType.task.started": "作業開始",
    "eventType.task.moved": "タスク移動",
    "eventType.task.approval.requested": "承認依頼",
    "eventType.task.approval.decided": "承認判断",
    "eventType.task.approval.cancelled": "承認取消",
    "eventType.task.dependency.created": "依存関係追加",
    "eventType.task.dependency.deleted": "依存関係削除",
    "eventType.attachment.uploaded": "添付追加",
    "eventType.attachment.deleted": "添付削除",
  };
  const eventLabelsEn: Record<string, string> = {
    "eventType.comment.created": "Comment",
    "eventType.task.created": "Task created",
    "eventType.task.updated": "Task updated",
    "eventType.task.started": "Task started",
    "eventType.task.moved": "Task moved",
    "eventType.task.approval.requested": "Approval requested",
    "eventType.task.approval.decided": "Approval decided",
    "eventType.task.approval.cancelled": "Approval cancelled",
    "eventType.task.dependency.created": "Dependency added",
    "eventType.task.dependency.deleted": "Dependency removed",
    "eventType.attachment.uploaded": "Attachment uploaded",
    "eventType.attachment.deleted": "Attachment deleted",
  };
  const compact = {
    "timeline.status.filtered": "",
    "timeline.endOfHistory": "",
    "timeline.status.countOne": "",
    "timeline.status.count": "",
  };
  if (locale === "ja") {
    return {
      ...timelineJa,
      ...eventLabelsJa,
      ...compact,
      "eventType.task.create": "タスク作成",
      "eventType.task.update": "タスク更新",
      "timeline.composer.placeholder": "コメントを追加…　@ でメンション",
      "timeline.composer.submit.participants": "投稿",
      ...(commentsOnly ? { "timeline.status.emptyFiltered": "コメントはまだありません。" } : {}),
    };
  }
  return {
    ...eventLabelsEn,
    ...compact,
    "eventType.task.create": "Task created",
    "eventType.task.update": "Task updated",
    "timeline.composer.placeholder": "Add a comment… @ to mention",
    "timeline.composer.submit.participants": "Post",
    ...(commentsOnly ? { "timeline.status.emptyFiltered": "No comments yet." } : {}),
  };
}

// Only translate Prood's machine-readable action names. Keep free-form
// summaries, unknown events and all comment handling with TimelineKit.
function activityRenderers(dictionary: TimelineDictionary): EntryRendererRegistry {
  const renderers: Record<string, EntryRendererRegistry[string]> = {};
  for (const [key, label] of Object.entries(dictionary)) {
    if (!key.startsWith("eventType.") || key === "eventType.comment.created") continue;
    const eventType = key.slice("eventType.".length);
    renderers[eventType] = {
      mount(target, entry) {
        const text = document.createElement("p");
        text.className = "summary";
        text.textContent = /^(task|attachment)\.[a-z_.]+$/.test(entry.summary) ? label : entry.summary;
        target.append(text);
        return { destroy: () => text.remove() };
      },
    };
  }
  return renderers;
}

interface CachedCommentEntry {
  recordedAt: string;
  body: string;
  version: number;
}

export function createTaskTimelineProvider(options: {
  onVisibleComments?: (comments: ReadonlyMap<string, CachedCommentEntry>) => void;
}): CommentingTimelineProvider {
  return {
    async list(request: TimelineListRequest): Promise<TimelinePage> {
      const params = new URLSearchParams();
      params.set("workspaceId", request.scope.tenantId);
      params.set("limit", String(request.limit));
      if (request.cursor !== undefined) {
        params.set("cursor", request.cursor);
      }
      if (request.filter.eventTypes) {
        for (const eventType of request.filter.eventTypes) {
          params.append("eventType", eventType);
        }
      }
      const url = `/api/v1/tasks/${encodeURIComponent(request.scope.subject.id)}/timeline?${params.toString()}`;
      let res: Response;
      try {
        res = await fetch(url, {
          method: "GET",
          credentials: "same-origin",
          signal: request.signal,
        });
      } catch (error) {
        if (request.signal.aborted) {
          throw error;
        }
        throw makeProviderError(
          "UNAVAILABLE",
          "Could not load task timeline.",
        );
      }
      if (!res.ok) {
        const code = await parseErrorCode(res);
        throw mapHttpFailure(res.status, code, res.headers.get("retry-after"));
      }
      let payload: TaskTimelineListResponse;
      try {
        payload = (await res.json()) as TaskTimelineListResponse;
      } catch {
        throw makeProviderError("CONTRACT_INVALID", "Invalid timeline JSON.");
      }
      if (!payload || typeof payload !== "object" || !payload.page) {
        throw makeProviderError("CONTRACT_INVALID", "Missing timeline page.");
      }
      if (options.onVisibleComments) {
        const visible = new Map<string, CachedCommentEntry>();
        for (const entry of payload.page.entries) {
          if (
            entry.family === "comment" &&
            entry.contentState === "visible" &&
            entry.content.kind === "comment" &&
            entry.content.body.format === "plain"
          ) {
            visible.set(entry.id, {
              body: entry.content.body.text,
              version: entry.projectionVersion,
              recordedAt: entry.recordedAt,
            });
          }
        }
        options.onVisibleComments(visible);
      }
      return payload.page;
    },

    async submitComment(
      request: SubmitCommentRequest,
    ): Promise<SubmissionStatus> {
      const params = new URLSearchParams();
      params.set("workspaceId", request.scope.tenantId);
      const url = `/api/v1/tasks/${encodeURIComponent(request.scope.subject.id)}/timeline/comments?${params.toString()}`;
      let res: Response;
      try {
        res = await fetch(url, {
          method: "POST",
          credentials: "same-origin",
          headers: {
            "content-type": "application/json",
          },
          body: JSON.stringify({
            submissionId: request.submissionId,
            audience: request.audience,
            body: {
              format: request.body.format,
              text: request.body.text,
            },
          }),
          signal: request.signal,
        });
      } catch (error) {
        if (request.signal.aborted) {
          throw error;
        }
        throw makeProviderError(
          "UNAVAILABLE",
          "Comment submission failed before confirmation.",
        );
      }
      if (!res.ok) {
        const code = await parseErrorCode(res);
        throw mapHttpFailure(res.status, code, res.headers.get("retry-after"));
      }
      let payload: TaskTimelineSubmissionResponse;
      try {
        payload = (await res.json()) as TaskTimelineSubmissionResponse;
      } catch {
        throw makeProviderError(
          "CONTRACT_INVALID",
          "Invalid submission status response.",
        );
      }
      if (!payload || typeof payload !== "object" || !payload.submission) {
        throw makeProviderError(
          "CONTRACT_INVALID",
          "Missing submission status.",
        );
      }
      return payload.submission;
    },

    async getSubmissionStatus(
      request: GetSubmissionStatusRequest,
    ): Promise<SubmissionStatus> {
      const params = new URLSearchParams();
      params.set("workspaceId", request.scope.tenantId);
      const url = `/api/v1/tasks/${encodeURIComponent(request.scope.subject.id)}/timeline/submissions/${encodeURIComponent(request.submissionId)}?${params.toString()}`;
      let res: Response;
      try {
        res = await fetch(url, {
          method: "GET",
          credentials: "same-origin",
          signal: request.signal,
        });
      } catch (error) {
        if (request.signal.aborted) {
          throw error;
        }
        throw makeProviderError(
          "UNAVAILABLE",
          "Could not check submission status.",
        );
      }
      if (!res.ok) {
        const code = await parseErrorCode(res);
        throw mapHttpFailure(res.status, code, res.headers.get("retry-after"));
      }
      let payload: TaskTimelineSubmissionResponse;
      try {
        payload = (await res.json()) as TaskTimelineSubmissionResponse;
      } catch {
        throw makeProviderError(
          "CONTRACT_INVALID",
          "Invalid submission lookup response.",
        );
      }
      if (!payload || typeof payload !== "object" || !payload.submission) {
        throw makeProviderError(
          "CONTRACT_INVALID",
          "Missing submission status.",
        );
      }
      return payload.submission;
    },
  };
}

export function createTaskTimelineView(
  options: TaskTimelineViewOptions,
): TaskTimelineViewController {
  let currentUserId = options.currentUserId;
  let isWorkspaceAdmin = options.isWorkspaceAdmin === true;
  let isReadonly = options.readonly;
  let currentLocale: LocaleCode = options.locale;
  let currentTheme: TimelineTheme = options.theme === "dark" ? "dark" : "light";
  let draftPresent = false;
  let lastSubmissionPhase = "editing";
  let destroyed = false;

  const commentCache = new Map<string, CachedCommentEntry>();

  const provider = createTaskTimelineProvider({
    onVisibleComments(comments) {
      for (const [id, entry] of comments.entries()) {
        commentCache.set(id, entry);
      }
    },
  });

  const buildEntryActions = (): TimelineEntryActionsResolver => {
    return (entry: ReadonlyTimelineEntry) => {
      if (isReadonly || entry.family !== "comment" || entry.contentState !== "visible") {
        return null;
      }
      const canModify =
        entry.actor.kind === "user" &&
        (currentUserId === undefined ||
          (currentUserId !== null && entry.actor.id === currentUserId) ||
          isWorkspaceAdmin);
      if (!canModify) {
        return null;
      }
      return [
        {
          id: "edit",
          label: options.t("taskPane.commentEdit"),
          onSelect: ({ entryId, projectionVersion }) => {
            const cached = commentCache.get(entryId);
            const fallbackBody =
              entry.contentState === "visible" &&
              entry.content.kind === "comment" &&
              entry.content.body.format === "plain"
                ? entry.content.body.text
                : "";
            options.onEditComment({
              commentId: entryId as TaskCommentId,
              expectedVersion: projectionVersion,
              body: cached?.body ?? fallbackBody,
            });
          },
        },
        {
          id: "delete",
          label: options.t("taskPane.commentDelete"),
          onSelect: ({ entryId, projectionVersion }) => {
            options.onDeleteComment({
              commentId: entryId as TaskCommentId,
              expectedVersion: projectionVersion,
            });
          },
        },
      ];
    };
  };

  const host = document.createElement("div");
  host.className = "prood-task-timeline-host";
  host.setAttribute("data-task-pane-timeline", "true");

  const timelineEl = document.createElement("timeline-kit") as TimelineKitElement;
  timelineEl.setAttribute("data-task-pane-timeline-kit", "true");

  const scope: Scope = {
    tenantId: options.workspaceId,
    subject: { type: "task", id: options.taskId },
  };
  const bcp47Locale = options.locale === "ja" ? "ja-JP" : "en-US";
  const timeZone = resolveBrowserTimeZone(options.timeZone);
  const theme: TimelineTheme = options.theme === "dark" ? "dark" : "light";

  timelineEl.addEventListener("timeline-draft-state", (event: Event) => {
    const detail = (event as TimelineCustomEvent<"timeline-draft-state">).detail;
    if (!detail) return;
    draftPresent = detail.hasDraft || detail.frozen;
    options.onDraftStateChange?.({
      hasDraft: detail.hasDraft,
      frozen: detail.frozen,
      phase: detail.phase,
    });
  });

  timelineEl.addEventListener("timeline-state-change", (event: Event) => {
    const detail = (event as TimelineCustomEvent<"timeline-state-change">).detail;
    if (!detail) return;
    const prev = lastSubmissionPhase;
    lastSubmissionPhase = detail.submissionPhase;
    if (prev !== "committed" && detail.submissionPhase === "committed") {
      options.onCommentCommitted?.();
    }
  });

  const dictionary = buildDictionary(currentLocale);
  timelineEl.configure({
    provider,
    context: {
      scope,
      viewerKey: options.viewerKey,
    },
    createSubmissionId: generateSubmissionId,
    dictionary,
    renderers: activityRenderers(dictionary),
    locale: bcp47Locale,
    timeZone,
    theme,
    readonly: isReadonly,
    entryActions: buildEntryActions(),
  });

  host.append(timelineEl);

  return {
    element: host,
    timelineElement: timelineEl,
    findComment(id) {
      const root = timelineEl.shadowRoot;
      if (!root || destroyed) return null;
      // TimelineKit keeps ids out of the DOM. Match the visible projection
      // by recorded timestamp and body without replacing its native renderer.
      const entry = commentCache.get(id);
      if (entry) {
        for (const row of root.querySelectorAll<HTMLElement>('[part~="comment"]')) {
          if (row.querySelector("time")?.dateTime !== entry.recordedAt) continue;
          row.querySelector<HTMLButtonElement>('.body-toggle[aria-expanded="false"]')?.click();
          if (row.querySelector(".body")?.textContent === entry.body) return row;
        }
      }
      const older = root.querySelector<HTMLButtonElement>("button.load-older");
      if (older && !older.hidden && !older.disabled) older.click();
      return null;
    },
    setCommentsOnly(value) {
      if (destroyed) return;
      timelineEl.dictionary = buildDictionary(currentLocale, value);
      timelineEl.toggleAttribute("data-comments-only", value);
      timelineEl.filter = value ? { eventTypes: ["comment.created"] } : {};
    },
    refresh() {
      if (destroyed) return;
      timelineEl.refresh();
    },
    setReadonly(nextReadonly: boolean) {
      if (destroyed || isReadonly === nextReadonly) return;
      isReadonly = nextReadonly;
      timelineEl.readonly = nextReadonly;
      timelineEl.entryActions = buildEntryActions();
    },
    setTheme(nextTheme: "light" | "dark") {
      const normalized: TimelineTheme = nextTheme === "dark" ? "dark" : "light";
      if (destroyed || currentTheme === normalized) return;
      currentTheme = normalized;
      timelineEl.theme = normalized;
    },
    setLocale(nextLocale: LocaleCode) {
      if (destroyed || currentLocale === nextLocale) return;
      currentLocale = nextLocale;
      timelineEl.locale = nextLocale === "ja" ? "ja-JP" : "en-US";
      const next = buildDictionary(nextLocale, timelineEl.hasAttribute("data-comments-only"));
      timelineEl.dictionary = next;
      timelineEl.renderers = activityRenderers(next);
      timelineEl.entryActions = buildEntryActions();
    },
    setAuthContext(next) {
      if (destroyed) return;
      if (next.currentUserId !== undefined) {
        currentUserId = next.currentUserId;
      }
      if (next.isWorkspaceAdmin !== undefined) {
        isWorkspaceAdmin = next.isWorkspaceAdmin;
      }
      if (next.readonly !== undefined) {
        isReadonly = next.readonly;
        timelineEl.readonly = isReadonly;
      }
      timelineEl.entryActions = buildEntryActions();
    },
    hasDraft() {
      return draftPresent;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      draftPresent = false;
      commentCache.clear();
      timelineEl.destroy();
      host.remove();
    },
  };
}
