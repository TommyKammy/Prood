import "@timelinekit/element/define";
import type {
  ReadonlyTimelineEntry,
  Scope,
  SubmissionStatus,
} from "@timelinekit/core";
import type {
  CommentingTimelineProvider,
  GetSubmissionStatusRequest,
  ProviderErrorCode,
  SubmitCommentRequest,
  TimelineListRequest,
  TimelineNavigation,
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
import type { BookmarkTarget } from "@timelinekit/core/controller/bookmark";
import type { bindHostNavigation } from "@timelinekit/element/navigation";
import type { mountBookmarkControls } from "@timelinekit/element/bookmark";
import type { HistoryProvider } from "@timelinekit/core/controller/history";
import type { mountActivitySummary } from "@timelinekit/element/history";
import { ja as timelineJa } from "@timelinekit/element/locales/ja";
import type {
  TaskTimelineListResponse,
  TaskTimelineSummaryResponse,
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
  /**
   * Optional custom renderer for visible comments (`contentState === "visible"`).
   * TimelineKit skips custom renderers for deleted/redacted entries so redacted
   * comments never display body content or reactions.
   */
  renderCommentBody?: (input: {
    commentId: TaskCommentId;
    body: string;
    readonly: boolean;
  }) => { element: HTMLElement; destroy?: () => void } | null;
  onComposerMount?: TimelineKitElement["onComposerMount"];
  onDraftStateChange?: (detail: {
    hasDraft: boolean;
    frozen: boolean;
    phase: string;
  }) => void;
  onDiscussionChange?: (commentsOnly: boolean) => void;
  onCommentCommitted?: () => void;
}

export interface TaskTimelineViewController {
  readonly element: HTMLElement;
  readonly timelineElement: TimelineKitElement;
  refresh(): void;
  revealComment(id: string): Promise<void>;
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
  hasPendingComment(): boolean;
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
    "eventType.task.source.deleted": "元のアプリでは削除済み",
    "eventType.task.source.resolved": "元のアプリでは解消済み",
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
    "eventType.attachment.restored": "添付復元",
  };
  const eventLabelsEn: Record<string, string> = {
    "eventType.comment.created": "Comment",
    "eventType.task.created": "Task created",
    "eventType.task.source.deleted": "Deleted in source app",
    "eventType.task.source.resolved": "Resolved in source app",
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
    "eventType.attachment.restored": "Attachment restored",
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
function activityRenderers(
  dictionary: TimelineDictionary,
  renderCommentBody?: TaskTimelineViewOptions["renderCommentBody"],
): EntryRendererRegistry {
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
  if (renderCommentBody) {
    renderers["comment.created"] = {
      mount(target, entry, context) {
        if (
          entry.contentState !== "visible" ||
          entry.content.kind !== "comment" ||
          entry.content.body.format !== "plain"
        ) {
          const fallback = document.createElement("p");
          fallback.className = "summary";
          fallback.textContent = entry.summary;
          target.append(fallback);
          return { destroy: () => fallback.remove() };
        }
        const rendered = renderCommentBody({
          commentId: entry.id as TaskCommentId,
          body: entry.content.body.text,
          readonly: context.readonly,
        });
        if (!rendered) {
          const fallback = document.createElement("p");
          fallback.className = "summary";
          fallback.textContent = entry.content.body.text;
          target.append(fallback);
          return { destroy: () => fallback.remove() };
        }
        target.append(rendered.element);
        return {
          destroy: () => {
            rendered.destroy?.();
            rendered.element.remove();
          },
        };
      },
    };
  }
  return renderers;
}

const styledTimelineRoots = new WeakSet<ShadowRoot>();

function ensureCommentMarkdownSheet(root: ShadowRoot | null): void {
  if (
    !root ||
    styledTimelineRoots.has(root) ||
    typeof CSSStyleSheet === "undefined" ||
    !("adoptedStyleSheets" in root)
  ) {
    return;
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .prood-comment-body-wrap {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
    }
    .prood-md {
      display: flex;
      flex-direction: column;
      gap: 0.35rem;
      line-height: 1.5;
      word-break: break-word;
    }
    .prood-md-p { margin: 0; white-space: pre-line; }
    .prood-md-h { margin: 0.25rem 0 0.1rem; font-weight: 600; }
    .prood-md-h1 { font-size: 1.05rem; }
    .prood-md-h2 { font-size: 0.98rem; }
    .prood-md-h3 { font-size: 0.92rem; }
    .prood-md-list { margin: 0; padding-inline-start: 1.25rem; }
    .prood-md-checklist { list-style: none; padding-inline-start: 0.15rem; }
    .prood-md-list .prood-md-checklist { padding-inline-start: 1.25rem; }
    .prood-md-table-wrap { overflow-x: auto; max-width: 100%; }
    .prood-md-table { width: 100%; border-collapse: collapse; font-size: 0.88em; }
    .prood-md-table th, .prood-md-table td {
      border: 1px solid var(--prood-border, var(--timeline-border, GrayText));
      padding: 0.3rem 0.5rem;
      vertical-align: top;
    }
    .prood-md-table th {
      background: var(--prood-surface-subtle, var(--timeline-background, Canvas));
      font-weight: 600;
      text-align: start;
    }
    .prood-md-align-left { text-align: left; }
    .prood-md-align-center { text-align: center; }
    .prood-md-align-right { text-align: right; }
    .prood-comment-expand-btn {
      color: var(--prood-fg, var(--timeline-text, CanvasText));
      background: transparent;
      border: 0;
      padding: 0.15rem 0;
      font: inherit;
      font-size: 0.8rem;
      font-weight: 600;
      text-decoration: underline;
      cursor: pointer;
      align-self: flex-start;
    }
    .prood-comment-expand-btn:focus-visible {
      outline: 2px solid var(--prood-accent, var(--timeline-accent, Highlight));
      outline-offset: 2px;
      border-radius: 3px;
    }
    .prood-md-check { display: flex; align-items: flex-start; gap: 0.4rem; }
    .prood-md-check.is-checked .prood-md-check-label { text-decoration: line-through; opacity: 0.7; }
    .prood-md-pre {
      margin: 0;
      padding: 0.5rem 0.65rem;
      border-radius: 6px;
      background: var(--prood-surface-subtle, var(--timeline-background, Canvas));
      border: 1px solid var(--prood-border, var(--timeline-border, GrayText));
      overflow-x: auto;
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.85em;
    }
    .prood-md-code {
      padding: 0.08rem 0.3rem;
      border-radius: 4px;
      background: var(--prood-surface-subtle, var(--timeline-background, Canvas));
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
      font-size: 0.88em;
    }
    .prood-md-quote {
      margin: 0;
      padding-inline-start: 0.7rem;
      border-inline-start: 3px solid var(--prood-border-strong, var(--timeline-border, GrayText));
      opacity: 0.9;
    }
    .prood-md-link { color: var(--prood-accent, var(--timeline-accent, LinkText)); text-decoration: underline; }
    .prood-md-img { max-width: 100%; max-height: 18rem; border-radius: 6px; display: block; }
    .prood-md-mention {
      display: inline-block;
      padding: 0 0.3rem;
      border-radius: 4px;
      background: var(--prood-accent-tint, color-mix(in srgb, currentColor 12%, transparent));
      color: var(--prood-accent, var(--timeline-accent, LinkText));
      font-weight: 500;
    }
    .prood-md-hr { border: 0; border-top: 1px solid var(--prood-border, var(--timeline-border, GrayText)); margin: 0.35rem 0; }
    .prood-reactions-bar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.3rem;
      margin-top: 0.25rem;
    }
    .prood-reaction-chip, .prood-reaction-add-btn {
      display: inline-flex;
      align-items: center;
      gap: 0.25rem;
      min-height: 1.5rem;
      padding: 0.1rem 0.45rem;
      border-radius: 999px;
      border: 1px solid var(--prood-border, var(--timeline-border, GrayText));
      background: var(--prood-surface, var(--timeline-surface, Canvas));
      color: var(--prood-fg, var(--timeline-text, CanvasText));
      font-size: 0.78rem;
      line-height: 1;
      cursor: pointer;
    }
    .prood-reaction-chip.is-readonly { cursor: default; }
    .prood-reaction-chip.is-reacted {
      border-color: var(--prood-accent, var(--timeline-accent, Highlight));
      background: var(--prood-accent-tint, color-mix(in srgb, currentColor 12%, transparent));
    }
    .prood-reaction-chip:disabled, .prood-reaction-add-btn:disabled { opacity: 0.6; cursor: wait; }
    .prood-reaction-add-wrap { position: relative; display: inline-flex; }
    .prood-reaction-picker {
      position: absolute;
      inset-block-end: calc(100% + 0.25rem);
      inset-inline-start: 0;
      z-index: 30;
      display: flex;
      flex-wrap: wrap;
      max-inline-size: min(17rem, 85vw);
      gap: 0.2rem;
      padding: 0.25rem;
      border-radius: 8px;
      border: 1px solid var(--prood-border-strong, var(--timeline-border, GrayText));
      background: var(--prood-surface, Canvas);
    }
    .prood-reaction-picker.is-align-end {
      inset-inline-start: auto;
      inset-inline-end: 0;
    }
    .prood-reaction-pick-btn {
      width: 1.75rem;
      height: 1.75rem;
      display: inline-flex;
      align-items: center;
      justify-content: center;
      border: 0;
      border-radius: 6px;
      background: transparent;
      cursor: pointer;
      font-size: 1rem;
    }
    .prood-reaction-pick-btn:hover, .prood-reaction-pick-btn:focus-visible {
      background: var(--prood-surface-subtle, color-mix(in srgb, currentColor 10%, transparent));
    }
    .prood-md-toolbar {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 0.2rem;
      margin-bottom: 0.25rem;
    }
    .prood-md-toolbar-btn {
      min-width: 1.65rem;
      height: 1.55rem;
      padding: 0 0.35rem;
      border: 1px solid var(--prood-border, var(--timeline-border, GrayText));
      border-radius: 4px;
      background: var(--prood-surface, var(--timeline-surface, Canvas));
      color: var(--prood-fg, var(--timeline-text, CanvasText));
      font-size: 0.78rem;
      cursor: pointer;
    }
    .prood-md-toolbar-btn:disabled { opacity: 0.45; cursor: not-allowed; }
    .prood-md-toolbar-btn[aria-pressed="true"] {
      border-color: var(--prood-accent, var(--timeline-accent, Highlight));
      background: var(--prood-accent-tint, color-mix(in srgb, currentColor 12%, transparent));
    }
    .prood-md-toolbar-preview { margin-inline-start: auto; }
    .prood-md-preview-box {
      padding: 0.45rem 0.6rem;
      min-height: 2.5rem;
      border: 1px solid var(--prood-border, var(--timeline-border, GrayText));
      border-radius: 6px;
      background: var(--prood-surface-subtle, var(--timeline-background, Canvas));
    }
    [data-prood-collapsed="true"] :is(.prood-md-toolbar, .prood-md-preview-box) {
      display: none !important;
    }
    @media (forced-colors: active) {
      .prood-reaction-chip,
      .prood-reaction-picker,
      .prood-md-toolbar-btn {
        border: 1px solid CanvasText;
      }
      .prood-reaction-chip.is-reacted,
      .prood-md-toolbar-btn[aria-pressed="true"] {
        border: 2px solid Highlight;
        color: HighlightText;
        background: Highlight;
      }
    }
  `);
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  styledTimelineRoots.add(root);
}

type TaskProvider = CommentingTimelineProvider & HistoryProvider & {
  bookmark?: boolean;
  navigation?: boolean;
};

export function createTaskTimelineProvider(onDisabled?: () => void): TaskProvider {
  function disable(newer: boolean) {
    if (newer) delete provider.listNewer;
    delete provider.getActivitySummary;
    onDisabled?.();
  }
  const summary: NonNullable<HistoryProvider["getActivitySummary"]> = async request => {
    const params = new URLSearchParams({
      workspaceId: request.scope.tenantId, periodHours: String(request.periodHours),
    });
    const res = await fetch(`/api/v1/tasks/${encodeURIComponent(request.scope.subject.id)}/timeline/summary?${params}`, {
      credentials: "same-origin", signal: request.signal,
    });
    if (res.status === 501 && !request.signal.aborted) disable(false);
    if (!res.ok) throw mapHttpFailure(res.status, await parseErrorCode(res), res.headers.get("retry-after"));
    return (await res.json() as TaskTimelineSummaryResponse).summary;
  };
  const forward: NonNullable<HistoryProvider["listNewer"]> = async request => {
    const { page, hasNewer } = await read(request, request.entryId, true);
    if (typeof hasNewer !== "boolean") throw makeProviderError("CONTRACT_INVALID", "Missing history boundary.");
    return { page, hasNewer };
  };

  async function read(request: TimelineListRequest, anchorId?: string, newer = false): Promise<TaskTimelineListResponse> {
    const params = new URLSearchParams();
    params.set("workspaceId", request.scope.tenantId);
    if (anchorId) params.set("anchorId", anchorId);
    params.set("limit", String(request.limit));
    if (request.cursor !== undefined) {
      params.set("cursor", request.cursor);
    }
    if (request.filter.eventTypes) {
      for (const eventType of request.filter.eventTypes) {
        params.append("eventType", eventType);
      }
    }
    const url = `/api/v1/tasks/${encodeURIComponent(request.scope.subject.id)}/timeline${newer ? "/newer" : ""}?${params.toString()}`;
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
    if (newer && res.status === 501 && !request.signal.aborted) disable(true);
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
    if (!newer && request.cursor === undefined && !request.signal.aborted) {
      const features = res.headers.get("X-Prood-Timeline")?.split(",") ?? [];
      provider.navigation = features.includes("navigation");
      provider.bookmark = features.includes("bookmark");
      if (features.includes("newer")) provider.listNewer = forward;
      else delete provider.listNewer;
      if (provider.listNewer && features.includes("summary")) provider.getActivitySummary = summary;
      else delete provider.getActivitySummary;
    }
    return payload;
  }

  const provider: TaskProvider = {
    list: async request => (await read(request)).page,
    listAround: async request => (await read(request, request.entryId)).page,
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
  return provider;
}

export function createTaskTimelineView(
  options: TaskTimelineViewOptions,
): TaskTimelineViewController {
  const currentUserId = options.currentUserId;
  let isWorkspaceAdmin = options.isWorkspaceAdmin === true;
  let isReadonly = options.readonly;
  let currentLocale: LocaleCode = options.locale;
  let currentTheme: TimelineTheme = options.theme === "dark" ? "dark" : "light";
  let ready = false;
  let failed = false;
  let revealSequence = 0;
  let refreshSequence = 0;
  const waiters = new Set<() => void>();
  function settle() {
    for (const resolve of waiters) resolve();
    waiters.clear();
  }
  let lastSubmissionPhase = "editing";
  let destroyed = false;

  const provider = createTaskTimelineProvider(disableSummary);

  const buildEntryActions = (): TimelineEntryActionsResolver => {
    return (entry: ReadonlyTimelineEntry) => {
      if (isReadonly || entry.family !== "comment" || entry.contentState !== "visible") {
        return null;
      }
      const personal: NonNullable<ReturnType<TimelineEntryActionsResolver>> =
        provider.bookmark && entry.audience === "participants" ? [{
          id: "bookmark",
          label: currentLocale === "ja" ? "ここにしおり" : "Bookmark here",
          onSelect: ({ entryId, projectionVersion }) => void bookmark({ entryId, projectionVersion }),
        }] : [];
      const canModify =
        entry.actor.kind === "user" &&
        (currentUserId === undefined ||
          (currentUserId !== null && entry.actor.id === currentUserId) ||
          isWorkspaceAdmin);
      if (!canModify) return personal;
      return [
        ...personal,
        {
          id: "edit",
          label: options.t("taskPane.commentEdit"),
          onSelect: ({ entryId, projectionVersion }) => {
            const body =
              entry.contentState === "visible" &&
              entry.content.kind === "comment" &&
              entry.content.body.format === "plain"
                ? entry.content.body.text
                : "";
            options.onEditComment({
              commentId: entryId as TaskCommentId,
              expectedVersion: projectionVersion,
              body,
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
  // The status already displays and announces the empty-state message.
  const emptyState = document.createElement("span");
  emptyState.slot = "empty-state";
  emptyState.hidden = true;
  timelineEl.append(emptyState);
  timelineEl.setAttribute("data-task-pane-timeline-kit", "true");

  const scope: Scope = {
    tenantId: options.workspaceId,
    subject: { type: "task", id: options.taskId },
  };
  const bcp47Locale = options.locale === "ja" ? "ja-JP" : "en-US";
  const timeZone = resolveBrowserTimeZone(options.timeZone);
  const theme: TimelineTheme = options.theme === "dark" ? "dark" : "light";

  const toolbar = document.createElement("div");
  toolbar.className = "prood-timeline-history";
  const recent = document.createElement("button");
  const restore = document.createElement("button");
  recent.type = restore.type = "button";
  recent.dataset.timelineRecent = restore.dataset.timelineRestore = "";
  recent.setAttribute("aria-expanded", "false");
  toolbar.hidden = recent.hidden = restore.hidden = true;
  const panel = document.createElement("div");
  panel.dataset.timelineSummary = "";
  const bookmarks = document.createElement("span");
  const resume = document.createElement("button");
  resume.type = "button";
  resume.onclick = () => void bookmark();
  bookmarks.dataset.timelineBookmark = "";
  bookmarks.append(resume);
  toolbar.append(recent, restore, bookmarks, panel);
  let summary: ReturnType<typeof mountActivitySummary>;
  let connection = new AbortController();
  let originComments: boolean | undefined;
  let binding: ReturnType<typeof bindHostNavigation<boolean>> | undefined;
  let controls: ReturnType<typeof mountBookmarkControls> | undefined;
  const commentsMode = () => timelineEl.hasAttribute("data-comments-only");
  // A delayed module must not turn a previous click into a new navigation
  // after the user has moved on to the composer or another control.
  const moved = (from: Element | null) => document.activeElement !== from && document.activeElement !== document.body;
  const revealEntry: TimelineNavigation["revealEntry"] = async (target, opts) => {
    const { signal } = connection;
    const comments = commentsMode();
    if (provider.navigation && !binding && originComments === undefined) {
      const from = document.activeElement;
      const module = await import("@timelinekit/element/navigation").catch(() => null);
      if (signal.aborted || opts?.signal?.aborted || moved(from)) return { status: "cancelled" };
      if (!module) return { status: "failed" };
      binding ??= module.bindHostNavigation(timelineEl, {
        signal, getMode: commentsMode, modeFor: () => false,
        applyMode: value => displayMode(value, false),
        fallbackFocus: () => recent.hidden ? controls?.resume ?? null : recent,
      });
    }
    const result = await (binding ?? timelineEl).revealEntry(target, opts);
    if (result.status === "shown" && !signal.aborted && !opts?.signal?.aborted) {
      originComments ??= comments;
      if (!binding && comments && opts?.clearFilter) displayMode(false);
      updateToolbar();
    }
    return result;
  };
  async function bookmark(target?: BookmarkTarget) {
    const { signal } = connection;
    const accessVersion = timelineEl.submissionController?.getState().accessVersion;
    if (!ready || !accessVersion || !provider.bookmark || (target && isReadonly)) return;
    navigationStatus.textContent = "";
    try {
      if (!controls) {
        const from = document.activeElement;
        const { mountTaskBookmark } = await import("./bookmark.js");
        if (signal.aborted || controls || !provider.bookmark ||
            timelineEl.submissionController?.getState().accessVersion !== accessVersion) return;
        const focused = document.activeElement === resume;
        controls = mountTaskBookmark(bookmarks, {
          signal, scope, accessVersion, allowChanges: !isReadonly, locale: currentLocale,
          onAccessLost: revokeAccess, navigation: { revealEntry },
        }, () => {
          provider.bookmark = false;
          hideBookmarks();
        });
        resume.hidden = true;
        if (!target && moved(from)) return;
        if (focused) controls.resume.focus({ preventScroll: true });
      }
      if (target) await controls.save(target);
      else controls.resume.click();
    } catch {
      if (!signal.aborted) navigationStatus.textContent = currentLocale === "ja"
        ? "しおりを読み込めません。再試行してください。" : "Could not load bookmarks. Try again.";
    }
  }
  function hideBookmarks() {
    controls?.destroy();
    controls = undefined;
    resume.hidden = false;
    timelineEl.entryActions = buildEntryActions();
    updateToolbar();
  }
  function displayMode(value: boolean, transfer = true) {
    // Switching dictionaries remounts rows after TimelineKit has focused the
    // destination. Transfer only that row's focus, never a toolbar or draft's.
    const active = transfer ? timelineEl.shadowRoot?.activeElement : null;
    const focused = active?.matches("[part~=entry]") && timelineEl.submissionController?.getState().entries
      .find(entry => timelineEl.findVisibleEntry(entry.id) === active);
    timelineEl.controls = { filter: !value, refresh: false, details: false };
    timelineEl.dictionary = buildDictionary(currentLocale, value);
    timelineEl.toggleAttribute("data-comments-only", value);
    options.onDiscussionChange?.(value);
    if (focused && !active?.isConnected) {
      const row = timelineEl.findVisibleEntry(focused.id);
      if (row) {
        row.tabIndex = -1;
        row.focus({ preventScroll: true });
      }
    }
  }
  function updateToolbar() {
    recent.textContent = currentLocale === "ja" ? "最近の変更" : "Recent changes";
    restore.textContent = currentLocale === "ja" ? "元の表示に戻る" : "Back to previous view";
    recent.hidden = !provider.getActivitySummary || failed;
    restore.hidden = originComments === undefined || failed;
    resume.textContent = currentLocale === "ja" ? "しおりから再開" : "Resume bookmark";
    resume.title = currentLocale === "ja" ? "絞り込みを解除して移動します" : "Opens the entry without filters";
    resume.setAttribute("aria-description", resume.title);
    bookmarks.hidden = !provider.bookmark || failed;
    toolbar.hidden = recent.hidden && restore.hidden && bookmarks.hidden;
  }
  function disableSummary() {
    // A feature flag changing mid-session does not invalidate the return point.
    summary?.destroy();
    summary = undefined;
    updateToolbar();
  }
  function resetHistory() {
    if (!binding || binding.signal.aborted) timelineEl.resetNavigation();
    connection.abort();
    connection = new AbortController();
    binding = controls = undefined;
    resume.hidden = false;
    recent.disabled = false;
    summary = undefined;
    originComments = undefined;
    updateToolbar();
  }
  function revokeAccess() {
    ready = false;
    failed = true;
    resetHistory();
    settle();
    timelineEl.destroy();
    navigationStatus.textContent = currentLocale === "ja"
      ? "閲覧権限が変わりました。タスクを開き直してください。"
      : "Access changed. Reopen the task.";
  }
  recent.onclick = async () => {
    if (panel.firstChild) return summary?.close();
    const controller = timelineEl.submissionController;
    if (!controller || !ready) return;
    const { signal } = connection;
    recent.disabled = true;
    navigationStatus.textContent = "";
    try {
      const { mountActivitySummary } = await import("@timelinekit/element/history");
      if (signal.aborted || !ready || timelineEl.submissionController !== controller) return;
      summary = mountActivitySummary(recent, panel, {
        provider, locale: currentLocale, timeZone,
        view: {
          signal,
          controller: {
            getState: controller.getState,
            subscribe: controller.subscribe,
            invalidate: revokeAccess,
          },
          revealEntry,
        },
      });
    } catch {
      if (!signal.aborted) navigationStatus.textContent = currentLocale === "ja"
        ? "最近の変更を読み込めません。もう一度お試しください。" : "Could not load recent changes. Try again.";
    } finally {
      if (!signal.aborted) recent.disabled = false;
    }
  };
  restore.onclick = async () => {
    const { signal } = connection;
    navigationStatus.textContent = "";
    // Without the optional navigation helper, the element aligns the row only
    // once. Apply the comments UI at list commit, before that alignment.
    const controller = !binding && originComments && !commentsMode() ? timelineEl.submissionController : null;
    const before = controller?.getState().generations;
    const stop = controller?.subscribe(state => {
      if (!signal.aborted && state.phase === "ready" && state.generations.access === before?.access &&
          state.generations.list !== before.list && state.filter.eventTypes?.[0] === "comment.created" &&
          !commentsMode()) displayMode(true, false);
    });
    const result = await (binding ?? timelineEl).restorePosition({ signal }).finally(stop);
    if (signal.aborted || result.status === "cancelled") return;
    if ((result.status === "shown" || result.status === "unavailable") && originComments !== undefined) {
      if (!binding && commentsMode() !== originComments) displayMode(originComments);
      originComments = undefined;
      updateToolbar();
    } else {
      navigationStatus.textContent = currentLocale === "ja" ? "元の表示に戻れません。" : "Could not restore the previous view.";
    }
  };

  timelineEl.addEventListener("timeline-draft-state", (event: Event) => {
    const detail = (event as TimelineCustomEvent<"timeline-draft-state">).detail;
    if (!detail) return;
    options.onDraftStateChange?.({
      hasDraft: detail.hasDraft,
      frozen: detail.frozen,
      phase: detail.phase,
    });
  });

  timelineEl.addEventListener("timeline-state-change", (event: Event) => {
    const detail = (event as TimelineCustomEvent<"timeline-state-change">).detail;
    if (!detail) return;
    ready = detail.phase === "ready";
    // The SDK clears its list and returns to idle on access invalidation.
    failed = detail.phase === "error" || detail.phase === "destroyed" || detail.phase === "idle";
    if (failed) resetHistory();
    else if (ready) {
      if (!provider.getActivitySummary && panel.firstChild) disableSummary();
      if (!provider.bookmark && controls) hideBookmarks();
      else if (bookmarks.hidden === !!provider.bookmark) timelineEl.entryActions = buildEntryActions();
      updateToolbar();
    }
    if (ready || failed) settle();
    const prev = lastSubmissionPhase;
    lastSubmissionPhase = detail.submissionPhase;
    if (prev !== "committed" && detail.submissionPhase === "committed") {
      options.onCommentCommitted?.();
    }
  });

  const dictionary = buildDictionary(currentLocale);
  timelineEl.configure({
    provider,
    density: "compact",
    controls: { refresh: false, details: false },
    ...(options.onComposerMount && { onComposerMount: options.onComposerMount }),
    context: {
      scope,
      viewerKey: options.viewerKey,
    },
    createSubmissionId: generateSubmissionId,
    dictionary,
    renderers: activityRenderers(dictionary, options.renderCommentBody),
    locale: bcp47Locale,
    timeZone,
    theme,
    readonly: isReadonly,
    entryActions: buildEntryActions(),
  });

  const navigationStatus = document.createElement("div");
  navigationStatus.setAttribute("role", "status");
  host.append(toolbar, timelineEl, navigationStatus);
  ensureCommentMarkdownSheet(timelineEl.shadowRoot);

  return {
    element: host,
    timelineElement: timelineEl,
    async revealComment(id) {
      const seq = ++revealSequence;
      navigationStatus.textContent = "";
      // Only retry a reveal superseded by a host refresh, never a newer user action.
      for (let attempt = 0; attempt < 2; attempt++) {
        if (!ready && !failed && !destroyed) await new Promise<void>(resolve => waiters.add(resolve));
        if (destroyed || seq !== revealSequence) return;
        if (!ready) break;
        const refresh = refreshSequence;
        const result = provider.navigation
          ? await revealEntry({ entryId: id }, { clearFilter: true })
          : await timelineEl.revealEntry({ entryId: id });
        if (destroyed || seq !== revealSequence) return;
        if (refresh !== refreshSequence) continue;
        if (result.status === "cancelled") return;
        if (result.status !== "shown") break;
        const row = timelineEl.findVisibleEntry(id);
        if (!row) break;
        if (provider.listNewer && !provider.navigation) {
          originComments ??= timelineEl.hasAttribute("data-comments-only");
          updateToolbar();
        }
        row.dataset.searchHit = "comment";
        return;
      }
      navigationStatus.textContent = currentLocale === "ja"
        ? "コメントを表示できませんでした。もう一度検索してください。"
        : "Could not open the comment. Search again.";
    },
    setCommentsOnly(value) {
      if (destroyed) return;
      revealSequence++;
      navigationStatus.textContent = "";
      resetHistory();
      displayMode(value);
      timelineEl.filter = value ? { eventTypes: ["comment.created"] } : {};
    },
    refresh() {
      if (destroyed) return;
      refreshSequence++;
      resetHistory();
      timelineEl.refresh();
    },
    setReadonly(nextReadonly: boolean) {
      if (destroyed || isReadonly === nextReadonly) return;
      resetHistory();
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
      resetHistory();
      timelineEl.locale = nextLocale === "ja" ? "ja-JP" : "en-US";
      const next = buildDictionary(nextLocale, timelineEl.hasAttribute("data-comments-only"));
      timelineEl.dictionary = next;
      timelineEl.renderers = activityRenderers(next, options.renderCommentBody);
      timelineEl.entryActions = buildEntryActions();
    },
    setAuthContext(next) {
      if (destroyed) return;
      if (next.currentUserId !== undefined && currentUserId !== next.currentUserId) {
        revokeAccess();
        return;
      }
      if ((next.isWorkspaceAdmin !== undefined && isWorkspaceAdmin !== next.isWorkspaceAdmin) ||
          (next.readonly !== undefined && isReadonly !== next.readonly)) resetHistory();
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
      const { hasDraft, frozen } = timelineEl.getDraftState();
      return hasDraft || frozen;
    },
    hasPendingComment() {
      return timelineEl.getDraftState().frozen;
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      connection.abort();
      settle();
      timelineEl.destroy();
      host.remove();
    },
  };
}
