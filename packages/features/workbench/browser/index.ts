import type {
  AnswerApprovalRequestResponse,
  ApprovalRequestDetailDto,
  ApprovalRequestDetailResponse,
  ApprovalUnanswerableReason,
  ChangeSetTaskDiffDto,
  HomeSummaryResponse,
  InboxItemDto,
  InboxItemResponse,
  InboxListResponse,
  ListApprovalRequestsResponse,
  MarkAllInboxReadResponse,
  MarkInboxReadResponse,
  MyTasksResponse,
  PendingApprovalRequestDto,
  ProjectDto,
  PurgeTrashResponse,
  ReassignApprovalRequestResponse,
  RestoreTrashResponse,
  TaskApprovalDto,
  TaskApprovalStatus,
  TaskDto,
  TrashItemDto,
  TrashListResponse,
  WorkspaceMemberDto,
  WorkspaceMemberListResponse,
} from "@prood/contracts";
import type {
  LocaleCode,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";

export type WorkbenchMode = "home" | "my-tasks" | "inbox" | "trash";
export type WorkbenchNavigateTarget = "inbox" | "my-tasks";

export interface WorkbenchViewOptions {
  mode: WorkbenchMode;
  workspaceId: WorkspaceId;
  workspaceRole?: WorkspaceRole | null;
  locale: LocaleCode;
  t: (key: string, params?: Record<string, string | number>) => string;
  onOpenTask: (taskId: TaskPublicId) => void;
  onNavigate?: (view: WorkbenchNavigateTarget) => void;
  onOpenProject?: (projectId: ProjectId) => void;
}

export interface WorkbenchViewController {
  element: HTMLElement;
  update(next: WorkbenchViewOptions): void;
  refresh(): void;
  destroy(): void;
}

type ApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; messageKey: string };

interface ElOptions {
  cls?: string;
  text?: string;
  type?: string;
  disabled?: boolean;
  attrs?: Record<string, string | number | boolean | null | undefined>;
  on?: Record<string, (event: Event) => void>;
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options?: ElOptions,
  ...children: Array<Node | string | null | undefined | false>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (tag === "button") {
    node.setAttribute("type", options?.type ?? "button");
  } else if (options?.type) {
    node.setAttribute("type", options.type);
  }
  if (options?.cls) node.className = options.cls;
  if (options?.text !== undefined) node.textContent = options.text;
  if (options?.disabled !== undefined) {
    (node as unknown as { disabled: boolean }).disabled = options.disabled;
  }
  if (options?.attrs) {
    for (const [key, value] of Object.entries(options.attrs)) {
      if (value !== null && value !== undefined && value !== false) {
        node.setAttribute(key, value === true ? "" : String(value));
      }
    }
  }
  if (options?.on) {
    for (const [event, handler] of Object.entries(options.on)) {
      node.addEventListener(event, handler);
    }
  }
  for (const child of children) {
    if (child !== null && child !== undefined && child !== false) {
      node.append(child);
    }
  }
  return node;
}

