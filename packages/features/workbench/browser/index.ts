import { homeSettings } from "./home-settings.js";
import {
  canWriteProjectTasks,
  DIRECTED_INBOX_KINDS,
  FOLLOWING_INBOX_KINDS,
  formatDateInTimezone,
  getInboxItemCategory,
  type InAppNotificationKindsConfig,
  type InboxCategoryFilter,
  type InboxItemKind,
  type LocaleCode,
  type ProjectId,
  type ProjectMessageId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import { compareNullableDate, el, request, type ApiResult } from "./shared.js";
import { MyTasksList, type MyTaskActions } from "./my-tasks.js";
export type { MyTasksState } from "./my-tasks.js";
import { personalIds, personalList } from "./personal.js";
import type {
  AnswerApprovalRequestResponse,
  ApprovalRequestDetailDto,
  ApprovalRequestDetailResponse,
  ApprovalUnanswerableReason,
  ChangeSetTaskDiffDto,
  HomeAgendaItemDto,
  HomeProjectProgressDto,
  HomeSummaryResponse,
  InboxItemDto,
  InboxItemResponse,
  InboxListResponse,
  InboxUnreadCountResponse,
  ListApprovalRequestsResponse,
  MarkAllInboxReadResponse,
  MarkInboxReadResponse,
  MyTasksResponse,
  NotificationPreferencesResponse,
  PendingApprovalRequestDto,
  ProjectDto,
  PurgeTrashResponse,
  ReassignApprovalRequestResponse,
  RestoreTrashResponse,
  TaskApprovalDto,
  TaskApprovalStatus,
  TaskDto,
  TaskResponse,
  TrashItemDto,
  TrashListResponse,
  WorkspaceMemberDto,
  WorkspaceMemberListResponse,
} from "@prood/contracts";

export type WorkbenchMode = "home" | "my-tasks" | "inbox" | "trash";
export type WorkbenchNavigateTarget = "inbox" | "my-tasks";

export interface WorkbenchViewOptions extends MyTaskActions {
  newOperationKey?: () => string;
  refreshReplayPolicy?: (code: string) => Promise<void>;
  personal?: { read(kind: string): unknown[]; write(kind: string, items: unknown[]): boolean };
  onSavedSearch?: (name: string) => void;
  onBookmarks?: () => void;
  onWorkload?: () => void;
  pinnedPortfolio?: HTMLElement;
  investmentQueue?: HTMLElement;
  onRequests?: () => void;
  userId?: string | null;
  onFollowUp?: (item: InboxItemDto) => void;
  mode: WorkbenchMode;
  workspaceId: WorkspaceId;
  workspaceRole?: WorkspaceRole | null;
  locale: LocaleCode;
  t: (key: string, params?: Record<string, string | number>) => string;
  onOpenTask: (taskId: TaskPublicId) => void;
  onOpenMessage?: (
    projectId: ProjectId,
    messageId: ProjectMessageId,
  ) => boolean | Promise<boolean> | void;
  onNavigate?: (view: WorkbenchNavigateTarget, filter?: "today" | "overdue" | "unread" | "approvals" | "completedWeek") => void;
  inboxFilter?: InboxFilter;
  onInboxFilterChange?: (filter: InboxFilter) => void;
  inboxCategory?: InboxCategoryFilter;
  onInboxCategoryChange?: (category: InboxCategoryFilter) => void;
  onOpenProject?: (projectId: ProjectId) => void;
  projects?: readonly ProjectDto[];
  favoriteProjectIds?: readonly ProjectId[];
  onCreateTask?: (date?: string, origin?: "home" | "inbox") => void;
}

export interface WorkbenchViewController {
  hasMyTaskChanges(): boolean;
  confirmMyTaskLeave(): Promise<boolean> | null;
  creationContext(): ReturnType<MyTasksList["creationContext"]>;
  element: HTMLElement;
  update(next: WorkbenchViewOptions): void;
  updateQueue(panel: HTMLElement): void;
  updateHomeProjects(projects: readonly ProjectDto[], ids: readonly ProjectId[]): void;
  refresh(): void;
  destroy(): void;
}

type ModeData =
  | { mode: "home"; home: HomeSummaryResponse; extras: string; load?: number; saved?: string[] }
  | { mode: "my-tasks"; myTasks: MyTasksResponse }
  | {
      mode: "inbox";
      inbox: InboxListResponse;
      scope: InboxScope;
      category: InboxCategoryFilter;
      approvalRequests: PendingApprovalRequestDto[];
      workspaceApprovals: PendingApprovalRequestDto[];
      workspaceMembers: WorkspaceMemberDto[];
    }
  | { mode: "trash"; trash: TrashListResponse };

const MODE_TITLE_KEYS: Record<WorkbenchMode, string> = {
  home: "workbench.home.title",
  "my-tasks": "workbench.myTasks.title",
  inbox: "workbench.inbox.title",
  trash: "workbench.trash.title",
};

export type InboxFilter = "saved" | "all" | "unread" | "approvals" | "archived";
type InboxScope = "saved" | "active" | "approvals" | "archived";
function inboxScope(filter: InboxFilter): InboxScope {
  return filter === "all" || filter === "unread" ? "active" : filter;
}
type InboxAction = "read" | "unread" | "archive" | "unarchive";

const INBOX_KIND_KEYS: Record<InboxItemDto["kind"], string> = {
  mention: "workbench.inbox.kind.mention",
  comment: "workbench.inbox.kind.comment",
  approval_requested: "workbench.inbox.kind.approvalRequested",
  approval_decided: "workbench.inbox.kind.approvalDecided",
  task_assigned: "workbench.inbox.kind.taskAssigned",
  due_changed: "workbench.inbox.kind.dueChanged",
  task_completed: "workbench.inbox.kind.taskCompleted",
  status_changed: "workbench.inbox.kind.statusChanged",
  due_soon: "workbench.inbox.kind.dueSoon",
  project_message: "workbench.inbox.kind.project_message",
};

function formatDateTime(locale: LocaleCode, value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  try {
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return value;
  }
}

class WorkbenchController implements WorkbenchViewController {
  readonly element: HTMLElement;
  private opts: WorkbenchViewOptions;
  private myTasks = new MyTasksList(() => this.render(), () => this.load(true));
  hasMyTaskChanges() { return this.myTasks.hasChanges(); }
  confirmMyTaskLeave() { return this.myTasks.confirmLeave(this.opts); }
  creationContext() { return this.myTasks.creationContext(); }
  private data: ModeData | null = null;
  private loading = true;
  private error = "";
  private notice = "";
  private busy = false;
  private inboxFilter: InboxFilter = "all";
  private inboxCategory: InboxCategoryFilter = "all";
  private inboxPrefsOpen = false;
  private inboxPrefsLoading = false;
  private inboxPrefsSaving = false;
  private inboxPrefsSeq = 0;
  private inboxPreferencesVersion: string | null = null;
  private inboxInAppKinds: InAppNotificationKindsConfig | null = null;
  private inboxPrefsError = "";
  private inboxPrefsDismissAttached = false;

  private readonly onInboxPrefsKeydown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape" && this.inboxPrefsOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      this.closeInboxPrefs(true);
    }
  };

  private readonly onInboxPrefsPointerDown = (ev: PointerEvent): void => {
    if (!this.inboxPrefsOpen) return;
    const target = ev.target as Node | null;
    if (!target) return;
    const popover = this.element.querySelector("[data-inbox-notification-prefs]");
    const toggle = this.element.querySelector("[data-inbox-prefs-toggle]");
    if (popover?.contains(target) || toggle?.contains(target)) return;
    // Remove only the popover so the pressed control remains attached and
    // still receives its subsequent click event on the first click.
    this.inboxPrefsOpen = false;
    this.syncInboxPrefsDismissListeners();
    popover?.remove();
    toggle?.setAttribute("aria-expanded", "false");
  };

  private syncInboxPrefsDismissListeners(): void {
    if (typeof document === "undefined") return;
    if (this.inboxPrefsOpen && !this.inboxPrefsDismissAttached) {
      document.addEventListener("keydown", this.onInboxPrefsKeydown, true);
      document.addEventListener("pointerdown", this.onInboxPrefsPointerDown, true);
      this.inboxPrefsDismissAttached = true;
    } else if (!this.inboxPrefsOpen && this.inboxPrefsDismissAttached) {
      document.removeEventListener("keydown", this.onInboxPrefsKeydown, true);
      document.removeEventListener("pointerdown", this.onInboxPrefsPointerDown, true);
      this.inboxPrefsDismissAttached = false;
    }
  }

  private closeInboxPrefs(restoreFocus: boolean): void {
    this.inboxPrefsOpen = false;
    this.syncInboxPrefsDismissListeners();
    if (restoreFocus) {
      this.pendingFocus = {
        kind: "selector",
        selector: "[data-inbox-prefs-toggle]",
      };
    }
    this.render();
  }
  private expandedDueChanges = new Set<string>();
  private expandedChangeSets = new Set<string>();
  private loadingChangeSets = new Set<string>();
  private changeSetDetails = new Map<string, ApprovalRequestDetailDto>();
  private reassignSlotKey: string | null = null;
  private reassignToUserId = "";
  private reassignReason = "";
  private pendingFocus:
    | { kind: "selector"; selector: string }
    | { kind: "approval-index"; index: number }
    | null = null;
  private seq = 0;
  private dayCheck?: number;
  private destroyed = false;
  private hasRendered = false;
  private lastRenderState = {
    busy: false,
    loading: true,
    error: "",
    notice: "",
  };

  private refreshDeferred = false;
  private readonly refreshListener = (): void => this.refresh();

  constructor(options: WorkbenchViewOptions) {
    this.opts = options;
    this.inboxFilter = options.inboxFilter ?? "all";
    this.inboxCategory = options.inboxCategory ?? "all";
    this.element = el("section", {
      cls: "prood-workbench",
      attrs: { "data-workbench-view": options.mode },
    });
    if (typeof window !== "undefined") {
      window.addEventListener("prood:workbench-refresh", this.refreshListener);
      this.dayCheck = window.setInterval(() => {
        if (this.data?.mode !== "my-tasks" || this.loading || document.hidden) return;
        const { timezone, asOfDate } = this.data.myTasks;
        if (formatDateInTimezone(new Date(), timezone) !== asOfDate) this.refresh();
      }, 60_000);
    }
    void this.load();
  }

  updateQueue(panel: HTMLElement): void {
    if (!this.destroyed && panel === this.opts.investmentQueue && this.data) this.render();
  }

  update(next: WorkbenchViewOptions): void {
    const reset =
      next.mode !== this.opts.mode ||
      next.workspaceId !== this.opts.workspaceId;
    const roleChanged =
      !reset &&
      next.mode === "inbox" &&
      next.workspaceRole !== this.opts.workspaceRole;
    this.opts = next;
    if (reset) {
      this.myTasks.destroy();
      this.myTasks = new MyTasksList(() => this.render(), () => this.load(true));
      this.data = null;
      this.loading = true;
      this.error = "";
      this.notice = "";
      this.busy = false;
      this.inboxFilter = next.inboxFilter ?? "all";
      this.inboxCategory = next.inboxCategory ?? "all";
      this.inboxPrefsSeq += 1;
      this.inboxPrefsOpen = false;
      this.inboxPrefsLoading = false;
      this.inboxPrefsSaving = false;
      this.inboxInAppKinds = null;
      this.inboxPrefsError = "";
      this.syncInboxPrefsDismissListeners();
      this.expandedDueChanges.clear();
      this.expandedChangeSets.clear();
      this.loadingChangeSets.clear();
      this.changeSetDetails.clear();
      this.reassignSlotKey = null;
      this.reassignToUserId = "";
      this.reassignReason = "";
      this.pendingFocus = null;
      this.composerState = null;
      this.composerBusy = false;
      void this.load();
      return;
    }
    if (this.refreshDeferred) {
      // The shell reattaches the cached element after update(). Normal navigation
      // calls refresh immediately, while history restoration only calls update.
      // Don't show cached items while checking whether they are still visible.
      this.data = null;
      this.loading = true;
      queueMicrotask(() => { if (this.refreshDeferred) this.refresh(); });
    }
    if (next.mode === "inbox") {
      const nextFilter = next.inboxFilter;
      const nextCategory = next.inboxCategory;
      const filterChanged = Boolean(nextFilter && nextFilter !== this.inboxFilter);
      const categoryChanged = Boolean(
        nextCategory && nextCategory !== this.inboxCategory,
      );
      if (filterChanged || categoryChanged) {
        const previousScope = inboxScope(this.inboxFilter);
        if (filterChanged && nextFilter) this.inboxFilter = nextFilter;
        if (categoryChanged && nextCategory) this.inboxCategory = nextCategory;
        this.inboxPrefsOpen = false;
        this.syncInboxPrefsDismissListeners();
        this.notice = "";
        this.error = "";
        const scope = inboxScope(this.inboxFilter);
        if (
          categoryChanged ||
          scope !== previousScope ||
          this.data?.mode !== "inbox" ||
          scope !== this.data.scope
        ) {
          void this.load();
        } else {
          this.render();
        }
        return;
      }
    }
    if (roleChanged || (this.data?.mode === "home" && this.data.extras !== this.homeExtras())) {
      void this.load(true);
    }
    this.render();
  }

  updateHomeProjects(projects: readonly ProjectDto[], ids: readonly ProjectId[]): void {
    if (this.destroyed || this.opts.mode !== "home") return;
    const previousProjects = this.opts.projects ?? [];
    const previous = this.opts.favoriteProjectIds ?? [];
    if (previous.length === ids.length && ids.every((id, i) => id === previous[i]) &&
        previousProjects.length === projects.length && projects.every((p, i) => p === previousProjects[i])) return;
    this.opts = { ...this.opts, projects, favoriteProjectIds: ids };
    if (this.data?.mode === "home") this.render();
  }

  refresh(): void {
    if (this.destroyed) return;
    if (!this.element.isConnected) {
      this.refreshDeferred = true;
      return;
    }
    void this.load(true);
  }

  destroy(): void {
    this.destroyed = true;
    this.inboxPrefsOpen = false;
    this.syncInboxPrefsDismissListeners();
    this.myTasks.destroy();
    this.composerState = null;
    this.composerBusy = false;
    this.seq += 1;
    if (typeof window !== "undefined") {
      window.clearInterval(this.dayCheck);
      window.removeEventListener("prood:workbench-refresh", this.refreshListener);
    }
    this.element.remove();
  }

  private tr(key: string): string {
    const translated = this.opts.t(key);
    return translated === key ? this.opts.t("error.generic") : translated;
  }

  private alertMessage(result: { messageKey: string }): string {
    return this.tr(result.messageKey);
  }

  private customizing = false;
  private composerBusy = false;
  private composerState: {
    workspaceId: WorkspaceId;
    form: HTMLFormElement;
    titleInput: HTMLInputElement;
    projectSelect: HTMLSelectElement;
    dueInput: HTMLInputElement;
    submitBtn: HTMLButtonElement;
    errEl: HTMLParagraphElement;
    statusEl: HTMLParagraphElement;
    projectSignature: string;
    dueTouched: boolean;
    lastAsOfDate: string;
    idempotencyKey: string | null;
    idempotencySignature: string | null;
  } | null = null;
  private homeExtras() {
    const widgets = personalIds(this.opts, "home").read();
    return ["load", "saved"].filter(id => widgets.includes(id)).join(",");
  }

  private async fetchAllInboxPages(
    base: string,
    initialQs: URLSearchParams,
  ): Promise<ApiResult<InboxListResponse>> {
    const suffix = initialQs.toString() ? `?${initialQs.toString()}` : "";
    const first = await request<InboxListResponse>(`${base}/inbox${suffix}`);
    if (!first.ok || !first.data.hasMore || !first.data.nextCursor) {
      return first;
    }
    const items = [...first.data.items];
    const seenIds = new Set(items.map(item => item.id));
    const seenCursors = new Set<string>();
    let nextCursor: string | null = first.data.nextCursor;
    let hasMore = Boolean(first.data.hasMore);
    const MAX_FOLLOWUP_PAGES = 100;
    for (let page = 0; page < MAX_FOLLOWUP_PAGES && hasMore && nextCursor; page += 1) {
      if (seenCursors.has(nextCursor)) break;
      seenCursors.add(nextCursor);
      const pageQs = new URLSearchParams(initialQs);
      pageQs.set("limit", "100");
      pageQs.set("cursor", nextCursor);
      const next = await request<InboxListResponse>(`${base}/inbox?${pageQs.toString()}`);
      if (!next.ok) return next;
      for (const item of next.data.items) {
        if (!seenIds.has(item.id)) {
          seenIds.add(item.id);
          items.push(item);
        }
      }
      hasMore = Boolean(next.data.hasMore);
      nextCursor = next.data.nextCursor ?? null;
    }
    return {
      ok: true,
      data: {
        ...first.data,
        items,
        hasMore,
        nextCursor,
      },
    };
  }

  private async fetchMode(mode: WorkbenchMode): Promise<ApiResult<ModeData>> {
    const base = `/api/v1/workspaces/${encodeURIComponent(this.opts.workspaceId)}`;
    if (mode === "home") {
      const extras = this.homeExtras();
      const [res, load, current, archived] = await Promise.all([
        request<HomeSummaryResponse>(base + "/home"),
        extras.includes("load") && request<{ totalOpenTasks: number }>(base + "/workload?period=this_week&includeSubtasks=true"),
        extras.includes("saved") && this.fetchAllInboxPages(base, new URLSearchParams()),
        extras.includes("saved") && this.fetchAllInboxPages(base, new URLSearchParams({ archived: "true" })),
      ]);
      return res.ok ? { ok: true, data: { mode, home: res.data, extras,
        load: load && load.ok ? load.data.totalOpenTasks : undefined,
        saved: current && current.ok && archived && archived.ok
          ? [...current.data.items, ...archived.data.items].map(item => item.id) : undefined,
      } } : res;
    }
    if (mode === "my-tasks") {
      const res = await request<MyTasksResponse>(`${base}/my-tasks`);
      return res.ok ? { ok: true, data: { mode, myTasks: res.data } } : res;
    }
    if (mode === "inbox") {
      const scope = inboxScope(this.inboxFilter);
      if (scope !== "approvals") {
        const qs = new URLSearchParams();
        if (scope === "archived") qs.set("archived", "true");
        if (this.inboxCategory !== "all") qs.set("category", this.inboxCategory);
        const res = await this.fetchAllInboxPages(base, qs);
        if (!res.ok) return res;
        if (scope === "saved") {
          const archQs = new URLSearchParams({ archived: "true" });
          if (this.inboxCategory !== "all") archQs.set("category", this.inboxCategory);
          const archived = await this.fetchAllInboxPages(base, archQs);
          if (!archived.ok) return archived;
          res.data.items = [...res.data.items, ...archived.data.items];
        }
        const category = this.inboxCategory;
        return {
          ok: true,
          data: {
            mode, scope, category, inbox: res.data,
            approvalRequests: [], workspaceApprovals: [], workspaceMembers: [],
          },
        };
      }
      const wsQuery = `?workspaceId=${encodeURIComponent(this.opts.workspaceId)}`;
      const isAdmin = this.opts.workspaceRole === "admin";
      const [inboxRes, approvalRes, wsApprovalsRes, membersRes] =
        await Promise.all([
          request<InboxUnreadCountResponse>(`${base}/inbox/unread-count`),
          request<ListApprovalRequestsResponse>(`/api/v1/approval-requests${wsQuery}`),
          isAdmin
            ? request<ListApprovalRequestsResponse>(
                `/api/v1/approval-requests${wsQuery}&scope=workspace`,
              )
            : Promise.resolve(null),
          isAdmin
            ? request<WorkspaceMemberListResponse>(`${base}/members`)
            : Promise.resolve(null),
        ]);
      if (!inboxRes.ok) return inboxRes;
      if (!approvalRes.ok) return approvalRes;
      if (wsApprovalsRes && !wsApprovalsRes.ok) return wsApprovalsRes;
      if (membersRes && !membersRes.ok) return membersRes;
      return {
        ok: true,
        data: {
          mode, scope, category: this.inboxCategory,
          inbox: { ...inboxRes.data, items: [] },
          approvalRequests: approvalRes.data.items,
          workspaceApprovals: wsApprovalsRes?.data.items ?? [],
          workspaceMembers: membersRes?.data.members ?? [],
        },
      };
    }
    const res = await request<TrashListResponse>(`${base}/trash`);
    return res.ok ? { ok: true, data: { mode, trash: res.data } } : res;
  }

  private async load(silent = false): Promise<void> {
    this.refreshDeferred = false;
    const mode = this.opts.mode;
    const workspaceId = this.opts.workspaceId;
    const seq = ++this.seq;
    const prevDataJson = this.data ? JSON.stringify(this.data) : null;
    if (!silent) {
      this.loading = true;
      this.error = "";
      this.render();
    }
    const result = await this.fetchMode(mode);
    if (
      this.destroyed ||
      seq !== this.seq ||
      this.opts.mode !== mode ||
      this.opts.workspaceId !== workspaceId
    ) {
      return;
    }
    this.loading = false;
    if (result.ok) {
      this.data = result.data;
      this.error = "";
      if (this.element.isConnected) {
        if (this.data.mode === "home") {
          this.emitInboxUnread(this.data.home.unreadInboxCount);
          if (this.data.extras !== this.homeExtras()) void this.load(true);
        }
        if (this.data.mode === "inbox") this.emitInboxUnread(this.data.inbox.unreadCount);
      }
    } else {
      this.error = this.alertMessage(result);
    }
    if (
      silent &&
      this.hasRendered &&
      result.ok &&
      this.lastRenderState.busy === this.busy &&
      this.lastRenderState.loading === this.loading &&
      this.lastRenderState.error === this.error &&
      this.lastRenderState.notice === this.notice &&
      prevDataJson === JSON.stringify(result.data)
    ) {
      return;
    }
    this.render();
  }

  private applyRootAttributes(): void {
    this.element.setAttribute("data-workbench-view", this.opts.mode);
    this.element.setAttribute("aria-busy", this.loading ? "true" : "false");
    if (this.data?.mode === "my-tasks") {
      this.element.setAttribute(
        "data-workbench-timezone",
        this.data.myTasks.timezone,
      );
      this.element.setAttribute(
        "data-workbench-asof",
        this.data.myTasks.asOfDate,
      );
    } else {
      this.element.removeAttribute("data-workbench-timezone");
      this.element.removeAttribute("data-workbench-asof");
    }
  }

  private captureFocusedSelector(): string | null {
    if (typeof document === "undefined") return null;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !this.element.contains(active)) {
      return null;
    }
    const attrs = [
      "data-approval-detail",
      "data-change-set-detail",
      "data-approval-review",
      "data-approval-approve",
      "data-approval-return",
      "data-approval-reject",
      "data-approval-card-heading",
      "data-reassign-open",
      "data-reassign-to",
      "data-reassign-reason",
      "data-reassign-submit",
      "data-reassign-cancel",
      "data-inbox-save",
      "data-inbox-follow",
      "data-inbox-read",
      "data-inbox-mark-unread",
      "data-inbox-archive",
      "data-inbox-restore",
      "data-inbox-open",
      "data-home-composer-title",
      "data-home-composer-project",
      "data-home-composer-due",
      "data-home-composer-submit",
      "data-inbox-filter",
      "data-inbox-category",
      "data-inbox-prefs-toggle",
      "data-inbox-prefs-close",
      "data-inbox-prefs-preset",
      "data-inbox-pref-kind",
      "data-inbox-read-all",
      "data-workbench-refresh",
      "data-home-create-task",
      "data-my-action",
      "data-plan-name",
      "data-my-add",
      "data-workbench-kpi",
      "data-workbench-approval-task",
      "data-workbench-notice",
      "data-workbench-error",
      "data-workbench-task",
      "data-workbench-project",
      "data-workbench-inbox-link",
      "data-trash-restore",
      "data-trash-purge",
    ];
    for (const attr of attrs) {
      const val = active.getAttribute(attr);
      if (val !== null) {
        if (val === "") {
          return `[${attr}]`;
        }
        const escaped = val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        return `[${attr}="${escaped}"]`;
      }
    }
    return null;
  }

  private render(): void {
    if (typeof document === "undefined") return;
    const preservedFocusSelector =
      this.pendingFocus === null ? this.captureFocusedSelector() : null;
    this.applyRootAttributes();
    const nodes: Array<Node | null> = [];
    const title = this.opts.t(MODE_TITLE_KEYS[this.opts.mode]);
    const home = this.data?.mode === "home" ? this.data.home : null;
    const summary = this.data?.mode === "my-tasks" ? this.data.myTasks : home;
    const add = home && this.opts.onCreateTask ? () => this.opts.onCreateTask?.(home.asOfDate)
      : this.data?.mode === "my-tasks" && this.opts.onAddMyTask
        ? () => this.opts.onAddMyTask?.(this.myTasks.addDueOn()) : null;
    nodes.push(
      el(
        "div",
        { cls: "prood-workbench-head" },
        el("h1", { cls: "prood-view-title", text: title }),
        summary && el("time", {
          cls: "prood-home-date",
          attrs: {
            datetime: summary.asOfDate,
            title: this.opts.t("workbench.timezone", { timezone: summary.timezone, date: summary.asOfDate }),
          },
          text: new Intl.DateTimeFormat(this.opts.locale, {
            month: "short", day: "numeric", weekday: "short", timeZone: "UTC",
          }).format(new Date(summary.asOfDate)),
        }),
        el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: this.opts.t("workbench.refresh"),
          attrs: { "data-workbench-refresh": true },
          disabled: this.loading,
          on: { click: () => this.refresh() },
        }),
        home && this.opts.onRequests && this.opts.workspaceRole !== "viewer" && el("button", {
          cls: "prood-btn-secondary prood-btn-compact", text: this.opts.t("planning.request"),
          attrs: { "data-home-request": true }, on: { click: this.opts.onRequests },
        }),
        add && el(
          "button",
          {
            cls: "prood-btn-primary prood-btn-compact",
            attrs: { [home ? "data-home-create-task" : "data-my-add"]: true },
            on: { click: add },
          },
          el("span", { attrs: { "aria-hidden": "true" }, text: "+" }),
          this.opts.t("workbench.home.addTask"),
        ),
      ),
    );
    if (this.error) {
      nodes.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", tabindex: "-1", "data-workbench-error": true },
          text: this.error,
        }),
      );
    }
    if (this.notice) {
      nodes.push(
        el("p", {
          cls: "prood-status-banner",
          attrs: { role: "status", tabindex: "-1", "data-workbench-notice": true },
          text: this.notice,
        }),
      );
    }
    if (this.data && this.data.mode === this.opts.mode) {
      nodes.push(...this.renderData(this.data));
    } else if (this.loading) {
      nodes.push(
        el("p", {
          cls: "prood-count",
          text: this.opts.t("auth.loading"),
        }),
      );
    } else {
      nodes.push(
        el("button", {
          type: "button",
          cls: "prood-btn-secondary",
          text: this.opts.t("workbench.retry"),
          attrs: { "data-workbench-retry": true },
          on: { click: () => this.refresh() },
        }),
      );
    }
    this.hasRendered = true;
    this.lastRenderState = {
      busy: this.busy,
      loading: this.loading,
      error: this.error,
      notice: this.notice,
    };
    this.element.replaceChildren(...nodes.filter((node): node is Node => node !== null));
    if (this.opts.mode === "inbox" && typeof location !== "undefined" && location.hash.startsWith("#notice-")) {
      const source = document.getElementById(location.hash.slice(1));
      if (source && this.element.contains(source)) source.scrollIntoView?.({ block: "nearest" });
    }
    if (this.pendingFocus !== null) {
      this.applyPendingFocus();
    } else if (preservedFocusSelector !== null) {
      const target =
        this.element.querySelector<HTMLElement>(preservedFocusSelector);
      if (target && !(target instanceof HTMLButtonElement && target.disabled)) {
        target.focus({ preventScroll: true });
      }
    }
  }

  private applyPendingFocus(): void {
    const pending = this.pendingFocus;
    if (!pending) return;
    this.pendingFocus = null;
    if (pending.kind === "selector") {
      const target = this.element.querySelector<HTMLElement>(pending.selector);
      target?.focus();
      return;
    }
    const cards = this.element.querySelectorAll<HTMLLIElement>(
      "[data-inbox-approval-requests] li[data-approval-request-id]",
    );
    if (cards.length > 0) {
      const clamped = Math.min(Math.max(pending.index, 0), cards.length - 1);
      const card = cards[clamped];
      const focusable =
        card?.querySelector<HTMLElement>(
          "button:not([disabled]), [tabindex='-1']",
        ) ?? null;
      focusable?.focus();
      return;
    }
    const notice = this.element.querySelector<HTMLElement>(
      "[data-workbench-notice]",
    );
    if (notice) {
      notice.focus();
      return;
    }
    const filterBtn = this.element.querySelector<HTMLElement>(
      "[data-inbox-filter]",
    );
    filterBtn?.focus();
  }

  private emitInboxUnread(count: number): void {
    if (typeof window === "undefined" || typeof CustomEvent !== "function") return;
    window.dispatchEvent(new CustomEvent("prood:inbox-unread", {
      detail: { count, workspaceId: this.opts.workspaceId },
    }));
  }

  private signalInboxChange(workspaceId: WorkspaceId, count: number): void {
    if (!this.destroyed && workspaceId === this.opts.workspaceId) this.emitInboxUnread(count);
    // Never publish a count, notification content or recipient across tabs.
    // Receiving tabs re-check their own session and visibility on the server.
    try {
      window.localStorage.setItem("prood:inbox-changed:" + workspaceId, `${Date.now()}-${Math.random()}`);
    } catch {
      // Storage can be disabled. The current view and SSE still work.
    }
  }

  private renderData(data: ModeData): Array<Node | null> {
    if (data.mode === "home") {
      return [this.opts.investmentQueue ?? null, ...this.renderHome(data.home)];
    }
    if (data.mode === "my-tasks") {
      return this.myTasks.render(this.opts, data.myTasks);
    }
    if (data.mode === "inbox") {
      const rows = this.renderInbox(data);
      if (this.inboxFilter === "all" || this.inboxFilter === "approvals") {
        rows.splice(1,0,this.opts.investmentQueue ?? null);
      }
      return rows;
    }
    return this.renderTrash(data.trash);
  }

  private section(
    title: string,
    children: Array<Node | null>,
    emptyText: string,
    extraCls?: string,
    countOverride?: number,
  ): HTMLElement {
    const present = children.filter((child): child is Node => child !== null);
    const isEmpty = present.length === 0;
    const sectionCls = [
      "prood-workbench-section",
      isEmpty ? "is-empty" : "",
      extraCls ?? "",
    ]
      .filter(Boolean)
      .join(" ");
    return el(
      "section",
      { cls: sectionCls },
      el(
        "div",
        { cls: "prood-workbench-section-head" },
        el("h2", { cls: "prood-view-subtitle", text: title }),
        el("span", {
          cls: "prood-section-count",
          text: String(countOverride ?? present.length),
        }),
      ),
      el(
        "div",
        { cls: "prood-workbench-section-body" },
        ...(present.length > 0
          ? present
          : [el("p", { cls: "prood-count prood-workbench-empty", text: emptyText })]),
      ),
    );
  }

  private showApprovalRows = true;
  private homeMetric(
    key: "overdue" | "today" | "approvals" | "unread",
    label: string,
    count: number | null,
    hasLocalApprovals = false,
  ): HTMLElement {
    // Task approvals on Home and delegated workflow requests in Inbox are
    // different sets. Keep this metric anchored to the exact rows it counts.
    const navigate = key === "approvals"
      ? (count !== null && count > 0) || hasLocalApprovals ? () => {
          if (!this.showApprovalRows) {
            const preview = this.element.querySelector<HTMLDetailsElement>("[data-approval-preview]");
            if (preview) preview.open = true;
          }
          const section = this.element.querySelector<HTMLElement>("[data-home-pending]") ??
            this.opts.investmentQueue?.querySelector<HTMLElement>("[data-investment-notice]");
          section?.focus({ preventScroll: true });
          section?.scrollIntoView?.({ block: "nearest" });
        } : count === 0 && this.opts.onNavigate
          ? () => this.opts.onNavigate?.("inbox", "approvals")
          : null
      : this.opts.onNavigate
        ? () => this.opts.onNavigate?.(key === "unread" ? "inbox" : "my-tasks", key)
        : null;
    return el(
      navigate ? "button" : "div",
      {
        cls: navigate ? "prood-home-kpi prood-home-kpi--interactive" : "prood-home-kpi",
        attrs: {
          "data-workbench-kpi": key,
          "data-workbench-inbox-link": key === "unread",
        },
        ...(navigate ? { on: { click: navigate } } : {}),
      },
      el("span", { cls: "prood-home-kpi-label", text: label }),
      el("span", {
        cls: "prood-home-kpi-value" + (key === "overdue" && count ? " is-danger" : ""),
        text: count === null ? "—" : String(count),
      }),
    );
  }

  private approvalBadge(
    status: TaskApprovalStatus | null | undefined,
  ): HTMLElement | null {
    if (!status || status === "cancelled") return null;
    return el("span", {
      cls: `prood-approval-badge is-${status}`,
      attrs: { "data-approval-badge": status },
      text: this.opts.t(`approval.badge.${status}`),
    });
  }

  private taskButton(
    task: TaskDto,
    home?: { projectName: string | undefined; today: string },
  ): HTMLElement {
    return el(
      "button",
      {
        cls: "prood-workbench-task",
        attrs: {
          "data-workbench-task": task.id,
          "aria-label": this.opts.t("workbench.openTask", { title: task.title }),
        },
        on: { click: () => this.opts.onOpenTask(task.id) },
      },
      el("span", {
        cls: "prood-status-dot",
        attrs: { "aria-hidden": "true" },
      }),
      task.issueKey
        ? el("code", { cls: "prood-key-badge", text: task.issueKey })
        : null,
      el("span", { cls: "prood-workbench-task-title", text: task.title }),
      home?.projectName && el("span", {
        cls: "prood-home-project-name",
        attrs: { title: home.projectName },
        text: home.projectName,
      }),
      task.dueOn && task.dueOn !== home?.today
        ? el("span", {
            cls: "prood-workbench-meta",
            text: this.opts.t("workbench.dueOn", { date: task.dueOn }),
          })
        : null,
      this.approvalBadge(task.approvalStatus),
    );
  }

  private formatAgendaTime(iso: string | null | undefined, timezone: string): string {
    if (!iso) return "";
    try {
      const date = new Date(iso);
      if (Number.isNaN(date.getTime())) return "";
      return new Intl.DateTimeFormat(this.opts.locale, {
        hour: "2-digit",
        minute: "2-digit",
        hour12: false,
        timeZone: timezone,
      }).format(date);
    } catch {
      return "";
    }
  }

  private renderHomeComposer(
    home: HomeSummaryResponse,
    writableProjects: ProjectDto[],
  ): HTMLElement | null {
    if (!this.opts.onCreateTask || writableProjects.length === 0) return null;
    const { t } = this.opts;
    const workspaceId = home.workspaceId;
    const projectSignature = writableProjects
      .map(p => `${p.id}:${p.name}`)
      .join("\u0000");

    if (!this.composerState || this.composerState.workspaceId !== workspaceId) {
      const titleInput = el("input", {
        type: "text",
        cls: "prood-input prood-home-composer-title",
        attrs: {
          "data-home-composer-title": true,
          placeholder: t("workbench.home.composerPlaceholder"),
          "aria-label": t("workbench.home.composerPlaceholder"),
          maxlength: "500",
        },
      }) as HTMLInputElement;
      const projectSelect = el("select", {
        cls: "prood-input prood-home-composer-project",
        attrs: {
          "data-home-composer-project": true,
          "aria-label": t("workbench.home.composerProject"),
        },
      }) as HTMLSelectElement;
      const dueInput = el("input", {
        type: "date",
        cls: "prood-input prood-home-composer-due",
        attrs: {
          "data-home-composer-due": true,
          "aria-label": t("workbench.home.composerDue"),
        },
      }) as HTMLInputElement;
      dueInput.value = home.asOfDate;
      const submitBtn = el("button", {
        type: "submit",
        cls: "prood-btn-primary prood-btn-compact prood-home-composer-submit",
        text: t("workbench.home.composerAdd"),
        attrs: { "data-home-composer-submit": true },
      }) as HTMLButtonElement;
      const errEl = el("p", {
        cls: "prood-auth-feedback prood-home-composer-msg",
        attrs: { role: "alert", hidden: true },
      }) as HTMLParagraphElement;
      const statusEl = el("p", {
        cls: "prood-notice prood-home-composer-msg",
        attrs: { role: "status", "data-home-composer-status": true, hidden: true },
      }) as HTMLParagraphElement;

      let composing = false;
      const form = el(
        "form",
        {
          cls: "prood-home-composer",
          attrs: { "data-home-composer": true },
        },
        el("div", { cls: "prood-home-composer-row" }, titleInput, projectSelect, dueInput, submitBtn),
        errEl,
        statusEl,
      ) as HTMLFormElement;

      const state = {
        workspaceId,
        form,
        titleInput,
        projectSelect,
        dueInput,
        submitBtn,
        errEl,
        statusEl,
        projectSignature: "",
        dueTouched: false,
        lastAsOfDate: home.asOfDate,
        idempotencyKey: null as string | null,
        idempotencySignature: null as string | null,
      };

      const syncDisabled = (busy: boolean) => {
        titleInput.disabled = busy;
        projectSelect.disabled = busy;
        dueInput.disabled = busy;
        submitBtn.disabled = busy;
      };

      form.addEventListener("compositionstart", () => { composing = true; });
      form.addEventListener("compositionend", () => { composing = false; });
      form.addEventListener("keydown", (ev: KeyboardEvent) => {
        // Keep typing inside the composer isolated from global single-key workspace shortcuts.
        ev.stopPropagation();
        if (composing || ev.isComposing || ev.keyCode === 229) {
          if (ev.key === "Enter") ev.preventDefault();
        }
      });
      const markDueTouched = () => {
        state.dueTouched = true;
      };
      dueInput.addEventListener("input", markDueTouched);
      dueInput.addEventListener("change", markDueTouched);

      form.addEventListener("submit", (ev: Event) => {
        ev.preventDefault();
        if (composing || this.composerBusy) return;
        const title = titleInput.value.trim();
        const projectId = projectSelect.value;
        const dueOn = dueInput.value || null;
        if (!title || !projectId) return;
        const signature = JSON.stringify([projectId, title, dueOn, this.opts.userId ?? null]);
        if (state.idempotencySignature !== signature || !state.idempotencyKey) {
          state.idempotencyKey = this.opts.newOperationKey?.() ?? (
            typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
              ? crypto.randomUUID()
              : `${Date.now()}-${Math.random().toString(36).slice(2)}`);
          state.idempotencySignature = signature;
        }
        const reqKey = state.idempotencyKey;
        this.composerBusy = true;
        syncDisabled(true);
        errEl.hidden = true;
        statusEl.hidden = true;
        void (async () => {
          const res = await request<TaskResponse>(
            `/api/v1/projects/${encodeURIComponent(projectId)}/tasks`,
            "POST",
            {
              title,
              dueOn,
              idempotencyKey: reqKey,
              ...(this.opts.userId ? { assigneeId: this.opts.userId } : {}),
            },
          );
          if (!res.ok && (res.code === "REPLAY_EXPIRED" || res.code === "REPLAY_INVALIDATED")) {
            await this.opts.refreshReplayPolicy?.(res.code);
            state.idempotencyKey = null;
          }
          if (
            this.destroyed ||
            this.opts.workspaceId !== workspaceId ||
            this.composerState !== state
          ) {
            return;
          }
          this.composerBusy = false;
          syncDisabled(false);
          if (!res.ok) {
            errEl.textContent = this.alertMessage(res);
            errEl.hidden = false;
            return;
          }
          state.idempotencyKey = null;
          state.idempotencySignature = null;
          state.dueTouched = false;
          titleInput.value = "";
          statusEl.textContent = this.opts.t("workbench.home.composerCreated", { title });
          statusEl.hidden = false;
          titleInput.focus();
          void this.load(true);
        })();
      });

      this.composerState = state;
    }

    const st = this.composerState;
    if (st.projectSignature !== projectSignature) {
      const prev = st.projectSelect.value;
      st.projectSelect.replaceChildren(
        ...writableProjects.map(p => el("option", { text: p.name, attrs: { value: p.id } })),
      );
      st.projectSelect.value = writableProjects.some(p => p.id === prev)
        ? prev
        : writableProjects[0]!.id;
      st.projectSignature = projectSignature;
    }
    if (!st.dueTouched && st.lastAsOfDate !== home.asOfDate) {
      st.dueInput.value = home.asOfDate;
      st.lastAsOfDate = home.asOfDate;
    }
    st.titleInput.disabled = this.composerBusy;
    st.projectSelect.disabled = this.composerBusy;
    st.dueInput.disabled = this.composerBusy;
    st.submitBtn.disabled = this.composerBusy;
    return st.form;
  }

  private renderHomeAgendaCard(
    home: HomeSummaryResponse,
    projects: Map<ProjectId, ProjectDto>,
    showEmpty: boolean,
  ): HTMLElement | null {
    const { t } = this.opts;
    const agenda: HomeAgendaItemDto[] = home.todayAgenda ?? [];
    if (!agenda.length && !showEmpty) return null;
    const rows = agenda.map(item => {
      const kindLabel = item.kind === "approval_due"
        ? t("workbench.home.agendaApprovalDue")
        : item.kind === "task_start"
          ? t("workbench.home.agendaStart")
          : t("workbench.home.agendaDue");
      const timeText = item.kind === "approval_due"
        ? this.formatAgendaTime(item.dueAt, home.timezone)
        : "";
      const projectName = projects.get(item.projectId)?.name;
      const ariaParts = [
        timeText ? `${kindLabel} ${timeText}` : kindLabel,
        item.title,
        projectName ?? "",
      ].filter(Boolean);
      return el("button", {
        type: "button",
        cls: "prood-workbench-task prood-home-agenda-row",
        attrs: {
          "data-home-agenda-item": item.id,
          "data-agenda-kind": item.kind,
          "aria-label": ariaParts.join(" · "),
        },
        on: { click: () => this.opts.onOpenTask(item.taskId) },
      },
        el("span", { cls: `prood-home-agenda-badge is-${item.kind}`, text: timeText ? `${kindLabel} ${timeText}` : kindLabel }),
        el("span", { cls: "prood-workbench-task-title", text: item.title }),
        projectName ? el("span", { cls: "prood-home-project-name", text: projectName }) : null,
      );
    });
    const card = this.section(t("workbench.home.agenda"), rows, showEmpty ? t("home.empty") : "", "prood-home-agenda");
    card.dataset.homeAgenda = "";
    return card;
  }

  private renderHomeWaitingCard(
    home: HomeSummaryResponse,
    projects: Map<ProjectId, ProjectDto>,
    showEmpty: boolean,
  ): HTMLElement | null {
    const { t } = this.opts;
    const waiting = home.myDelegatedTasks ?? [];
    const total = home.myDelegatedCount ?? waiting.length;
    if (!waiting.length && !showEmpty) return null;
    const rows: Array<Node | null> = waiting.map(task => {
      const overdue = Boolean(task.dueOn && task.dueOn < home.asOfDate);
      const assigneeName = task.assigneeDisplayName ?? task.assigneeId ?? "";
      const projectName = projects.get(task.effectiveProjectId)?.name;
      return el("button", {
        type: "button",
        cls: "prood-workbench-task prood-home-waiting-row",
        attrs: {
          "data-home-waiting-task": task.id,
          "aria-label": t("workbench.openTask", { title: task.title }),
        },
        on: { click: () => this.opts.onOpenTask(task.id) },
      },
        el("span", { cls: "prood-workbench-task-title", text: task.title }),
        assigneeName ? el("span", { cls: "prood-badge prood-home-waiting-assignee", text: t("workbench.home.waitingAssignee", { name: assigneeName }) }) : null,
        projectName ? el("span", { cls: "prood-home-project-name", text: projectName }) : null,
        task.dueOn ? el("time", {
          cls: "prood-home-date" + (overdue ? " is-overdue" : ""),
          attrs: { datetime: task.dueOn },
          text: task.dueOn,
        }) : null,
      );
    });
    if (total > waiting.length) {
      rows.push(el("p", {
        cls: "prood-count prood-home-waiting-more",
        text: t("workbench.home.waitingMore", { count: total - waiting.length }),
      }));
    }
    const card = this.section(t("workbench.home.waiting"), rows, showEmpty ? t("home.empty") : "", "prood-home-waiting", total);
    card.dataset.homeWaiting = "";
    return card;
  }

  private renderHome(home: HomeSummaryResponse): Array<Node | null> {
    const { t } = this.opts;
    // Use the workspace date supplied by the server, never the browser's local day.
    const today = home.myTasksDueSoon.filter(task => task.dueOn === home.asOfDate);
    const upcoming = home.myTasksDueSoon.filter(task => task.dueOn !== home.asOfDate);
    const projects = new Map(
      (this.opts.projects ?? home.recentProjects)
        .filter(p => p.workspaceId === home.workspaceId && !p.archivedAt && !p.deletedAt)
        .map(p => [p.id, p]),
    );
    const favorites = (this.opts.favoriteProjectIds ?? [])
      .map(id => projects.get(id))
      .filter((p): p is ProjectDto => p !== undefined);
    const shownProjects = favorites.length ? favorites : [...projects.values()].slice(0, 5);
    const writableProjects = [...projects.values()].filter(
      p => canWriteProjectTasks(p.myRole ?? null),
    );
    const progressByProject = new Map<ProjectId, HomeProjectProgressDto>(
      (home.projectProgress ?? []).map(p => [p.projectId, p]),
    );
    const tasks = (title: string, entries: TaskDto[]) => {
      if (!entries.length) return null;
      const rows = [...entries]
        .sort((a, b) => compareNullableDate(a.dueOn, b.dueOn))
        .map(task => this.taskButton(task, {
          projectName: projects.get(task.effectiveProjectId)?.name,
          today: home.asOfDate,
        }));
      return this.section(title, rows, "");
    };
    const approvals = (title: string, entries: TaskApprovalDto[]) =>
      entries.length ? this.section(title, entries.map(a => this.approvalCard(a)), "") : null;
    const pendingTitle = t(home.pendingApprovalsForMe.some(entry => !entry.approverUserId)
      ? "workbench.home.pendingWithUnassigned" : "workbench.home.pendingForMe");
    const pending = approvals(pendingTitle, home.pendingApprovalsForMe);
    if (pending) {
      pending.dataset.homePending = "";
      pending.tabIndex = -1;
      pending.setAttribute("aria-label", pendingTitle);
    }
    const hasTasks = home.myOverdueTasks.length || home.myTasksDueSoon.length;
    const { panel, order, standard } = homeSettings(this.opts, this.customizing, open => { this.customizing = open; }, () => {
      this.customizing = true;
      this.render();
      if (this.data?.mode === "home" && this.data.extras !== this.homeExtras()) void this.load(true);
    });
    const settings = this.opts.userId ? panel : null;
    this.showApprovalRows = order.includes("approvals");
    const pendingState = this.opts.investmentQueue?.dataset.pending;
    const unknown = pendingState === "loading" || pendingState === "error";
    const investmentCount = unknown ? 0 : Number(pendingState ?? 0);
    const combined = this.homeMetric("approvals",unknown || investmentCount ? t("wf.attention") : pendingTitle,
      unknown ? null : home.pendingApprovalsForMe.length + investmentCount,
      home.pendingApprovalsForMe.length > 0);
    if (unknown || investmentCount) combined.append(el("small",{
      text:t("wf.taskApprovals") + " " + home.pendingApprovalsForMe.length + " · " + t("inv.workflow") + " " +
        (unknown ? "—" : investmentCount),
    }));
    const metrics = el("div", { cls: "prood-home-kpis" },
      this.homeMetric("overdue", t("workbench.home.overdue"), home.myOverdueTasks.length),
      this.homeMetric("today", t("workbench.home.today"), today.length),
      combined,
      this.homeMetric("unread", t("workbench.home.unread"), home.unreadInboxCount));
    const emptyTasks = el(
      "div",
      { cls: "prood-empty-state", attrs: { "data-home-empty-tasks": true } },
      el("p", { cls: "prood-workbench-empty-desc", text: t("workbench.home.emptyTasksDesc") }),
      el(
        "div",
        { cls: "prood-empty-actions" },
        this.opts.onCreateTask
          ? el("button", {
              type: "button",
              cls: "prood-btn-primary prood-btn-compact",
              attrs: { "data-home-empty-create-task": true },
              text: `+ ${t("workbench.home.createTask")}`,
              on: { click: () => this.opts.onCreateTask?.(home.asOfDate, "home") },
            })
          : null,
        this.opts.onNavigate
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-home-open-my-tasks": true },
              text: t("workbench.home.openMyTasks"),
              on: { click: () => this.opts.onNavigate?.("my-tasks") },
            })
          : null,
      ),
    );
    const mine = hasTasks
      ? el("div", { cls: "prood-home-column", attrs: { "data-home-tasks": true } },
          tasks(t("workbench.home.todayTasks"), today),
          tasks(t("workbench.home.overdue"), home.myOverdueTasks),
          tasks(t("workbench.home.upcoming"), upcoming))
      : el("div", { cls: "prood-home-column" },
          el(
            "section",
            { cls: "prood-workbench-section is-empty prood-home-empty-card" },
            el(
              "div",
              { cls: "prood-workbench-section-head" },
              el("h2", { cls: "prood-view-subtitle", text: t("workbench.home.emptyTasksTitle") }),
              el("span", { cls: "prood-section-count", text: "0" }),
            ),
            el("div", { cls: "prood-workbench-section-body" }, emptyTasks),
          ));
    const composer = this.renderHomeComposer(home, writableProjects);
    const agendaCard = this.renderHomeAgendaCard(home, projects, !standard);
    const waitingCard = this.renderHomeWaitingCard(home, projects, !standard);
    const projectCard = this.section(t(favorites.length ? "workbench.home.favorites" : "workbench.home.projects"),
      shownProjects.map(project => this.projectRow(project, progressByProject.get(project.id))), t("workbench.home.noProjects"), "prood-home-projects");
    const requested = approvals(t("workbench.home.myRequests"), home.myRequestedApprovals);
    if (standard) {
      return [
        settings,
        this.opts.pinnedPortfolio ?? null,
        metrics,
        composer,
        el("div", { cls: "prood-home-content" },
          el("div", { cls: "prood-home-column" }, agendaCard, mine),
          el("div", { cls: "prood-home-column", attrs: { "data-home-overview": true } },
            projectCard, waitingCard, pending, requested)),
      ];
    }

    const data = this.data?.mode === "home" ? this.data : null;
    const bookmarks = new Set(personalIds(this.opts, "inbox-saved").read());
    const saved = data?.saved?.filter(id => bookmarks.has(id)).length;
    const searches = personalList<{ name: string }>(this.opts, "search", v => typeof v?.name === "string").read();
    const shortcut = (label: string, click: () => void, count?: number) => el("button", {
      cls: "prood-btn-secondary", text: label + (count === undefined ? "" : " · " + count), on: { click },
    });
    const cards: Record<string, Node | null> = {
      metrics: this.showApprovalRows || !pending ? metrics : el("div", {}, metrics,
        el("details", { attrs: { "data-approval-preview": true } }, el("summary", { text: pendingTitle }), pending)),
      agenda: agendaCard,
      waiting: waitingCard,
      projects: projectCard,
      tasks: mine ?? this.section(t("home.widget.tasks"), [], t("home.empty")),
      approvals: pending || requested ? el("div", { cls: "prood-home-column" }, pending, requested)
        : this.section(t("home.widget.approvals"), [], t("home.empty")),
      search: this.section(t("home.widget.search"), searches.map(s => shortcut(s.name,
        () => this.opts.onSavedSearch?.(s.name))), t("home.empty")),
      saved: shortcut(t("home.widget.saved"), () => this.opts.onBookmarks?.(), saved),
      completedWeek: el("button", { cls: "prood-week-card",
        on: { click: () => this.opts.onNavigate?.("my-tasks", "completedWeek") },
      }, el("span", { cls: "prood-check is-completed", attrs: { "aria-hidden": "true" } }),
      el("span", { text: t("home.widget.completedWeek") }),
      el("strong", { text: String(home.myCompletedThisWeek ?? "—") }),
      el("span", { text: "›", attrs: { "aria-hidden": "true" } })),
      load: shortcut(t("home.widget.load"), () => this.opts.onWorkload?.(), data?.load),
    };
    return [settings, this.opts.pinnedPortfolio ?? null, composer, ...order.map(id => el("div", { cls: "prood-home-widget", attrs: { "data-widget": id } }, cards[id]))];
  }

  private approvalCard(approval: TaskApprovalDto): HTMLElement {
    return el(
      "article",
      {
        cls: "prood-workbench-approval",
        attrs: { "data-workbench-approval": approval.id },
      },
      el(
        "div",
        { cls: "prood-workbench-approval-head" },
        el("span", {
          cls: `prood-approval-badge is-${approval.status}`,
          attrs: { "data-approval-badge": approval.status },
          text: this.opts.t(`approval.status.${approval.status}`),
        }),
        el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: this.opts.t("workbench.approval.openTask"),
          attrs: {
            "data-workbench-approval-task": approval.taskId,
            title: approval.taskId,
          },
          on: { click: () => this.opts.onOpenTask(approval.taskId) },
        }),
      ),
      el("p", {
        cls: "prood-count",
        text: this.opts.t("workbench.approval.requestedBy", {
          name: approval.requestedByDisplayName ?? approval.requestedBy,
        }),
      }),
      el("p", {
        cls: "prood-count",
        text: approval.approverUserId
          ? this.opts.t("workbench.approval.approver", {
              name:
                approval.approverDisplayName ?? approval.approverUserId,
            })
          : this.opts.t("workbench.approval.anyApprover"),
      }),
      approval.requestNote
        ? el("p", {
            cls: "prood-workbench-note",
            text: approval.requestNote,
          })
        : null,
    );
  }

  private projectRow(
    project: ProjectDto,
    progress?: HomeProjectProgressDto,
  ): HTMLElement {
    const { t } = this.opts;
    const progressNode = progress
      ? el("span", {
          cls: "prood-home-project-progress-wrap",
          attrs: { "data-project-progress": project.id },
        },
          el("progress", {
            cls: "prood-home-project-progress",
            attrs: {
              max: "100",
              value: String(progress.completionPercent),
              "aria-label": t("workbench.home.projectProgress", {
                name: project.name,
                completed: progress.completedTasks,
                total: progress.totalTasks,
                percent: progress.completionPercent,
              }),
            },
          }),
          el("span", {
            cls: "prood-home-project-progress-label",
            text: `${progress.completedTasks}/${progress.totalTasks} (${progress.completionPercent}%)`,
          }),
          progress.overdueTasks > 0
            ? el("span", {
                cls: "prood-home-project-overdue",
                text: t("workbench.home.projectOverdue", { count: progress.overdueTasks }),
              })
            : null,
        )
      : null;
    const content: Array<Node | null> = [
      project.color
        ? el("span", {
            cls: "prood-project-color-dot",
            attrs: {
              "data-project-color": project.color,
              "aria-hidden": "true",
            },
          })
        : el("span", {
            cls: "prood-status-dot",
            attrs: { "aria-hidden": "true" },
          }),
      el("span", { cls: "prood-workbench-task-title", text: project.name }),
      progressNode,
      project.projectStatus
        ? el("span", {
            cls: "prood-project-status-badge",
            attrs: { "data-project-status": project.projectStatus },
            text: this.opts.t(`project.status.${project.projectStatus}`),
          })
        : null,
      project.myRole
        ? el("span", {
            cls: "prood-badge",
            text: this.opts.t(`role.${project.myRole}`),
          })
        : null,
    ];
    if (this.opts.onOpenProject) {
      const openLabel = this.opts.t("workbench.openProject", {
        name: project.name,
      });
      const progressLabel = progress
        ? this.opts.t("workbench.home.projectProgress", {
            name: project.name,
            completed: progress.completedTasks,
            total: progress.totalTasks,
            percent: progress.completionPercent,
          })
        : "";
      return el(
        "button",
        {
          cls: "prood-workbench-task prood-workbench-project-row",
          attrs: {
            "data-workbench-project": project.id,
            title: project.name,
            "aria-label": progressLabel ? `${openLabel} · ${progressLabel}` : openLabel,
          },
          on: { click: () => this.opts.onOpenProject?.(project.id) },
        },
        ...content,
      );
    }
    return el("div", { cls: "prood-workbench-task prood-workbench-project-row" }, ...content);
  }

  private selectInboxFilter(
    filter: InboxFilter,
    fromRoute = false,
    forceReload = false,
  ): void {
    if (!fromRoute && (this.busy || this.inboxFilter === filter)) return;
    const previousScope = inboxScope(this.inboxFilter);
    this.inboxFilter = filter;
    this.inboxPrefsOpen = false;
    this.syncInboxPrefsDismissListeners();
    this.notice = "";
    this.error = "";
    if (!fromRoute) this.opts.onInboxFilterChange?.(filter);
    const scope = inboxScope(filter);
    if (
      forceReload ||
      scope !== previousScope ||
      this.data?.mode !== "inbox" ||
      scope !== this.data.scope
    ) {
      // Changing scope supersedes in-flight requests, including a pending archive.
      void this.load();
    } else {
      this.render();
    }
  }

  private selectInboxCategory(category: InboxCategoryFilter, fromRoute = false): void {
    if (!fromRoute && (this.busy || this.inboxCategory === category)) return;
    this.inboxCategory = category;
    this.inboxPrefsOpen = false;
    this.syncInboxPrefsDismissListeners();
    this.notice = "";
    this.error = "";
    if (!fromRoute) this.opts.onInboxCategoryChange?.(category);
    void this.load();
  }

  private async toggleInboxPrefs(): Promise<void> {
    this.inboxPrefsOpen = !this.inboxPrefsOpen;
    this.inboxPrefsError = "";
    this.syncInboxPrefsDismissListeners();
    if (this.inboxPrefsOpen) {
      this.pendingFocus = {
        kind: "selector",
        selector: this.inboxInAppKinds
          ? '[data-inbox-prefs-preset="all"]'
          : "[data-inbox-prefs-close]",
      };
    } else {
      this.pendingFocus = {
        kind: "selector",
        selector: "[data-inbox-prefs-toggle]",
      };
    }
    this.render();
    if (this.inboxPrefsOpen && !this.inboxInAppKinds && !this.inboxPrefsLoading) {
      const workspaceId = this.opts.workspaceId;
      const seq = ++this.inboxPrefsSeq;
      this.inboxPrefsLoading = true;
      this.render();
      const base = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}`;
      const res = await request<NotificationPreferencesResponse>(
        `${base}/notifications/preferences`,
      );
      if (
        this.destroyed ||
        this.opts.workspaceId !== workspaceId ||
        seq !== this.inboxPrefsSeq
      ) {
        return;
      }
      this.inboxPrefsLoading = false;
      if (res.ok) {
        this.inboxPreferencesVersion = res.data.preferences.updatedAt;
      this.inboxInAppKinds = { ...res.data.preferences.inAppKinds };
        if (this.inboxPrefsOpen) {
          this.pendingFocus = {
            kind: "selector",
            selector: '[data-inbox-prefs-preset="all"]',
          };
        }
      } else {
        this.inboxPrefsError = this.alertMessage(res);
      }
      this.render();
    }
  }

  private async saveInboxInAppKinds(next: InAppNotificationKindsConfig): Promise<void> {
    if (this.inboxPrefsSaving) return;
    const restoreSelector = this.captureFocusedSelector();
    const workspaceId = this.opts.workspaceId;
    const seq = ++this.inboxPrefsSeq;
    this.inboxPrefsSaving = true;
    this.inboxPrefsError = "";
    const prev = this.inboxInAppKinds;
    this.inboxInAppKinds = { ...next };
    this.render();
    const base = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}`;
    const patch: Partial<InAppNotificationKindsConfig> = {};
    if (prev) {
      for (const key of Object.keys(next) as Array<keyof InAppNotificationKindsConfig>) {
        if (prev[key] !== next[key]) {
          patch[key] = next[key];
        }
      }
    }
    const payload = prev ? (Object.keys(patch).length > 0 ? patch : next) : next;
    const res = await request<NotificationPreferencesResponse>(
      `${base}/notifications/preferences`,
      "PATCH",
      { inAppKinds: payload, expectedUpdatedAt: this.inboxPreferencesVersion },
    );
    if (
      this.destroyed ||
      this.opts.workspaceId !== workspaceId ||
      seq !== this.inboxPrefsSeq
    ) {
      return;
    }
    this.inboxPrefsSaving = false;
    if (res.ok) {
      this.inboxPreferencesVersion = res.data.preferences.updatedAt;
      this.inboxInAppKinds = { ...res.data.preferences.inAppKinds };
      this.notice = this.opts.t("workbench.inbox.prefsSaved");
    } else {
      this.inboxInAppKinds = prev;
      this.inboxPrefsError = this.alertMessage(res);
    }
    if (restoreSelector && this.inboxPrefsOpen) {
      this.pendingFocus = { kind: "selector", selector: restoreSelector };
    }
    this.render();
  }

  private applyInboxPrefsPreset(preset: "all" | "directed_due" | "directed_only"): void {
    const base: InAppNotificationKindsConfig = {
      mention: true,
      comment: preset === "all",
      approval_requested: true,
      approval_decided: true,
      task_assigned: true,
      due_changed: preset === "all",
      task_completed: preset === "all",
      status_changed: preset === "all",
      due_soon: preset !== "directed_only",
      project_message: preset === "all",
    };
    void this.saveInboxInAppKinds(base);
  }

  private renderInboxPrefsPopover(): HTMLElement {
    const { t } = this.opts;
    const kinds = this.inboxInAppKinds;
    const kindRow = (kind: InboxItemKind) => {
      const checked = kinds ? kinds[kind] : true;
      return el(
        "label",
        { cls: "prood-inbox-prefs-item" },
        el("input", {
          type: "checkbox",
          disabled: this.inboxPrefsSaving || !kinds,
          attrs: {
            "data-inbox-pref-kind": kind,
            ...(checked ? { checked: true } : {}),
          },
          on: {
            change: (ev) => {
              if (!this.inboxInAppKinds) return;
              const target = ev.currentTarget as HTMLInputElement;
              void this.saveInboxInAppKinds({
                ...this.inboxInAppKinds,
                [kind]: target.checked,
              });
            },
          },
        }),
        el("span", { text: t(INBOX_KIND_KEYS[kind]) }),
      );
    };
    return el(
      "div",
      {
        cls: "prood-inbox-prefs-popover",
        attrs: {
          role: "dialog",
          "aria-label": t("workbench.inbox.prefsTitle"),
          "data-inbox-notification-prefs": true,
        },
      },
      el(
        "div",
        { cls: "prood-inbox-prefs-head" },
        el("strong", { text: t("workbench.inbox.prefsTitle") }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: { "data-inbox-prefs-close": true },
          text: t("workbench.inbox.prefsClose"),
          on: { click: () => this.closeInboxPrefs(true) },
        }),
      ),
      this.inboxPrefsError
        ? el("p", { cls: "prood-auth-feedback", attrs: { role: "alert" }, text: this.inboxPrefsError })
        : null,
      this.inboxPrefsLoading
        ? el("p", { cls: "prood-count", text: t("auth.loading") })
        : el(
            "div",
            { cls: "prood-inbox-prefs-body" },
            el(
              "div",
              { cls: "prood-inbox-prefs-presets" },
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: this.inboxPrefsSaving || !kinds,
                attrs: { "data-inbox-prefs-preset": "all" },
                text: t("workbench.inbox.prefsPresetAll"),
                on: { click: () => this.applyInboxPrefsPreset("all") },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: this.inboxPrefsSaving || !kinds,
                attrs: { "data-inbox-prefs-preset": "directed_due" },
                text: t("workbench.inbox.prefsPresetDirectedDue"),
                on: { click: () => this.applyInboxPrefsPreset("directed_due") },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: this.inboxPrefsSaving || !kinds,
                attrs: { "data-inbox-prefs-preset": "directed_only" },
                text: t("workbench.inbox.prefsPresetDirectedOnly"),
                on: { click: () => this.applyInboxPrefsPreset("directed_only") },
              }),
            ),
            el(
              "div",
              { cls: "prood-inbox-prefs-group" },
              el("span", { cls: "prood-inbox-prefs-group-title", text: t("workbench.inbox.prefsSectionDirected") }),
              ...DIRECTED_INBOX_KINDS.map(kindRow),
            ),
            el(
              "div",
              { cls: "prood-inbox-prefs-group" },
              el("span", { cls: "prood-inbox-prefs-group-title", text: t("workbench.inbox.prefsSectionFollowing") }),
              ...FOLLOWING_INBOX_KINDS.map(kindRow),
            ),
          ),
    );
  }

  private renderInbox(state: Extract<ModeData, { mode: "inbox" }>): Array<Node | null> {
    const { inbox: data, approvalRequests, workspaceApprovals, workspaceMembers } = state;
    const { t } = this.opts;
    const archived = this.inboxFilter === "archived";
    const approvals = this.inboxFilter === "approvals";
    const bookmarks = new Set(personalIds(this.opts, "inbox-saved").read());
    const categoryFiltered = this.inboxCategory === "all"
      ? data.items
      : data.items.filter(item => (item.category ?? getInboxItemCategory(item.kind)) === this.inboxCategory);
    const items = this.inboxFilter === "saved"
      ? categoryFiltered.filter(item => bookmarks.has(item.id))
      : this.inboxFilter === "unread"
      ? categoryFiltered.filter(item => item.readAt === null)
      : categoryFiltered;
    const labels = {
      all: t("workbench.inbox.filterAll"),
      unread: t("workbench.inbox.filterUnread"),
      saved: t("personal.bookmarks"),
      approvals: t("workbench.inbox.filterApprovals"),
      archived: t("workbench.inbox.filterArchived"),
    };
    const categoryLabels: Record<InboxCategoryFilter, string> = {
      all: t("workbench.inbox.category.all"),
      directed: t("workbench.inbox.category.directed"),
      following: t("workbench.inbox.category.following"),
    };
    const toolbar = el(
      "div",
      { cls: "prood-inbox-toolbar-wrap" },
      el(
        "div",
        { cls: "prood-inbox-toolbar" },
        el(
          "div",
          { cls: "prood-workbench-filters", attrs: { role: "group", "aria-label": t("workbench.inbox.title") } },
          ...(["all", "unread", "saved", "approvals", "archived"] as const).filter(filter => filter !== "saved" || this.opts.userId).map(filter =>
            el(
              "button",
              {
                cls: "prood-workbench-filter" + (this.inboxFilter === filter ? " is-active" : ""),
                disabled: this.busy,
                attrs: {
                  "data-inbox-filter": filter,
                  "aria-pressed": String(this.inboxFilter === filter),
                },
                on: { click: () => this.selectInboxFilter(filter) },
              },
              labels[filter],
              filter === "unread" && el("span", {
                attrs: {
                  "data-inbox-unread-count": data.unreadCount,
                  title: t("workbench.inbox.unreadCount", { count: data.unreadCount }),
                },
                text: String(data.unreadCount),
              }),
            ),
          ),
        ),
        !archived && !approvals && this.inboxFilter !== "saved" && el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("workbench.inbox.markAllRead"),
          attrs: { "data-inbox-read-all": true },
          disabled: this.busy || state.scope !== "active" || data.unreadCount === 0,
          on: { click: () => void this.markAllInboxRead() },
        }),
      ),
      !approvals
        ? el(
            "div",
            { cls: "prood-inbox-secondary-bar" },
            el(
              "div",
              {
                cls: "prood-workbench-filters prood-inbox-category-filters",
                attrs: { role: "group", "aria-label": t("workbench.inbox.categoryLabel") },
              },
              ...(["all", "directed", "following"] as const).map((cat) =>
                el("button", {
                  type: "button",
                  cls:
                    "prood-workbench-filter" +
                    (this.inboxCategory === cat ? " is-active" : ""),
                  disabled: this.busy,
                  attrs: {
                    "data-inbox-category": cat,
                    "aria-pressed": String(this.inboxCategory === cat),
                  },
                  text: categoryLabels[cat],
                  on: { click: () => this.selectInboxCategory(cat) },
                }),
              ),
            ),
            el(
              "div",
              { cls: "prood-inbox-prefs-wrap" },
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: {
                  "data-inbox-prefs-toggle": true,
                  "aria-expanded": String(this.inboxPrefsOpen),
                },
                text: t("workbench.inbox.prefsButton"),
                on: { click: () => void this.toggleInboxPrefs() },
              }),
              this.inboxPrefsOpen ? this.renderInboxPrefsPopover() : null,
            ),
          )
        : null,
    );
    if (
      state.scope !== inboxScope(this.inboxFilter) ||
      (!approvals && state.category !== this.inboxCategory)
    ) {
      return [
        toolbar,
        this.loading
          ? el("p", { cls: "prood-count", text: t("auth.loading") })
          : el("button", {
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-workbench-retry": true },
              text: t("workbench.retry"),
              on: { click: () => void this.load() },
            }),
      ];
    }
    const hasQueue = this.opts.investmentQueue && !this.opts.investmentQueue.hidden;
    const renderInboxEmpty = (emptyText: string) => el(
      "div",
      { cls: "prood-empty-state", attrs: { "data-inbox-empty-cta": true } },
      el("p", { cls: "prood-workbench-empty prood-workbench-empty-desc", text: emptyText }),
      el("p", { cls: "prood-count", text: t("workbench.inbox.emptyHint") }),
      el(
        "div",
        { cls: "prood-empty-actions" },
        this.inboxFilter !== "all" || this.inboxCategory !== "all"
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-inbox-empty-view-all": true },
              text: t("workbench.inbox.viewAll"),
              on: {
                click: () => {
                  const categoryChanged = this.inboxCategory !== "all";
                  if (this.busy) return;
                  this.inboxCategory = "all";
                  if (categoryChanged) this.opts.onInboxCategoryChange?.("all");
                  if (this.inboxFilter !== "all") {
                    this.selectInboxFilter("all", false, categoryChanged);
                  } else if (categoryChanged) {
                    void this.load();
                  }
                },
              },
            })
          : null,
        this.opts.onNavigate
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-inbox-empty-my-tasks": true },
              text: t("workbench.home.openMyTasks"),
              on: { click: () => this.opts.onNavigate?.("my-tasks") },
            })
          : null,
        this.opts.onCreateTask
          ? el("button", {
              type: "button",
              cls: "prood-btn-primary prood-btn-compact",
              attrs: { "data-inbox-empty-create-task": true },
              text: `+ ${t("workbench.home.createTask")}`,
              on: { click: () => this.opts.onCreateTask?.(undefined, "inbox") },
            })
          : null,
      ),
    );
    if (!approvals) {
      const emptyKey = this.inboxFilter === "saved" ? "personal.empty" : archived ? "workbench.inbox.emptyArchived"
        : this.inboxFilter === "unread" ? "workbench.inbox.emptyUnread" : hasQueue ? "wf.noOther" : "workbench.inbox.empty";
      const title = archived ? labels.archived : t("workbench.inbox.notifications");
      return [
        toolbar,
        items.length > 0
          ? this.section(
              title,
              items.map(item => this.inboxRow(item, bookmarks.has(item.id))),
              "",
              "prood-inbox-notifications",
            )
          : el(
              "section",
              { cls: "prood-workbench-section is-empty prood-inbox-notifications" },
              el(
                "div",
                { cls: "prood-workbench-section-head" },
                el("h2", { cls: "prood-view-subtitle", text: title }),
                el("span", { cls: "prood-section-count", text: "0" }),
              ),
              el("div", { cls: "prood-workbench-section-body" }, renderInboxEmpty(t(emptyKey))),
            ),
      ];
    }
    return [
      toolbar,
      approvalRequests.length > 0
        ? el(
            "section",
            {
              cls: "prood-workbench-section",
              attrs: { "data-inbox-approval-requests": true },
            },
            el("h2", {
              cls: "prood-view-subtitle",
              text: this.opts.t("workbench.inbox.approvalsTitle"),
            }),
            el(
              "ul",
              { cls: "prood-approval-request-list", attrs: { role: "list" } },
              ...approvalRequests.map((item) => this.approvalRequestRow(item)),
            ),
          )
        : el(
            "section",
            { cls: "prood-workbench-section is-empty" },
            el(
              "div",
              { cls: "prood-workbench-section-head" },
              el("h2", { cls: "prood-view-subtitle", text: t("workbench.inbox.approvalsTitle") }),
              el("span", { cls: "prood-section-count", text: "0" }),
            ),
            el(
              "div",
              { cls: "prood-workbench-section-body" },
              renderInboxEmpty(t(hasQueue ? "wf.noOtherApprovals" : "workbench.inbox.emptyApprovals")),
            ),
          ),
      this.opts.workspaceRole === "admin" && workspaceApprovals.length > 0
        ? el(
            "section",
            {
              cls: "prood-workbench-section",
              attrs: { "data-inbox-admin-approvals": true },
            },
            el("h2", {
              cls: "prood-view-subtitle",
              text: this.opts.t("workbench.inbox.adminApprovalsTitle"),
            }),
            el(
              "ul",
              { cls: "prood-approval-request-list", attrs: { role: "list" } },
              ...workspaceApprovals.map((item) =>
                this.adminReassignApprovalRow(item, workspaceMembers),
              ),
            ),
          )
        : null,
    ];
  }

  private unanswerableReasonNode(
    reason: ApprovalUnanswerableReason | null | undefined,
    elementId: string,
  ): HTMLElement | null {
    if (!reason) return null;
    return el("p", {
      cls: "prood-approval-reason",
      attrs: {
        id: elementId,
        role: "note",
        "data-approval-unanswerable-reason": reason,
      },
      text: this.opts.t(`approval.unanswerable.${reason}`),
    });
  }

  private approvalRequestRow(item: PendingApprovalRequestDto): HTMLElement {
    if (item.operationType === "agent.taskChangeSet") {
      return this.changeSetApprovalRequestRow(item);
    }
    const contentVersion = item.subjectContentVersion ?? 1;
    const isExpanded = this.expandedDueChanges.has(item.requestId);
    const unanswerable = item.canAnswer === false;
    const reasonId = `prood-approval-reason-${item.requestId}`;
    const reasonNode = unanswerable
      ? this.unanswerableReasonNode(
          item.unanswerableReason ?? "not_assigned_or_forbidden",
          reasonId,
        )
      : null;

    const detailRegion = isExpanded
      ? el(
          "section",
          {
            cls: "prood-change-set-detail",
            attrs: {
              role: "region",
              tabindex: "-1",
              "aria-label": this.opts.t("workbench.inbox.approvalDetailsRegion"),
              "data-approval-detail": item.requestId,
            },
            on: {
              keydown: (event) => {
                if ((event as KeyboardEvent).key === "Escape") {
                  event.preventDefault();
                  this.expandedDueChanges.delete(item.requestId);
                  this.pendingFocus = {
                    kind: "selector",
                    selector: `[data-approval-review="${item.requestId}"]`,
                  };
                  this.render();
                }
              },
            },
          },
          el("p", {
            cls: "prood-count prood-mono",
            text: this.opts.t("workbench.inbox.approvalOperationId", {
              id: item.operationId,
            }),
          }),
          item.dueAt
            ? el("p", {
                cls: "prood-count",
                text: this.opts.t("workbench.inbox.approvalDeadline", {
                  date: formatDateTime(this.opts.locale, item.dueAt),
                }),
              })
            : null,
        )
      : null;

    const btnDisabled = this.busy || unanswerable;
    return el(
      "li",
      {
        cls: "prood-approval-request-item",
        attrs: {
          "data-approval-request-id": item.requestId,
          "data-approval-operation-id": item.operationId,
          "data-approval-operation-type": "task.dueChange",
          "data-approval-subject-version": contentVersion,
          ...(item.onBehalfOfUserId
            ? { "data-approval-on-behalf-of": item.onBehalfOfUserId }
            : {}),
        },
      },
      el(
        "div",
        { cls: "prood-inbox-item-head" },
        el("h3", {
          cls: "prood-inbox-item-title",
          attrs: { tabindex: "-1", "data-approval-card-heading": item.requestId },
          text: item.taskTitle,
        }),
        el("span", {
          cls: "prood-badge",
          attrs: { "data-approval-purpose": "task.dueChange" },
          text: this.opts.t("approval.purpose.dueChange"),
        }),
        el("span", {
          cls: "prood-count prood-mono",
          attrs: { "data-approval-content-version": `v${contentVersion}` },
          text: this.opts.t("approval.contentVersion", {
            version: contentVersion,
          }),
        }),
        item.onBehalfOfUserId
          ? el("span", {
              cls: "prood-delegation-badge",
              attrs: { "data-delegation-badge": item.onBehalfOfUserId },
              text: this.opts.t("workbench.inbox.approvalActingFor", {
                name: item.onBehalfOfName ?? item.onBehalfOfUserId,
              }),
            })
          : null,
      ),
      el("p", {
        cls: "prood-count",
        text: this.opts.t("workbench.inbox.approvalDueDates", {
          current: item.currentDueOn ?? "—",
          requested: item.requestedDueOn,
        }),
      }),
      el("p", {
        cls: "prood-count",
        text: this.opts.t("workbench.inbox.approvalRequester", {
          name: item.requester,
        }),
      }),
      reasonNode,
      el(
        "div",
        { cls: "prood-workbench-row" },
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: this.opts.t(
            isExpanded
              ? "workbench.inbox.approvalHideDetails"
              : "workbench.inbox.approvalOpenDetails",
          ),
          attrs: {
            "data-approval-review": item.requestId,
            "aria-expanded": isExpanded ? "true" : "false",
          },
          disabled: this.busy,
          on: {
            click: () => {
              if (this.expandedDueChanges.has(item.requestId)) {
                this.expandedDueChanges.delete(item.requestId);
                this.pendingFocus = {
                  kind: "selector",
                  selector: `[data-approval-review="${item.requestId}"]`,
                };
              } else {
                this.expandedDueChanges.add(item.requestId);
                this.pendingFocus = {
                  kind: "selector",
                  selector: `[data-approval-detail="${item.requestId}"]`,
                };
              }
              this.render();
            },
          },
        }),
        el("button", {
          type: "button",
          cls: "prood-btn-primary prood-btn-compact",
          text: this.opts.t("workbench.inbox.approvalApprove"),
          attrs: {
            "data-approval-approve": item.requestId,
            ...(reasonNode ? { "aria-describedby": reasonId } : {}),
          },
          disabled: btnDisabled,
          on: {
            click: () => void this.answerApprovalRequest(item, "approve"),
          },
        }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: this.opts.t("workbench.inbox.approvalReturn"),
          attrs: {
            "data-approval-return": item.requestId,
            ...(reasonNode ? { "aria-describedby": reasonId } : {}),
          },
          disabled: btnDisabled,
          on: {
            click: () => void this.answerApprovalRequest(item, "return"),
          },
        }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: this.opts.t("workbench.inbox.approvalReject"),
          attrs: {
            "data-approval-reject": item.requestId,
            ...(reasonNode ? { "aria-describedby": reasonId } : {}),
          },
          disabled: btnDisabled,
          on: {
            click: () => void this.answerApprovalRequest(item, "reject"),
          },
        }),
      ),
      detailRegion,
    );
  }

  private changeSetApprovalRequestRow(
    item: PendingApprovalRequestDto,
  ): HTMLElement {
    const isExpanded = this.expandedChangeSets.has(item.requestId);
    const isLoading = this.loadingChangeSets.has(item.requestId);
    const detail = this.changeSetDetails.get(item.requestId) ?? null;
    const changes: ChangeSetTaskDiffDto[] =
      detail?.snapshot?.payload.changes ?? item.changes ?? [];
    const targetCount =
      detail?.targetCount ?? item.targetCount ?? changes.length;
    const snapshotRef =
      detail?.immutableSnapshotRef ?? item.immutableSnapshotRef ?? null;
    const unanswerable = item.canAnswer === false;
    const reasonId = `prood-approval-reason-${item.requestId}`;
    const reasonNode = unanswerable
      ? this.unanswerableReasonNode(
          item.unanswerableReason ?? "not_assigned_or_forbidden",
          reasonId,
        )
      : null;

    let detailRegion: HTMLElement | null = null;
    if (isExpanded) {
      const tableBodyRows: HTMLElement[] = [];
      for (const taskChange of changes) {
        const taskLabel = taskChange.issueKey
          ? `${taskChange.issueKey} — ${taskChange.taskTitle}`
          : taskChange.taskTitle;
        for (const fieldDiff of taskChange.fields) {
          tableBodyRows.push(
            el(
              "tr",
              {
                attrs: {
                  "data-change-task-id": taskChange.taskId,
                  "data-change-field": fieldDiff.field,
                },
              },
              el("td", { text: taskLabel }),
              el("td", {
                text: this.opts.t(
                  `workbench.inbox.changeSetField.${fieldDiff.field}`,
                ),
              }),
              el("td", { text: fieldDiff.before ?? "—" }),
              el("td", { text: fieldDiff.after ?? "—" }),
            ),
          );
        }
      }

      const btnDisabled = this.busy || isLoading || unanswerable;
      detailRegion = el(
        "section",
        {
          cls: "prood-change-set-detail",
          attrs: {
            role: "region",
            tabindex: "-1",
            "aria-label": this.opts.t(
              "workbench.inbox.changeSetDetailsRegion",
            ),
            "data-change-set-detail": item.requestId,
            ...(snapshotRef
              ? { "data-change-set-snapshot-ref": snapshotRef }
              : {}),
          },
          on: {
            keydown: (event) => {
              if ((event as KeyboardEvent).key === "Escape") {
                event.preventDefault();
                this.expandedChangeSets.delete(item.requestId);
                this.pendingFocus = {
                  kind: "selector",
                  selector: `[data-approval-review="${item.requestId}"]`,
                };
                this.render();
              }
            },
          },
        },
        snapshotRef
          ? el("p", {
              cls: "prood-count prood-mono",
              text: this.opts.t("workbench.inbox.changeSetSnapshot", {
                ref: snapshotRef,
              }),
            })
          : null,
        isLoading && changes.length === 0
          ? el("p", {
              cls: "prood-count",
              text: this.opts.t("workbench.inbox.changeSetLoading"),
            })
          : el(
              "div",
              {
                cls: "prood-table-scroll",
                attrs: {
                  role: "region",
                  tabindex: "0",
                  "aria-label": this.opts.t(
                    "workbench.inbox.changeSetTableLabel",
                  ),
                },
              },
              el(
                "table",
                {
                  cls: "prood-change-set-table",
                  attrs: {
                    "aria-label": this.opts.t(
                      "workbench.inbox.changeSetTableLabel",
                    ),
                  },
                },
                el(
                  "thead",
                  undefined,
                  el(
                    "tr",
                    undefined,
                    el("th", {
                      attrs: { scope: "col" },
                      text: this.opts.t("workbench.inbox.changeSetColTask"),
                    }),
                    el("th", {
                      attrs: { scope: "col" },
                      text: this.opts.t("workbench.inbox.changeSetColField"),
                    }),
                    el("th", {
                      attrs: { scope: "col" },
                      text: this.opts.t("workbench.inbox.changeSetColBefore"),
                    }),
                    el("th", {
                      attrs: { scope: "col" },
                      text: this.opts.t("workbench.inbox.changeSetColAfter"),
                    }),
                  ),
                ),
                el("tbody", undefined, ...tableBodyRows),
              ),
            ),
        el(
          "div",
          { cls: "prood-workbench-row" },
          el("button", {
            type: "button",
            cls: "prood-btn-primary prood-btn-compact",
            text: this.opts.t("workbench.inbox.approvalApprove"),
            attrs: {
              "data-approval-approve": item.requestId,
              ...(reasonNode ? { "aria-describedby": reasonId } : {}),
            },
            disabled: btnDisabled,
            on: {
              click: () => void this.answerApprovalRequest(item, "approve"),
            },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: this.opts.t("workbench.inbox.approvalReturn"),
            attrs: {
              "data-approval-return": item.requestId,
              ...(reasonNode ? { "aria-describedby": reasonId } : {}),
            },
            disabled: btnDisabled,
            on: {
              click: () => void this.answerApprovalRequest(item, "return"),
            },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: this.opts.t("workbench.inbox.approvalReject"),
            attrs: {
              "data-approval-reject": item.requestId,
              ...(reasonNode ? { "aria-describedby": reasonId } : {}),
            },
            disabled: btnDisabled,
            on: {
              click: () => void this.answerApprovalRequest(item, "reject"),
            },
          }),
        ),
      );
    }

    return el(
      "li",
      {
        cls: "prood-approval-request-item",
        attrs: {
          "data-approval-request-id": item.requestId,
          "data-approval-operation-id": item.operationId,
          "data-approval-operation-type": "agent.taskChangeSet",
          ...(snapshotRef
            ? {
                "data-approval-snapshot-ref": snapshotRef,
                "data-approval-content-version": snapshotRef,
              }
            : {}),
          ...(item.onBehalfOfUserId
            ? { "data-approval-on-behalf-of": item.onBehalfOfUserId }
            : {}),
        },
      },
      el(
        "div",
        { cls: "prood-inbox-item-head" },
        el("h3", {
          cls: "prood-inbox-item-title",
          attrs: { tabindex: "-1", "data-approval-card-heading": item.requestId },
          text: this.opts.t("workbench.inbox.changeSetTitle", {
            count: targetCount,
          }),
        }),
        el("span", {
          cls: "prood-badge",
          attrs: { "data-approval-purpose": "agent.taskChangeSet" },
          text: this.opts.t("approval.purpose.changeSet"),
        }),
        snapshotRef
          ? el("span", {
              cls: "prood-count prood-mono",
              attrs: { "data-approval-content-version": snapshotRef },
              text: this.opts.t("approval.snapshotRef", { ref: snapshotRef }),
            })
          : null,
        item.onBehalfOfUserId
          ? el("span", {
              cls: "prood-delegation-badge",
              attrs: { "data-delegation-badge": item.onBehalfOfUserId },
              text: this.opts.t("workbench.inbox.approvalActingFor", {
                name: item.onBehalfOfName ?? item.onBehalfOfUserId,
              }),
            })
          : null,
      ),
      item.agent
        ? el("p", {
            cls: "prood-count",
            text: this.opts.t("workbench.inbox.changeSetAgent", {
              agent: item.agent,
            }),
          })
        : null,
      el("p", {
        cls: "prood-count",
        text: this.opts.t("workbench.inbox.approvalRequester", {
          name: item.requester,
        }),
      }),
      item.reason
        ? el("p", {
            cls: "prood-workbench-note",
            text: this.opts.t("workbench.inbox.changeSetReason", {
              reason: item.reason,
            }),
          })
        : null,
      reasonNode,
      el(
        "div",
        { cls: "prood-workbench-row" },
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: this.opts.t(
            isExpanded
              ? "workbench.inbox.changeSetHide"
              : "workbench.inbox.changeSetReview",
          ),
          attrs: {
            "data-approval-review": item.requestId,
            "aria-expanded": isExpanded ? "true" : "false",
          },
          disabled: this.busy,
          on: { click: () => void this.toggleChangeSetReview(item) },
        }),
      ),
      detailRegion,
    );
  }

  private async toggleChangeSetReview(
    item: PendingApprovalRequestDto,
  ): Promise<void> {
    if (this.expandedChangeSets.has(item.requestId)) {
      this.expandedChangeSets.delete(item.requestId);
      this.pendingFocus = {
        kind: "selector",
        selector: `[data-approval-review="${item.requestId}"]`,
      };
      this.render();
      return;
    }
    this.expandedChangeSets.add(item.requestId);
    if (this.changeSetDetails.has(item.requestId)) {
      this.pendingFocus = {
        kind: "selector",
        selector: `[data-change-set-detail="${item.requestId}"]`,
      };
      this.render();
      return;
    }
    this.loadingChangeSets.add(item.requestId);
    this.error = "";
    this.pendingFocus = {
      kind: "selector",
      selector: `[data-change-set-detail="${item.requestId}"]`,
    };
    this.render();
    const wsQuery = `?workspaceId=${encodeURIComponent(this.opts.workspaceId)}`;
    const result = await request<ApprovalRequestDetailResponse>(
      `/api/v1/approval-requests/${encodeURIComponent(item.requestId)}${wsQuery}`,
    );
    if (this.destroyed) return;
    this.loadingChangeSets.delete(item.requestId);
    if (result.ok) {
      this.changeSetDetails.set(item.requestId, result.data.approval);
    } else {
      this.error = this.alertMessage(result);
    }
    this.pendingFocus = {
      kind: "selector",
      selector: `[data-change-set-detail="${item.requestId}"]`,
    };
    this.render();
  }

  private adminReassignApprovalRow(
    item: PendingApprovalRequestDto,
    workspaceMembers: WorkspaceMemberDto[],
  ): HTMLElement {
    const assignees = item.assignees ?? [];
    const assignedIds = new Set(assignees.map((entry) => entry.userId));
    const eligibleTargets = workspaceMembers.filter(
      (member) =>
        member.disabledAt === null &&
        member.userId !== item.requesterUserId &&
        !assignedIds.has(member.userId),
    );

    const isChangeSet = item.operationType === "agent.taskChangeSet";
    const versionOrSnapshot = isChangeSet
      ? item.immutableSnapshotRef ?? null
      : `v${item.subjectContentVersion ?? 1}`;

    return el(
      "li",
      {
        cls: "prood-approval-request-item",
        attrs: {
          "data-admin-approval-id": item.requestId,
        },
      },
      el(
        "div",
        { cls: "prood-inbox-item-head" },
        el("h3", { cls: "prood-inbox-item-title", text: item.taskTitle }),
        el("span", {
          cls: "prood-badge",
          attrs: {
            "data-approval-purpose": isChangeSet
              ? "agent.taskChangeSet"
              : "task.dueChange",
          },
          text: this.opts.t(
            isChangeSet
              ? "approval.purpose.changeSet"
              : "approval.purpose.dueChange",
          ),
        }),
        versionOrSnapshot
          ? el("span", {
              cls: "prood-count prood-mono",
              attrs: { "data-approval-content-version": versionOrSnapshot },
              text: isChangeSet
                ? this.opts.t("approval.snapshotRef", {
                    ref: versionOrSnapshot,
                  })
                : this.opts.t("approval.contentVersion", {
                    version: item.subjectContentVersion ?? 1,
                  }),
            })
          : null,
      ),
      el("p", {
        cls: "prood-count",
        text: this.opts.t("workbench.inbox.approvalRequester", {
          name: item.requester,
        }),
      }),
      item.canAnswer === false && item.unanswerableReason
        ? this.unanswerableReasonNode(
            item.unanswerableReason,
            `prood-admin-approval-reason-${item.requestId}`,
          )
        : null,
      el(
        "ul",
        { cls: "prood-reassign-slot-list" },
        ...assignees.map((assignee) => {
          const slotKey = `${item.requestId}:${assignee.userId}`;
          const isOpen = this.reassignSlotKey === slotKey;
          const selectId = `prood-reassign-to-${item.requestId}-${assignee.userId}`;
          const reasonId = `prood-reassign-reason-${item.requestId}-${assignee.userId}`;

          let formNode: HTMLElement | null = null;
          if (isOpen && !assignee.answered) {
            if (eligibleTargets.length === 0) {
              formNode = el("p", {
                cls: "prood-count",
                text: this.opts.t("workbench.inbox.reassignNoCandidates"),
              });
            } else {
              const targetSelect = el(
                "select",
                {
                  cls: "prood-select",
                  disabled: this.busy,
                  attrs: {
                    id: selectId,
                    name: "toUserId",
                    required: true,
                    "data-reassign-to": slotKey,
                  },
                  on: {
                    change: (e) => {
                      this.reassignToUserId = (
                        e.target as HTMLSelectElement
                      ).value;
                    },
                  },
                },
                el("option", {
                  attrs: { value: "" },
                  text: this.opts.t("workbench.inbox.reassignToPlaceholder"),
                }),
                ...eligibleTargets.map((member) =>
                  el("option", {
                    attrs: {
                      value: member.userId,
                      selected: this.reassignToUserId === member.userId,
                    },
                    text: member.displayName || member.email,
                  }),
                ),
              );
              targetSelect.value = this.reassignToUserId;

              const reasonInput = el("input", {
                type: "text",
                cls: "prood-input",
                disabled: this.busy,
                attrs: {
                  id: reasonId,
                  name: "reason",
                  required: true,
                  maxlength: 500,
                  value: this.reassignReason,
                  placeholder: this.opts.t(
                    "workbench.inbox.reassignReasonPlaceholder",
                  ),
                  "data-reassign-reason": slotKey,
                },
                on: {
                  input: (e) => {
                    this.reassignReason = (e.target as HTMLInputElement).value;
                  },
                },
              });

              formNode = el(
                "form",
                {
                  cls: "prood-reassign-form",
                  attrs: { "data-reassign-form": slotKey },
                  on: {
                    submit: (e) => {
                      e.preventDefault();
                      void this.submitReassignment(
                        item.requestId,
                        assignee.userId,
                      );
                    },
                    keydown: (e) => {
                      if ((e as KeyboardEvent).key === "Escape") {
                        e.preventDefault();
                        this.reassignSlotKey = null;
                        this.reassignToUserId = "";
                        this.reassignReason = "";
                        this.pendingFocus = {
                          kind: "selector",
                          selector: `[data-reassign-open="${slotKey}"]`,
                        };
                        this.render();
                      }
                    },
                  },
                },
                el(
                  "div",
                  { cls: "prood-field" },
                  el("label", {
                    attrs: { for: selectId },
                    text: this.opts.t("workbench.inbox.reassignToLabel"),
                  }),
                  targetSelect,
                ),
                el(
                  "div",
                  { cls: "prood-field" },
                  el("label", {
                    attrs: { for: reasonId },
                    text: this.opts.t("workbench.inbox.reassignReasonLabel"),
                  }),
                  reasonInput,
                ),
                el(
                  "div",
                  { cls: "prood-workbench-row" },
                  el("button", {
                    type: "submit",
                    cls: "prood-btn-primary prood-btn-compact",
                    text: this.opts.t("workbench.inbox.reassignSubmit"),
                    attrs: { "data-reassign-submit": slotKey },
                    disabled: this.busy,
                  }),
                  el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact",
                    text: this.opts.t("workbench.inbox.reassignCancel"),
                    attrs: { "data-reassign-cancel": slotKey },
                    disabled: this.busy,
                    on: {
                      click: () => {
                        this.reassignSlotKey = null;
                        this.reassignToUserId = "";
                        this.reassignReason = "";
                        this.pendingFocus = {
                          kind: "selector",
                          selector: `[data-reassign-open="${slotKey}"]`,
                        };
                        this.render();
                      },
                    },
                  }),
                ),
              );
            }
          }

          return el(
            "li",
            {
              cls: "prood-reassign-slot-item",
              attrs: { "data-reassign-slot": slotKey },
            },
            el(
              "div",
              { cls: "prood-workbench-row" },
              el("span", {
                text: this.opts.t("workbench.inbox.reassignAssigneeLabel", {
                  name: assignee.displayName,
                }),
              }),
              assignee.answered
                ? el("span", {
                    cls: "prood-badge",
                    text: this.opts.t("workbench.inbox.reassignAnsweredBadge"),
                  })
                : el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact",
                    text: this.opts.t("workbench.inbox.reassignOpen"),
                    attrs: {
                      "data-reassign-open": slotKey,
                      "aria-expanded": isOpen ? "true" : "false",
                      "aria-label": `${this.opts.t("workbench.inbox.reassignOpen")}: ${assignee.displayName}`,
                    },
                    disabled: this.busy,
                    on: {
                      click: () => {
                        if (isOpen) {
                          this.reassignSlotKey = null;
                          this.reassignToUserId = "";
                          this.reassignReason = "";
                          this.pendingFocus = {
                            kind: "selector",
                            selector: `[data-reassign-open="${slotKey}"]`,
                          };
                        } else {
                          this.reassignSlotKey = slotKey;
                          this.reassignToUserId =
                            eligibleTargets[0]?.userId ?? "";
                          this.reassignReason = "";
                          this.error = "";
                          this.pendingFocus = {
                            kind: "selector",
                            selector: `[data-reassign-to="${slotKey}"]`,
                          };
                        }
                        this.render();
                      },
                    },
                  }),
            ),
            formNode,
          );
        }),
      ),
    );
  }

  private async submitReassignment(
    requestId: string,
    fromUserId: UserId,
  ): Promise<void> {
    if (this.busy) return;
    const toUserId = this.reassignToUserId.trim();
    const reason = this.reassignReason.trim();
    if (!toUserId || !reason) {
      this.error = this.opts.t("error.validation");
      this.render();
      return;
    }
    this.busy = true;
    this.error = "";
    this.notice = "";
    this.render();
    const requestKey =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `rea_${crypto.randomUUID()}`
        : `rea_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const wsQuery = `?workspaceId=${encodeURIComponent(this.opts.workspaceId)}`;
    const result = await request<ReassignApprovalRequestResponse>(
      `/api/v1/approval-requests/${encodeURIComponent(requestId)}/reassign${wsQuery}`,
      "POST",
      { fromUserId, toUserId, reason, requestKey },
    );
    if (this.destroyed) return;
    this.busy = false;
    if (!result.ok) {
      this.error = this.alertMessage(result);
      this.render();
      return;
    }
    this.reassignSlotKey = null;
    this.reassignToUserId = "";
    this.reassignReason = "";
    this.notice = this.opts.t("workbench.inbox.reassignMoved");
    this.pendingFocus = {
      kind: "selector",
      selector: "[data-workbench-notice]",
    };
    this.render();
    await this.load(true);
    if (
      !this.destroyed &&
      (typeof document === "undefined" ||
        !this.element.contains(document.activeElement))
    ) {
      this.pendingFocus = {
        kind: "selector",
        selector: "[data-workbench-notice]",
      };
      this.applyPendingFocus();
    }
  }

  private async answerApprovalRequest(
    item: PendingApprovalRequestDto,
    answer: "approve" | "reject" | "return",
  ): Promise<void> {
    if (this.busy || item.canAnswer === false) return;
    const prevIndex =
      this.data?.mode === "inbox"
        ? Math.max(
            0,
            this.data.approvalRequests.findIndex(
              (entry) =>
                entry.requestId === item.requestId &&
                entry.onBehalfOfUserId === item.onBehalfOfUserId,
            ),
          )
        : 0;
    this.busy = true;
    this.error = "";
    this.notice = "";
    this.render();
    const requestKey =
      typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? `req_${crypto.randomUUID()}`
        : `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    const wsQuery = `?workspaceId=${encodeURIComponent(this.opts.workspaceId)}`;
    const result = await request<AnswerApprovalRequestResponse>(
      `/api/v1/approval-requests/${encodeURIComponent(item.requestId)}/answer${wsQuery}`,
      "POST",
      {
        answer,
        requestKey,
        ...(item.onBehalfOfUserId
          ? { onBehalfOfUserId: item.onBehalfOfUserId }
          : {}),
      },
    );
    if (this.destroyed) return;
    this.busy = false;
    if (!result.ok) {
      this.error = this.alertMessage(result);
      this.pendingFocus = {
        kind: "selector",
        selector: "[data-workbench-error]",
      };
      this.render();
      return;
    }
    this.expandedDueChanges.delete(item.requestId);
    if (this.data?.mode === "inbox") {
      this.expandedChangeSets.delete(item.requestId);
      this.loadingChangeSets.delete(item.requestId);
      this.changeSetDetails.delete(item.requestId);
      this.data = {
        ...this.data,
        approvalRequests: this.data.approvalRequests.filter(
          (entry) =>
            !(
              entry.requestId === item.requestId &&
              entry.onBehalfOfUserId === item.onBehalfOfUserId
            ),
        ),
      };
    }
    if (result.data.status === "closed") {
      const closedKey =
        result.data.result === "expired"
          ? "workbench.inbox.approvalClosedExpired"
          : result.data.result === "canceled"
            ? "workbench.inbox.approvalClosedCanceled"
            : result.data.result === "approved"
              ? "workbench.inbox.approvalClosedApproved"
              : result.data.result === "rejected"
                ? "workbench.inbox.approvalClosedRejected"
                : "workbench.inbox.approvalClosed";
      this.notice = this.opts.t(closedKey);
    } else {
      this.notice = this.opts.t(
        answer === "approve"
          ? "workbench.inbox.approvalApproved"
          : answer === "return" || result.data.reason === "returned"
            ? "workbench.inbox.approvalReturned"
            : "workbench.inbox.approvalRejected",
      );
    }
    this.pendingFocus = { kind: "approval-index", index: prevIndex };
    this.render();
    await this.load(true);
    if (
      !this.destroyed &&
      (typeof document === "undefined" ||
        !this.element.contains(document.activeElement))
    ) {
      this.pendingFocus = { kind: "approval-index", index: prevIndex };
      this.applyPendingFocus();
    }
  }

  // Inbox records store an English event prefix and a snapshot of the task title.
  // Keep that snapshot after renames, and show the event once in the localized badge.
  private inboxText(item: InboxItemDto) {
    const { t } = this.opts;
    let badge = t(INBOX_KIND_KEYS[item.kind]);
    let title = item.title;
    let preview = item.bodyPreview;
    if (item.kind === "mention") {
      title = title.replace(/^Mentioned in /, "");
    } else if (item.kind === "task_assigned") {
      title = title.replace(/^Assigned: /, "");
    } else if (item.kind === "comment") {
      title = title.replace(/^Commented on /, "");
    } else if (item.kind === "due_changed") {
      title = title.replace(/^Due date changed: /, "");
    } else if (item.kind === "task_completed") {
      title = title.replace(/^Completed: /, "");
    } else if (item.kind === "status_changed") {
      title = title.replace(/^Status changed: /, "");
    } else if (item.kind === "approval_requested") {
      title = title.replace(/^Approval requested: /, "");
    } else if (item.kind === "approval_decided") {
      const match = /^Approval (approved|rejected|expired|canceled|cancelled): (.+)$/s.exec(title);
      if (match) {
        badge = t(`approval.status.${match[1] === "canceled" ? "cancelled" : match[1]}`);
        title = match[2]!;
      }
    }
    if (item.kind === "approval_requested" || item.kind === "approval_decided") {
      if (preview === title) preview = "";
      const changeSet = !item.taskId && /^Agent change set(?: \((\d+) tasks\))?$/.exec(title);
      if (changeSet) {
        title = changeSet[1]
          ? t("workbench.inbox.changeSetTitle", { count: changeSet[1] })
          : t("workbench.inbox.changeSetName");
        if (preview === "Agent change set") preview = "";
        if (preview.startsWith("Agent: ")) {
          preview = t("workbench.inbox.changeSetAgent", { agent: preview.slice(7) });
        }
      }
    }
    return { badge, title: title || item.title, preview };
  }

  private inboxRow(item: InboxItemDto, saved: boolean): HTMLElement {
    const unread = item.readAt === null;
    const archived = !!item.archivedAt || this.inboxFilter === "archived";
    const { t } = this.opts;
    const { badge, title, preview } = this.inboxText(item);
    return el(
      "article",
      {
        cls: unread ? "prood-inbox-item is-unread" : "prood-inbox-item",
        attrs: {
          "data-inbox-item": item.id,
          id: "notice-" + item.id,
          "data-inbox-unread": String(unread),
          "data-inbox-archived": String(archived),
          "aria-labelledby": `inbox-title-${item.id}`,
        },
      },
      el(
        "div",
        { cls: "prood-inbox-summary" },
        el(
          "div",
          { cls: "prood-inbox-item-head" },
          el("span", { cls: "prood-badge", text: badge }),
          el("h3", {
            cls: "prood-inbox-item-title",
            attrs: { id: `inbox-title-${item.id}` },
            text: title,
          }),
        ),
        el("p", {
          cls: "prood-count",
          text: t("workbench.inbox.itemMeta", {
            actor: item.actorDisplayName ?? item.actorUserId ?? "—",
            date: formatDateTime(this.opts.locale, item.createdAt),
          }),
        }),
        preview
          ? el("p", { cls: "prood-inbox-item-preview", text: preview })
          : null,
      ),
      el(
        "div",
        { cls: "prood-inbox-actions" },
        !!this.opts.userId && el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: t(saved ? "personal.unbookmark" : "personal.bookmark"),
          attrs: { "data-inbox-save": item.id, "aria-pressed": String(saved) },
          disabled: this.busy,
          on: { click: () => {
            const store = personalIds(this.opts, "inbox-saved");
            const ids = new Set(store.read());
            if (saved) ids.delete(item.id); else ids.add(item.id);
            if (!store.write([...ids])) { this.error = t("personal.failed"); }
            this.render();
          } },
        }),
        !!this.opts.onFollowUp && el("button", {
          cls: "prood-btn-secondary prood-btn-compact", text: t("personal.follow"),
          attrs: { "data-inbox-follow": item.id }, disabled: this.busy,
          on: { click: () => this.opts.onFollowUp?.(item) },
        }),
        (item.taskId || (item.projectId && item.messageId) || item.kind === "approval_requested") && el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: t(
            item.taskId
              ? "workbench.inbox.openTask"
              : item.projectId && item.messageId
                ? "workbench.inbox.openMessage"
                : "workbench.inbox.openApprovals",
          ),
          attrs: { "data-inbox-open": item.id },
          disabled: this.busy,
          on: { click: () => void this.openInboxItem(item) },
        }),
        el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: t(unread ? "workbench.inbox.markRead" : "workbench.inbox.markUnread"),
          attrs: { [unread ? "data-inbox-read" : "data-inbox-mark-unread"]: item.id },
          disabled: this.busy,
          on: { click: () => void this.updateInboxItem(item, unread ? "read" : "unread") },
        }),
        el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: t(archived ? "workbench.inbox.restore" : "workbench.inbox.archive"),
          attrs: { [archived ? "data-inbox-restore" : "data-inbox-archive"]: item.id },
          disabled: this.busy,
          on: { click: () => void this.updateInboxItem(item, archived ? "unarchive" : "archive") },
        }),
      ),
    );
  }

  private async inboxError(result: { status: number; messageKey: string }): Promise<void> {
    const workspaceId = this.opts.workspaceId;
    this.busy = false;
    if (result.status === 404) {
      await this.load(true);
      if (this.destroyed || this.opts.workspaceId !== workspaceId || this.opts.mode !== "inbox") return;
      this.error = this.opts.t("workbench.inbox.accessDenied");
    } else {
      this.error = this.alertMessage(result);
    }
    this.pendingFocus = { kind: "selector", selector: "[data-workbench-error]" };
    this.render();
  }

  private async updateInboxItem(item: InboxItemDto, action: InboxAction): Promise<void> {
    if (this.busy) return;
    const workspaceId = this.opts.workspaceId;
    this.busy = true;
    this.error = "";
    this.notice = "";
    this.render();
    const result = await request<MarkInboxReadResponse>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/${encodeURIComponent(item.id)}/${action}`,
      "POST",
    );
    if (result.ok) this.signalInboxChange(workspaceId, result.data.unreadCount);
    if (this.destroyed || this.opts.workspaceId !== workspaceId || this.data?.mode !== "inbox") return;
    if (!result.ok) return this.inboxError(result);
    this.busy = false;
    const { item: updated, unreadCount } = result.data;
    const { inbox, scope } = this.data;
    const moved = scope !== "saved" && Boolean(updated.archivedAt) !== (scope === "archived");
    inbox.items = moved
      ? inbox.items.filter(row => row.id !== item.id)
      : inbox.items.map(row => row.id === item.id ? updated : row);
    inbox.unreadCount = unreadCount;
    const messages = {
      read: "workbench.inbox.markedRead",
      unread: "workbench.inbox.markedUnread",
      archive: "workbench.inbox.archived",
      unarchive: "workbench.inbox.restored",
    };
    this.notice = this.opts.t(messages[action]);
    const removed = moved || (this.inboxFilter === "unread" && updated.readAt !== null);
    this.pendingFocus = {
      kind: "selector",
      selector: removed
        ? `[data-inbox-filter="${this.inboxFilter}"]`
        : `[data-inbox-${updated.readAt === null ? "read" : "mark-unread"}="${item.id}"]`,
    };
    this.render();
    // Supersede any in-flight refresh that started before this write committed.
    await this.load(true);
  }

  private async markAllInboxRead(): Promise<void> {
    if (this.busy || inboxScope(this.inboxFilter) !== "active") return;
    const workspaceId = this.opts.workspaceId;
    this.busy = true;
    this.error = "";
    this.notice = "";
    this.render();
    const result = await request<MarkAllInboxReadResponse>(
      `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/read-all`,
      "POST",
      this.inboxCategory !== "all" ? { category: this.inboxCategory } : undefined,
    );
    if (result.ok) this.signalInboxChange(workspaceId, result.data.unreadCount);
    if (this.destroyed || this.opts.workspaceId !== workspaceId || this.data?.mode !== "inbox") return;
    if (!result.ok) return this.inboxError(result);
    this.busy = false;
    this.data.inbox.unreadCount = result.data.unreadCount;
    this.notice = this.opts.t("workbench.inbox.readAllDone", {
      count: result.data.updatedCount,
    });
    this.pendingFocus = { kind: "selector", selector: `[data-inbox-filter="${this.inboxFilter}"]` };
    await this.load(true);
  }

  private async openInboxItem(item: InboxItemDto): Promise<void> {
    if (
      this.busy ||
      (!item.taskId && !(item.projectId && item.messageId) && item.kind !== "approval_requested")
    ) {
      return;
    }
    const workspaceId = this.opts.workspaceId;
    this.busy = true;
    this.error = "";
    this.notice = "";
    this.render();
    const url = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox/${encodeURIComponent(item.id)}`;
    const detail = await request<InboxItemResponse>(url);
    if (this.destroyed || this.opts.workspaceId !== workspaceId || this.data?.mode !== "inbox") return;
    if (!detail.ok) return this.inboxError(detail);
    if (detail.data.item.readAt === null) {
      const read = await request<MarkInboxReadResponse>(`${url}/read`, "POST");
      if (read.ok) this.signalInboxChange(workspaceId, read.data.unreadCount);
      if (this.destroyed || this.opts.workspaceId !== workspaceId || this.data?.mode !== "inbox") return;
      if (!read.ok) return this.inboxError(read);
      this.data.inbox.unreadCount = read.data.unreadCount;
    }
    this.busy = false;
    const taskId = detail.data.item.taskId;
    const projectId = detail.data.item.projectId;
    const messageId = detail.data.item.messageId;
    if (taskId) {
      this.opts.onOpenTask(taskId);
    } else if (projectId && messageId && this.opts.onOpenMessage) {
      const opened = await this.opts.onOpenMessage(projectId, messageId);
      if (this.destroyed || this.opts.workspaceId !== workspaceId || this.data?.mode !== "inbox") return;
      if (opened === false) {
        // M9: Do not leave inbox buttons stuck disabled when TaskPane blocks navigation.
        this.notice = this.opts.t("taskPane.unsavedBlocked");
        this.render();
        return;
      }
      this.render();
      return;
    } else if (detail.data.item.kind === "approval_requested") {
      this.pendingFocus = { kind: "selector", selector: '[data-inbox-filter="approvals"]' };
      this.selectInboxFilter("approvals");
      return;
    } else {
      this.notice = this.opts.t("workbench.inbox.itemUnavailable");
    }
    void this.load(true);
  }

  private renderTrash(data: TrashListResponse): Array<Node | null> {
    return [
      this.section(
        this.opts.t("workbench.trash.title"),
        data.items.map((item) => this.trashRow(item)),
        this.opts.t("workbench.trash.empty"),
      ),
    ];
  }

  private trashRow(item: TrashItemDto): HTMLElement {
    return el(
      "article",
      {
        cls: "prood-trash-item",
        attrs: {
          "data-trash-item-id": item.id,
          "data-trash-item-type": item.itemType,
        },
      },
      el(
        "div",
        { cls: "prood-trash-item-head" },
        el("span", {
          cls: "prood-badge",
          text: this.opts.t(`workbench.trash.${item.itemType}`),
        }),
        item.issueKey
          ? el("code", { cls: "prood-key-badge", text: item.issueKey })
          : null,
        el("h3", { cls: "prood-inbox-item-title", text: item.title }),
      ),
      el("p", {
        cls: "prood-count",
        text: this.opts.t("workbench.trash.itemMeta", {
          project: item.projectName,
          date: formatDateTime(this.opts.locale, item.deletedAt),
        }),
      }),
      el(
        "div",
        { cls: "prood-workbench-row" },
        item.canRestore
          ? el("button", {
              cls: "prood-btn-secondary prood-btn-compact",
              text: this.opts.t("workbench.trash.restore"),
              attrs: { "data-trash-restore": item.id },
              disabled: this.busy,
              on: { click: () => void this.restoreItem(item) },
            })
          : null,
        item.canPurge
          ? el("button", {
              cls: "prood-btn-danger prood-btn-compact",
              text: this.opts.t("workbench.trash.purge"),
              attrs: { "data-trash-purge": item.id },
              disabled: this.busy,
              on: { click: () => void this.purgeItem(item) },
            })
          : null,
      ),
    );
  }

  private trashPath(item: TrashItemDto): string {
    return `/api/v1/workspaces/${encodeURIComponent(this.opts.workspaceId)}/trash/${item.itemType}/${encodeURIComponent(item.id)}`;
  }

  private async restoreItem(item: TrashItemDto): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.render();
    const result = await request<RestoreTrashResponse>(
      `${this.trashPath(item)}/restore`,
      "POST",
    );
    if (this.destroyed) return;
    this.busy = false;
    if (!result.ok) {
      this.error = this.alertMessage(result);
      this.render();
      return;
    }
    this.notice = this.opts.t("workbench.trash.restored");
    if (typeof window !== "undefined") {
      try {
        window.dispatchEvent(new CustomEvent("prood:files-refresh"));
      } catch {
        // Ignore in restricted synthetic DOM environments.
      }
    }
    await this.load(true);
  }

  private async purgeItem(item: TrashItemDto): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.render();
    const result = await request<PurgeTrashResponse>(
      this.trashPath(item),
      "DELETE",
    );
    if (this.destroyed) return;
    this.busy = false;
    if (!result.ok) {
      this.error = this.alertMessage(result);
      this.render();
      return;
    }
    this.notice = this.opts.t("workbench.trash.purged");
    await this.load(true);
  }
}

export function createWorkbenchView(
  options: WorkbenchViewOptions,
): WorkbenchViewController {
  return new WorkbenchController(options);
}
