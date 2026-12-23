import type {
  InboxItemDto,
  InboxUnreadCountResponse,
  ProjectDto,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectMessageId,
  TaskPublicId,
  UserId,
  WorkspaceId,
  WorkspaceRole,
} from "@prood/domain";
import { apiRequest } from "../api.js";
import type { CompletionFeedback } from "../completion-feedback.js";
import type { I18nInstance } from "../i18n/messages.js";
import { canWriteProject } from "../project-permissions.js";
import type { ShellView } from "../shell-views.js";
import type { ProodShellElement } from "../shell.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import type { WorkspaceNavigation } from "./navigation.js";
import { PersonalSync } from "./personal-sync.js";
import { PersonalViews, type HomeFilter } from "./personal-views.js";
import { isWorkbenchView } from "./routing.js";
import { type LazyModuleLoader, loadingEl } from "./runtime-context.js";

export interface WorkbenchHostDeps {
  host: ProodShellElement;
  guard: WorkspaceGenerationGuard;
  lazyLoader: LazyModuleLoader;
  navigation: WorkspaceNavigation;
  completionFeedback: CompletionFeedback;
  getActiveUserId: () => UserId | null;
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveView: () => ShellView;
  hasUnsavedTask: (id: TaskPublicId) => boolean;
  getProjects: () => ProjectDto[];
  getSidebarProjects: () => ProjectDto[];
  getFavoriteProjectIds: () => ProjectId[];
  openSearch: (name: string) => void;
  openTaskPane: (taskId: TaskPublicId) => void;
  openProjectMessage: (
    projectId: ProjectId,
    messageId: ProjectMessageId,
  ) => boolean | Promise<boolean> | void;
  openProjectDefault: (projectId: ProjectId) => void;
  openQuickCreate: (
    kind: "task",
    dueOn?: string,
    origin?: "home" | "my-tasks" | "inbox" | "calendar",
    source?: InboxItemDto,
  ) => void;
  openDelivery: (projectId: ProjectId, create: boolean) => void;
  switchView: (view: ShellView, shortcut?: HomeFilter) => void;
  openPortfolio: (id: string) => void;
  openWeeklyWorkload: () => void;
  refreshPortfolioPreferences: () => void;
  refreshSavedSearch: () => void;
  syncUrlState: () => void;
  refreshSidebar: () => void;
  render: () => void;
}

/**
 * Owns personal workbench views (home / my-tasks / inbox / trash),
 * PersonalSync lifecycle, and generation-guarded inbox unread count polling.
 */
export class WorkbenchHost {
  wbMod: typeof import("../workbench-view.js") | null = null;
  readonly personalViews = new PersonalViews();
  personal?: PersonalSync | undefined;
  unreadInboxCount: number | null = null;
  private unreadTimer?: ReturnType<typeof setTimeout> | undefined;
  private readonly deps: WorkbenchHostDeps;

  constructor(deps: WorkbenchHostDeps) {
    this.deps = deps;
  }

  personalFor(user: string, workspace: string): PersonalSync {
    const d = this.deps;
    if (this.personal?.workspace !== workspace || this.personal.user !== user) {
      this.personal?.destroy();
      this.personal = new PersonalSync(user, workspace, d.host.i18n, () => {
        if (d.getActiveWorkspaceId() !== workspace || d.getActiveUserId() !== user) {
          return;
        }
        d.refreshSavedSearch();
        d.refreshPortfolioPreferences();
        if (isWorkbenchView(d.getActiveView())) d.render();
      });
      void this.personal.refresh();
    }
    return this.personal;
  }

  ensureWorkbench(): Promise<void> {
    if (this.wbMod) return Promise.resolve();
    return this.deps.lazyLoader.load("wb", async () => {
      const [mod] = await Promise.all([
        import("../workbench-view.js"),
        this.deps.host.ensureViewMessages(),
      ]);
      await mod.ensureWorkbenchFeature();
      this.wbMod = mod;
    });
  }