async function request<T>(
  path: string,
  method = "GET",
  body?: unknown,
): Promise<ApiResult<T>> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  try {
    const response = await fetch(path, {
      method,
      credentials: "same-origin",
      ...(body !== undefined
        ? {
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        : {}),
    });
    const parsed = (await response.json().catch(() => null)) as
      | (T & { error?: { code?: unknown; messageKey?: unknown } })
      | null;
    if (response.ok && parsed) {
      return { ok: true, data: parsed as T };
    }
    const error = parsed?.error;
    return {
      ok: false,
      status: response.status,
      code: typeof error?.code === "string" ? error.code : "INTERNAL_ERROR",
      messageKey:
        typeof error?.messageKey === "string"
          ? error.messageKey
          : response.status >= 500
            ? "auth.serverError"
            : "error.generic",
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
}

type ModeData =
  | { mode: "home"; home: HomeSummaryResponse }
  | { mode: "my-tasks"; myTasks: MyTasksResponse }
  | {
      mode: "inbox";
      inbox: InboxListResponse;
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

const INBOX_KIND_KEYS: Record<InboxItemDto["kind"], string> = {
  mention: "workbench.inbox.kind.mention",
  comment: "workbench.inbox.kind.comment",
  approval_requested: "workbench.inbox.kind.approvalRequested",
  approval_decided: "workbench.inbox.kind.approvalDecided",
  task_assigned: "workbench.inbox.kind.taskAssigned",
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

function compareNullableDate(a: string | null, b: string | null): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

class WorkbenchController implements WorkbenchViewController {
  readonly element: HTMLElement;
  private opts: WorkbenchViewOptions;
  private data: ModeData | null = null;
  private loading = true;
  private error = "";
  private notice = "";
  private busy = false;
  private inboxFilter: "unread" | "all" = "all";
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
  private destroyed = false;
  private hasRendered = false;
  private lastRenderState = {
    busy: false,
    loading: true,
    error: "",
    notice: "",
  };

  private readonly refreshListener = (): void => {
    if (this.destroyed) return;
    void this.load(true);
  };

  constructor(options: WorkbenchViewOptions) {
    this.opts = options;
    this.element = el("section", {
      cls: "prood-workbench",
      attrs: { "data-workbench-view": options.mode },
    });
    if (typeof window !== "undefined") {
      window.addEventListener("prood:workbench-refresh", this.refreshListener);
    }
    void this.load();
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
      this.data = null;
      this.loading = true;
      this.error = "";
      this.notice = "";
      this.inboxFilter = "all";
      this.expandedDueChanges.clear();
      this.expandedChangeSets.clear();
      this.loadingChangeSets.clear();
      this.changeSetDetails.clear();
      this.reassignSlotKey = null;
      this.reassignToUserId = "";
      this.reassignReason = "";
      this.pendingFocus = null;
      void this.load();
      return;
    }
    if (roleChanged) {
      void this.load(true);
    }
    this.render();
  }

  refresh(): void {
    void this.load(true);
  }

  destroy(): void {
    this.destroyed = true;
    this.seq += 1;
    if (typeof window !== "undefined") {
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

  private async fetchMode(mode: WorkbenchMode): Promise<ApiResult<ModeData>> {
    const base = `/api/v1/workspaces/${encodeURIComponent(this.opts.workspaceId)}`;
    if (mode === "home") {
      const res = await request<HomeSummaryResponse>(`${base}/home`);
      return res.ok ? { ok: true, data: { mode, home: res.data } } : res;
    }
    if (mode === "my-tasks") {
      const res = await request<MyTasksResponse>(`${base}/my-tasks`);
      return res.ok ? { ok: true, data: { mode, myTasks: res.data } } : res;
    }
    if (mode === "inbox") {
      const wsQuery = `?workspaceId=${encodeURIComponent(this.opts.workspaceId)}`;
      const isAdmin = this.opts.workspaceRole === "admin";
      const [inboxRes, approvalRes, wsApprovalsRes, membersRes] =
        await Promise.all([
          request<InboxListResponse>(`${base}/inbox`),
          request<ListApprovalRequestsResponse>(
            `/api/v1/approval-requests${wsQuery}`,
          ),
          isAdmin
            ? request<ListApprovalRequestsResponse>(
                `/api/v1/approval-requests${wsQuery}&scope=workspace`,
              )
            : Promise.resolve(null),
          isAdmin
            ? request<WorkspaceMemberListResponse>(`${base}/members`)
            : Promise.resolve(null),
        ]);
      if (!inboxRes.ok) {
        return inboxRes;
      }
      return {
        ok: true,
        data: {
          mode,
          inbox: inboxRes.data,
          approvalRequests: approvalRes.ok ? approvalRes.data.items : [],
          workspaceApprovals:
            wsApprovalsRes && wsApprovalsRes.ok ? wsApprovalsRes.data.items : [],
          workspaceMembers:
            membersRes && membersRes.ok ? membersRes.data.members : [],
        },
      };
    }
    const res = await request<TrashListResponse>(`${base}/trash`);
    return res.ok ? { ok: true, data: { mode, trash: res.data } } : res;
  }

  private async load(silent = false): Promise<void> {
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
      "data-inbox-read",
      "data-inbox-filter",
      "data-inbox-mark-all",
      "data-workbench-refresh",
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
    nodes.push(
      el(
        "div",
        { cls: "prood-workbench-head" },
        el("h1", { cls: "prood-view-title", text: title }),
        el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          text: this.opts.t("workbench.refresh"),
          attrs: { "data-workbench-refresh": true },
          disabled: this.loading,
          on: { click: () => this.refresh() },
        }),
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
    window.dispatchEvent(new CustomEvent("prood:inbox-unread", { detail: { count } }));
  }

  private renderData(data: ModeData): Array<Node | null> {
    if (data.mode === "home") {
      this.emitInboxUnread(data.home.unreadInboxCount);
      return this.renderHome(data.home);
    }
    if (data.mode === "my-tasks") return this.renderMyTasks(data.myTasks);
    if (data.mode === "inbox") {
      this.emitInboxUnread(data.inbox.unreadCount);
      return this.renderInbox(
        data.inbox,
        data.approvalRequests,
        data.workspaceApprovals,
        data.workspaceMembers,
      );
    }
    return this.renderTrash(data.trash);
  }

  private section(
    title: string,
    children: Array<Node | null>,
    emptyText: string,
    extraCls?: string,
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
          text: String(present.length),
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

  private homeKpiCard(opts: {
    label: string;
    value: number;
    caption?: string;
    tone?: "neutral" | "danger" | "warning";
    valueClass?: string;
    attrs?: Record<string, string | number | boolean | null | undefined>;
    onClick?: () => void;
  }): HTMLElement {
    const tone = opts.tone ?? "neutral";
    const toneClass =
      tone === "danger" && opts.value > 0
        ? " is-danger"
        : tone === "warning" && opts.value > 0
          ? " is-warning"
          : "";
    const interactive = typeof opts.onClick === "function";
    const valueCls = [
      `prood-home-kpi-value${toneClass}`,
      opts.valueClass ?? "",
    ]
      .filter(Boolean)
      .join(" ");
    return el(
      interactive ? "button" : "div",
      {
        cls: interactive
          ? "prood-home-kpi prood-home-kpi--interactive"
          : "prood-home-kpi",
        ...(opts.attrs ? { attrs: opts.attrs } : {}),
        ...(interactive && opts.onClick ? { on: { click: opts.onClick } } : {}),
      },
      el(
        "div",
        { cls: "prood-home-kpi-top" },
        el("span", { cls: "prood-home-kpi-label", text: opts.label }),
        interactive
          ? el("span", {
              cls: "prood-home-kpi-arrow",
              attrs: { "aria-hidden": "true" },
              text: "→",
            })
          : null,
      ),
      el("span", {
        cls: valueCls,
        text: String(opts.value),
      }),
      opts.caption
        ? el("span", { cls: "prood-home-kpi-caption", text: opts.caption })
        : null,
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

  private taskButton(task: TaskDto): HTMLElement {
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
      task.dueOn
        ? el("span", {
            cls: "prood-workbench-meta",
            text: this.opts.t("workbench.dueOn", { date: task.dueOn }),
          })
        : null,
      this.approvalBadge(task.approvalStatus),
    );
  }

  private renderHome(home: HomeSummaryResponse): Array<Node | null> {
    const openTask = (task: TaskDto): HTMLElement =>
      this.taskButton(task);
    const earliestDue = (tasks: readonly TaskDto[]): string | null => {
      let earliest: string | null = null;
      for (const t of tasks) {
        if (t.dueOn && (earliest === null || t.dueOn < earliest)) {
          earliest = t.dueOn;
        }
      }
      return earliest;
    };
    const earliestOverdue = earliestDue(home.myOverdueTasks);
    const earliestDueSoon = earliestDue(home.myTasksDueSoon);
    const onNavigate = this.opts.onNavigate;
    return [
      el(
        "div",
        { cls: "prood-home-kpis" },
        this.homeKpiCard({
          label: this.opts.t("workbench.home.overdue"),
          value: home.myOverdueTasks.length,
          caption: earliestOverdue
            ? this.opts.t("workbench.dueOn", { date: earliestOverdue })
            : this.opts.t("workbench.home.noOverdue"),
          tone: "danger",
          attrs: { "data-workbench-kpi": "overdue" },
          ...(onNavigate ? { onClick: () => onNavigate("my-tasks") } : {}),
        }),
        this.homeKpiCard({
          label: this.opts.t("workbench.home.dueSoon"),
          value: home.myTasksDueSoon.length,
          caption: earliestDueSoon
            ? this.opts.t("workbench.dueOn", { date: earliestDueSoon })
            : this.opts.t("workbench.home.noDueSoon"),
          attrs: { "data-workbench-kpi": "due-soon" },
          ...(onNavigate ? { onClick: () => onNavigate("my-tasks") } : {}),
        }),
        this.homeKpiCard({
          label: this.opts.t("workbench.home.pendingForMe"),
          value: home.pendingApprovalsForMe.length,
          caption:
            home.pendingApprovalsForMe.length > 0
              ? this.opts.t("workbench.inbox.title")
              : this.opts.t("workbench.home.noApprovals"),
          tone: "warning",
          attrs: { "data-workbench-kpi": "approvals" },
          ...(onNavigate ? { onClick: () => onNavigate("inbox") } : {}),
        }),
        this.homeKpiCard({
          label: this.opts.t("workbench.home.unread"),
          value: home.unreadInboxCount,
          caption: this.opts.t("workbench.home.unreadCta", {
            count: home.unreadInboxCount,
          }),
          valueClass: "prood-workbench-unread-count",
          attrs: { "data-workbench-inbox-link": true },
          onClick: () => onNavigate?.("inbox"),
        }),
      ),
      el(
        "div",
        { cls: "prood-workbench-grid prood-workbench-grid--home" },
        this.section(
          this.opts.t("workbench.home.overdue"),
          home.myOverdueTasks.map(openTask),
          this.opts.t("workbench.home.noOverdue"),
          "prood-workbench-section--primary",
        ),
        this.section(
          this.opts.t("workbench.home.dueSoon"),
          home.myTasksDueSoon.map(openTask),
          this.opts.t("workbench.home.noDueSoon"),
          "prood-workbench-section--primary",
        ),
        this.section(
          this.opts.t("workbench.home.projects"),
          home.recentProjects.map((project) => this.projectRow(project)),
          this.opts.t("workbench.home.noProjects"),
          "prood-workbench-section--primary",
        ),
        this.section(
          this.opts.t("workbench.home.pendingForMe"),
          home.pendingApprovalsForMe.map((approval) =>
            this.approvalCard(approval),
          ),
          this.opts.t("workbench.home.noApprovals"),
        ),
        this.section(
          this.opts.t("workbench.home.myRequests"),
          home.myRequestedApprovals.map((approval) =>
            this.approvalCard(approval),
          ),
          this.opts.t("workbench.home.noRequests"),
        ),
      ),
    ];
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
        el("code", { cls: "prood-mono", text: approval.taskId }),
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
      el("button", {
        cls: "prood-btn-secondary prood-btn-compact",
        text: this.opts.t("workbench.approval.openTask"),
        attrs: { "data-workbench-approval-task": approval.taskId },
        on: { click: () => this.opts.onOpenTask(approval.taskId) },
      }),
    );
  }

  private projectRow(project: ProjectDto): HTMLElement {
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
      el(
        "span",
        {
          cls: "prood-project-health-track",
          attrs: { "aria-hidden": "true" },
        },
        el("span", {
          cls: "prood-project-health-fill",
          attrs: { "data-project-status": project.projectStatus ?? "none" },
        }),
      ),
      project.projectStatus
        ? el("span", {
            cls: "prood-project-status-badge",
            attrs: { "data-project-status": project.projectStatus },
            text: this.opts.t(`project.status.${project.projectStatus}`),
          })
        : null,
      el("span", {
        cls: "prood-badge",
        text: this.opts.t(`role.${project.myRole}`),
      }),
    ];
    if (this.opts.onOpenProject) {
      return el(
        "button",
        {
          cls: "prood-workbench-task prood-workbench-project-row",
          attrs: {
            "data-workbench-project": project.id,
            "aria-label": this.opts.t("workbench.openProject", {
              name: project.name,
            }),
          },
          on: { click: () => this.opts.onOpenProject?.(project.id) },
        },
        ...content,
      );
    }
    return el("div", { cls: "prood-workbench-task prood-workbench-project-row" }, ...content);
  }

  private renderMyTasks(data: MyTasksResponse): Array<Node | null> {
    const overdue: TaskDto[] = [];
    const today: TaskDto[] = [];
    const upcoming: TaskDto[] = [];
    const none: TaskDto[] = [];
    const sorted = [...data.tasks].sort((a, b) =>
      compareNullableDate(a.dueOn, b.dueOn),
    );
    for (const task of sorted) {
      if (task.dueOn === null) none.push(task);
      else if (task.dueOn < data.asOfDate) overdue.push(task);
      else if (task.dueOn === data.asOfDate) today.push(task);
      else upcoming.push(task);
    }
    return [
      el("p", {
        cls: "prood-workbench-asof",
        attrs: {
          "data-workbench-timezone": data.timezone,
          "data-workbench-asof": data.asOfDate,
        },
        text: this.opts.t("workbench.timezone", {
          timezone: data.timezone,
          date: data.asOfDate,
        }),
      }),
      el(
        "div",
        { cls: "prood-workbench-grid" },
        this.section(
          this.opts.t("workbench.myTasks.overdue"),
          overdue.map((task) => this.taskButton(task)),
          this.opts.t("workbench.myTasks.emptyGroup"),
        ),
        this.section(
          this.opts.t("workbench.myTasks.today"),
          today.map((task) => this.taskButton(task)),
          this.opts.t("workbench.myTasks.emptyGroup"),
        ),
        this.section(
          this.opts.t("workbench.myTasks.upcoming"),
          upcoming.map((task) => this.taskButton(task)),
          this.opts.t("workbench.myTasks.emptyGroup"),
        ),
        this.section(
          this.opts.t("workbench.myTasks.noDue"),
          none.map((task) => this.taskButton(task)),
          this.opts.t("workbench.myTasks.emptyGroup"),
        ),
      ),
      data.tasks.length === 0
        ? el("p", {
            cls: "prood-count",
            attrs: { "data-workbench-empty": true },
            text: this.opts.t("workbench.myTasks.empty"),
          })
        : null,
    ];
  }

  private renderInbox(
    data: InboxListResponse,
    approvalRequests: PendingApprovalRequestDto[],
    workspaceApprovals: PendingApprovalRequestDto[],
    workspaceMembers: WorkspaceMemberDto[],
  ): Array<Node | null> {
    const items =
      this.inboxFilter === "unread"
        ? data.items.filter((item) => item.readAt === null)
        : data.items;
    const filters = el(
      "div",
      { cls: "prood-workbench-filters" },
      ...(["unread", "all"] as const).map((filter) =>
        el("button", {
          cls:
            this.inboxFilter === filter
              ? "prood-workbench-filter is-active"
              : "prood-workbench-filter",
          text: this.opts.t(
            filter === "unread"
              ? "workbench.inbox.filterUnread"
              : "workbench.inbox.filterAll",
          ),
          attrs: {
            "data-inbox-filter": filter,
            "aria-pressed": this.inboxFilter === filter,
          },
          on: {
            click: () => {
              this.inboxFilter = filter;
              this.render();
            },
          },
        }),
      ),
    );
    const readAll = el("button", {
      cls: "prood-btn-secondary prood-btn-compact",
      text: this.opts.t("workbench.inbox.markAllRead"),
      attrs: { "data-inbox-read-all": true },
      disabled: this.busy || data.unreadCount === 0,
      on: { click: () => void this.markAllInboxRead() },
    });
    return [
      el(
        "div",
        { cls: "prood-workbench-head" },
        filters,
        el("span", {
          cls: "prood-badge",
          attrs: { "data-inbox-unread-count": data.unreadCount },
          text: this.opts.t("workbench.inbox.unreadCount", {
            count: data.unreadCount,
          }),
        }),
        readAll,
      ),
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
        : null,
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
      this.section(
        this.opts.t("workbench.inbox.title"),
        items.map((item) => this.inboxRow(item)),
        this.opts.t(
          this.inboxFilter === "unread"
            ? "workbench.inbox.emptyUnread"
            : "workbench.inbox.empty",
        ),
      ),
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

  private inboxRow(item: InboxItemDto): HTMLElement {
    const unread = item.readAt === null;
    return el(
      "article",
      {
        cls: unread ? "prood-inbox-item is-unread" : "prood-inbox-item",
        attrs: {
          "data-inbox-item": item.id,
          "data-inbox-unread": unread ? "true" : "false",
        },
      },
      el(
        "div",
        { cls: "prood-inbox-item-head" },
        el("span", {
          cls: "prood-badge",
          text: this.opts.t(INBOX_KIND_KEYS[item.kind]),
        }),
        el("h3", { cls: "prood-inbox-item-title", text: item.title }),
      ),
      el("p", {
        cls: "prood-count",
        text: this.opts.t("workbench.inbox.itemMeta", {
          actor: item.actorDisplayName ?? item.actorUserId ?? "—",
          date: formatDateTime(this.opts.locale, item.createdAt),
        }),
      }),
      item.bodyPreview
        ? el("p", {
            cls: "prood-inbox-item-preview",
            text: item.bodyPreview,
          })
        : null,
      el(
        "div",
        { cls: "prood-workbench-row" },
        unread
          ? el("button", {
              cls: "prood-btn-secondary prood-btn-compact",
              text: this.opts.t("workbench.inbox.markRead"),
              attrs: { "data-inbox-read": item.id },
              disabled: this.busy,
              on: { click: () => void this.markInboxRead(item) },
            })
          : null,
        item.taskId
          ? el("button", {
              cls: "prood-btn-primary prood-btn-compact",
              text: this.opts.t("workbench.inbox.openTask"),
              attrs: { "data-inbox-open": item.id },
              disabled: this.busy,
              on: { click: () => void this.openInboxItem(item) },
            })
          : null,
      ),
    );
  }

  private async markInboxRead(item: InboxItemDto): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.render();
    const base = `/api/v1/workspaces/${encodeURIComponent(this.opts.workspaceId)}/inbox`;
    const result = await request<MarkInboxReadResponse>(
      `${base}/${encodeURIComponent(item.id)}/read`,
      "POST",
    );
    if (this.destroyed) return;
    this.busy = false;
    if (!result.ok) {
      this.error = this.alertMessage(result);
      this.render();
      return;
    }
    this.notice = this.opts.t("workbench.inbox.markedRead");
    await this.load(true);
  }

  private async markAllInboxRead(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.render();
    const base = `/api/v1/workspaces/${encodeURIComponent(this.opts.workspaceId)}/inbox`;
    const result = await request<MarkAllInboxReadResponse>(
      `${base}/read-all`,
      "POST",
    );
    if (this.destroyed) return;
    this.busy = false;
    if (!result.ok) {
      this.error = this.alertMessage(result);
      this.render();
      return;
    }
    this.notice = this.opts.t("workbench.inbox.readAllDone", {
      count: result.data.updatedCount,
    });
    await this.load(true);
  }

  private async openInboxItem(item: InboxItemDto): Promise<void> {
    if (this.busy || !item.taskId) return;
    this.busy = true;
    this.error = "";
    this.render();
    const base = `/api/v1/workspaces/${encodeURIComponent(this.opts.workspaceId)}/inbox`;
    const detail = await request<InboxItemResponse>(
      `${base}/${encodeURIComponent(item.id)}`,
    );
    if (this.destroyed) return;
    this.busy = false;
    if (!detail.ok) {
      const accessError =
        detail.status === 404
          ? this.opts.t("workbench.inbox.accessDenied")
          : "";
      this.error = accessError || this.alertMessage(detail);
      this.render();
      if (detail.status === 404) {
        void this.load(true).then(() => {
          if (this.destroyed) return;
          this.error = accessError;
          this.render();
        });
      }
      return;
    }
    if (detail.data.item.readAt === null) {
      await request<MarkInboxReadResponse>(
        `${base}/${encodeURIComponent(item.id)}/read`,
        "POST",
      );
    }
    if (this.destroyed) return;
    const taskId = detail.data.item.taskId;
    if (taskId) {
      this.opts.onOpenTask(taskId);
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