  renderWorkbench(
    mode: "home" | "my-tasks" | "inbox" | "trash",
    workspaceId: WorkspaceId,
    workspaceRole: WorkspaceRole | null,
    userId: UserId,
    i18n: I18nInstance,
  ): HTMLElement {
    const d = this.deps;
    if (!this.wbMod) {
      void this.ensureWorkbench();
      return loadingEl(i18n.t);
    }
    return this.wbMod.renderWorkbenchView({
      feedback: d.completionFeedback,
      personal: this.personal,
      onSavedSearch: (name) => d.openSearch(name),
      onBookmarks: () => d.switchView("inbox", "saved"),
      onDelivery: d.openDelivery,
      onInvestmentRoute: (key) => {
        const mount = d.host.ensureMountNodes();
        const activeView = d.getActiveView();
        if (!mount || (activeView !== "home" && activeView !== "inbox")) return;
        const url = new URL(location.href);
        if (key) url.searchParams.set("investment", key);
        else url.searchParams.delete("investment");
        d.navigation.sync(mount, url.pathname + url.search, !!key);
      },
      onPortfolio: (id) => d.openPortfolio(id),
      onWorkload: () => d.openWeeklyWorkload(),
      mode,
      workspaceId,
      workspaceRole,
      userId,
      i18n,
      onOpenTask: (taskId) => d.openTaskPane(taskId),
      onOpenMessage: (projectId, messageId) =>
        d.openProjectMessage(projectId, messageId),
      onNavigate: (view, filter) => d.switchView(view, filter),
      myTasksState: this.personalViews.myTasks,
      onMyTasksChange: (state) => {
        this.personalViews.save(state);
        d.syncUrlState();
      },
      inboxFilter: this.personalViews.inbox,
      onInboxFilterChange: (filter) => {
        this.personalViews.inbox = filter;
        d.syncUrlState();
      },
      inboxCategory: this.personalViews.inboxCategory,
      onInboxCategoryChange: (category) => {
        this.personalViews.inboxCategory = category;
        d.syncUrlState();
      },
      projects: d.getSidebarProjects(),
      favoriteProjectIds: d.getFavoriteProjectIds(),
      ...(d.getProjects().some(canWriteProject)
        ? {
            onCreateTask: (today?: string, origin: "home" | "inbox" = "home") =>
              d.openQuickCreate("task", today || undefined, origin),
            onFollowUp: (item) => d.openQuickCreate("task", undefined, "inbox", item),
            onAddMyTask: (dueOn?: string) =>
              d.openQuickCreate("task", dueOn, "my-tasks"),
          }
        : {}),
      hasUnsavedTask: (id) => d.hasUnsavedTask(id),
      onOpenProject: (projectId) => d.openProjectDefault(projectId),
    });
  }

  scheduleUnreadCount(): void {
    const d = this.deps;
    const workspace = d.getActiveWorkspaceId();
    if (!workspace) return;
    const token = d.guard.begin("unreadCount", "workspace");
    clearTimeout(this.unreadTimer);
    this.unreadTimer = setTimeout(
      async () => {
        if (!d.guard.isCurrent(token) || d.getActiveWorkspaceId() !== workspace) {
          return;
        }
        const result = await apiRequest<InboxUnreadCountResponse>(
          `/api/v1/workspaces/${workspace}/inbox/unread-count`,
        );
        if (
          !d.guard.isCurrent(token) ||
          d.getActiveWorkspaceId() !== workspace ||
          !result.ok
        ) {
          return;
        }
        if (this.unreadInboxCount !== result.data.unreadCount) {
          this.unreadInboxCount = result.data.unreadCount;
          d.refreshSidebar();
        }
      },
      this.unreadInboxCount === null ? 0 : 180,
    );
  }

  applyUnreadCountEvent(detail: { count?: unknown; workspaceId?: string } | undefined): void {
    if (detail?.workspaceId !== this.deps.getActiveWorkspaceId()) return;
    this.cancelUnreadTimer();
    const count = detail.count;
    if (
      typeof count === "number" &&
      Number.isFinite(count) &&
      count !== this.unreadInboxCount
    ) {
      this.unreadInboxCount = count;
      // The workbench has already rendered the new state and restored keyboard focus.
      this.deps.refreshSidebar();
    }
  }

  cancelUnreadTimer(): void {
    this.deps.guard.bumpOp("unreadCount");
    clearTimeout(this.unreadTimer);
    this.unreadTimer = undefined;
  }

  destroyPersonalSync(): void {
    this.personal?.destroy();
    this.personal = undefined;
  }

  clearWorkspaceData(): void {
    this.destroyPersonalSync();
    this.cancelUnreadTimer();
    this.wbMod?.destroyWorkbenchView();
    this.unreadInboxCount = null;
  }

  resetSession(): void {
    this.cancelUnreadTimer();
    this.unreadInboxCount = null;
  }

  confirmMyTaskLeave(): Promise<boolean> | null {
    return this.deps.getActiveView() === "my-tasks"
      ? (this.wbMod?.confirmMyTaskLeave() ?? null)
      : null;
  }

  deferMyTaskLeave(retry: () => void): boolean {
    const pending = this.confirmMyTaskLeave();
    if (!pending) return false;
    const workspace = this.deps.getActiveWorkspaceId();
    const user = this.deps.getActiveUserId();
    void pending.then((allowed) => {
      if (
        allowed &&
        this.deps.host.isConnected &&
        this.deps.getActiveWorkspaceId() === workspace &&
        this.deps.getActiveUserId() === user
      ) {
        retry();
      }
    });
    return true;
  }

  hasMyTaskChanges(): boolean {
    return Boolean(
      this.deps.getActiveView() === "my-tasks" && this.wbMod?.hasMyTaskChanges(),
    );
  }

  refreshWorkbenchView(): void {
    this.wbMod?.refreshWorkbenchView();
  }

  updateHomeProjects(projects: ProjectDto[], favoriteIds: ProjectId[]): void {
    this.wbMod?.updateHomeProjects(projects, favoriteIds);
  }

  myTaskCreationContext():
    | ReturnType<typeof import("../workbench-view.js")["myTaskCreationContext"]>
    | undefined {
    return this.wbMod?.myTaskCreationContext();
  }
}
