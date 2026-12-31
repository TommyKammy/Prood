import { submissionKey } from "../submission-key.js";
import type {
  ProjectDto,
  ProjectTabSettings,
  ProjectViewLayoutDto,
  ProjectViewTabDto,
  SaveProjectTabsRequest,
} from "@prood/contracts";
import {
  PROJECT_TAB_KEYS,
  resolveProjectTabs,
  type ProjectId,
  type ProjectViewKind,
  type ProjectViewTabId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { TaskFilterState } from "../api.js";
import type { I18nInstance } from "../i18n/messages.js";
import { canWriteProject } from "../project-permissions.js";
import {
  createProjectViewTab,
  deleteProjectViewTab,
  listProjectViewTabs,
  reorderProjectViewTabs,
  saveProjectTabs,
  taskFiltersToViewTabFilters,
  updateProjectViewTab,
  viewKindSupportsFilters,
  viewTabFiltersToTaskFilters,
  type BuiltinProjectTabView,
} from "../project-view-data.js";
import type { ShellView } from "../shell-views.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import {
  DEFAULT_TASK_FILTERS,
  hasActiveTaskFilters,
  isFilterView,
  isProjectView,
  sameTaskFilters,
  sortViewTabs,
} from "./routing.js";
import {
  loadingEl,
  translateApiError,
  type ColumnSave,
} from "./runtime-context.js";

export interface ViewTabsControllerDeps {
  guard: WorkspaceGenerationGuard;
  getI18n: () => I18nInstance;
  getEnsureMountNodes: () => HTMLElement | null;
  getHostElement: () => HTMLElement;
  getActiveUserId: () => UserId | null;
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveProjectId: () => ProjectId | null;
  getActiveView: () => ShellView;
  setActiveView: (view: ShellView) => void;
  getActiveTaskId: () => string | null;
  hasUnsavedTaskPane: () => boolean;
  getTaskFilters: () => TaskFilterState;
  setTaskFilters: (filters: TaskFilterState) => void;
  getProjects: () => readonly ProjectDto[];
  setVisibleTaskIds: (ids: null) => void;
  getRouteExplicitView: () => boolean;
  setRouteExplicitView: (explicit: boolean) => void;
  clearFeedback: () => void;
  syncUrlState: (push?: boolean) => void;
  syncRealtime: () => void;
  render: () => void;
  ensureActiveView: () => Promise<void>;
  loadProjectData: (projectId: ProjectId) => Promise<void>;
  reloadViewTabs: (force?: boolean) => Promise<boolean | undefined>;
  deferMyTaskLeave: (retry: () => void) => boolean;
}

/**
 * Owns project view tab bar state, custom view tab CRUD, tab settings
 * revision handling, and serialized view-layout persistence.
 */
export class ViewTabsController {
  tabUI?: typeof import("../project-view-tabs.js");
  viewTabs: ProjectViewTabDto[] = [];
  tabSettings?: ProjectTabSettings | undefined;
  tabUndo?: SaveProjectTabsRequest | undefined;
  pendingTabs:
    | { latest: SaveProjectTabsRequest; focus: string | undefined }
    | undefined;
  retryTabs = false;
  tabNotice = "";
  viewTabsLoadedFor: ProjectId | null = null;
  viewTabsError = "";
  viewTabsLoading = false;
  // A live catalog refresh acknowledges a read, never a failed layout write.
  private layoutConflictTabId: ProjectViewTabId | null = null;
  private viewerBoardVersion: number | null = null;
  private activeTabId: ProjectViewTabId | null = null;
  get activeCustomViewTabId(): ProjectViewTabId | null {
    return this.activeTabId;
  }
  set activeCustomViewTabId(id: ProjectViewTabId | null) {
    if (this.activeTabId !== id) {
      this.layoutConflictTabId = null;
      this.viewerBoardVersion = null;
    }
    this.activeTabId = id;
  }
  viewTabFormOpen = false;
  private savingBoardView = false;
  viewTabNameDraft = "";
  viewTabKindDraft: ProjectViewKind = "list";
  viewTabIconDraft = "";
  viewTabSaveFilters = true;
  viewTabMakeDefault = false;
  viewTabSubmitting = false;
  renamingViewTabId: ProjectViewTabId | null = null;
  renameViewTabDraft = "";
  renameViewTabIconDraft = "";
  allowDefaultViewTab = false;
  defaultAppliedForProject: ProjectId | null = null;
  activeViewLayout: ProjectViewLayoutDto = {};

  private layoutSaveLoopId = 0;
  private nextLayoutSaveLoopId = 0;
  private readonly columnSaves = new WeakMap<ProjectViewLayoutDto, ColumnSave>();
  private readonly pendingLayoutSaves = new Map<
    ProjectViewTabId,
    ProjectViewLayoutDto
  >();
  private readonly conflictedLayouts = new Set<ProjectViewTabId>();

  get layoutLocked(): boolean {
    return !!this.activeCustomViewTabId && this.conflictedLayouts.has(this.activeCustomViewTabId);
  }

  private inFlightLayoutSave: {
    tabId: ProjectViewTabId;
    layout: ProjectViewLayoutDto;
  } | null = null;
  private readonly deps: ViewTabsControllerDeps;

  constructor(deps: ViewTabsControllerDeps) {
    this.deps = deps;
  }

  async ensureTabUI(): Promise<void> {
    if (!this.tabUI) {
      this.tabUI = await import("../project-view-tabs.js");
    }
  }

  clearPendingLayoutSaveState(): void {
    this.viewerBoardVersion = null;
    this.layoutSaveLoopId = 0;
    this.pendingLayoutSaves.clear();
    this.layoutConflictTabId = null;
    this.conflictedLayouts.clear();
    this.inFlightLayoutSave = null;
  }

  private resetCreateForm(): void {
    this.viewTabFormOpen = false;
    this.savingBoardView = false;
    this.viewTabNameDraft = "";
    this.viewTabIconDraft = "";
    this.viewTabMakeDefault = false;
    this.viewTabSaveFilters = true;
  }

  clearDraftsOnAuthorityChange(): void {
    this.resetCreateForm();
    this.renamingViewTabId = null;
    this.renameViewTabDraft = "";
    this.renameViewTabIconDraft = "";
    this.pendingTabs = undefined;
    this.viewTabSubmitting = false;
  }

  clearPendingMutations(): void {
    this.pendingTabs = undefined;
    this.viewTabSubmitting = false;
    this.viewTabsLoading = false;
    this.clearPendingLayoutSaveState();
  }

  clearProjectViewTabs(): void {
    this.viewTabs = [];
    this.tabSettings = this.tabUndo = undefined;
    this.pendingTabs = undefined;
    this.retryTabs = false;
    this.tabNotice = "";
    this.viewTabsLoadedFor = null;
    this.viewTabsError = "";
    this.resetCreateForm();
    this.renamingViewTabId = null;
    this.renameViewTabDraft = "";
    this.renameViewTabIconDraft = "";
    this.activeViewLayout = {};
    this.clearPendingLayoutSaveState();
  }

  resetWorkspace(): void {
    this.viewTabs = [];
    this.tabSettings = this.tabUndo = undefined;
    this.pendingTabs = undefined;
    this.retryTabs = false;
    this.tabNotice = "";
    this.viewTabsLoadedFor = null;
    this.viewTabsError = "";
    this.viewTabsLoading = false;
    this.activeCustomViewTabId = null;
  }

  resetSession(): void {
    this.resetWorkspace();
    this.defaultAppliedForProject = null;
    this.allowDefaultViewTab = false;
  }

  renderViewTabs(project: ProjectDto): HTMLElement {
    const d = this.deps;
    // The board save action belongs to the built-in board that opened it.
    if (this.savingBoardView && (d.getActiveView() !== "board" || this.activeCustomViewTabId)) {
      this.resetCreateForm();
    }
    const committed =
      this.viewTabsLoadedFor === project.id ? this.tabSettings : undefined;
    const pending = this.pendingTabs?.latest;
    const savingPersonal = pending?.scope === "personal";
    const settings =
      committed && savingPersonal
        ? { ...committed, personal: pending.layout }
        : committed;
    const undo = this.tabUndo;
    if (!this.tabUI) return loadingEl(d.getI18n().t);
    const bar = this.tabUI.renderProjectViewTabs({
      settings,
      notice: this.tabNotice,
      savingPersonal: savingPersonal && !this.retryTabs,
      retryLoad: this.retryTabs
        ? () => {
            void d.reloadViewTabs(true);
          }
        : undefined,
      onSaveLayout: (change, focus) => {
        if (settings && project.id === d.getActiveProjectId()) {
          void this.saveTabSettings(
            { ...change, expectedRevision: settings.revision },
            focus,
          );
        }
      },
      undoShared: undo?.scope === "shared",
      undo:
        undo && settings?.revision === undo.expectedRevision
          ? () => {
              if (project.id === d.getActiveProjectId()) {
                void this.saveTabSettings(undo);
              }
            }
          : undefined,
      i18n: d.getI18n(),
      tabs: this.viewTabs.filter((tab) => tab.projectId === project.id),
      activeView: isProjectView(d.getActiveView()) ? d.getActiveView() as BuiltinProjectTabView : "list",
      activeCustomTabId: this.activeCustomViewTabId,
      canManage: canWriteProject(project),
      loading: this.viewTabsLoading,
      error: this.retryTabs
        ? d.getI18n().t("viewTabs.loadError")
        : this.viewTabsError || (this.layoutConflictTabId ? d.getI18n().t("viewTabs.layoutConflict") : ""),
      formOpen: this.viewTabFormOpen,
      nameDraft: this.viewTabNameDraft,
      kindDraft: this.viewTabKindDraft,
      iconDraft: this.viewTabIconDraft,
      saveFilters: this.viewTabSaveFilters,
      makeDefault: this.viewTabMakeDefault,
      renamingTabId: this.renamingViewTabId,
      renameDraft: this.renameViewTabDraft,
      renameIconDraft: this.renameViewTabIconDraft,
      submitting: this.viewTabSubmitting || this.retryTabs,
      onSelectBuiltin: (kind) => this.selectBuiltinView(kind),
      onSelectTab: (tab) => this.selectCustomViewTab(tab),
      onToggleForm: () => {
        if (this.viewTabFormOpen) {
          this.resetCreateForm();
        } else {
          this.viewTabFormOpen = true;
          this.viewTabKindDraft = d.getActiveView() === "board" ? "board" : "list";
        }
        this.viewTabsError = "";
        d.render();
      },
      onNameChange: (name) => {
        this.viewTabNameDraft = name;
      },
      onKindChange: (kind) => {
        this.viewTabKindDraft = kind;
      },
      onIconChange: (icon) => {
        this.viewTabIconDraft = icon;
      },
      onSaveFiltersChange: (checked) => {
        this.viewTabSaveFilters = checked;
      },
      onMakeDefaultChange: (checked) => {
        this.viewTabMakeDefault = checked;
      },
      onSubmit: () => void this.submitCreateViewTab(),
      onCancelForm: () => {
        this.resetCreateForm();
        this.viewTabsError = "";
        d.render();
      },
      onStartRename: (tab) => {
        this.renamingViewTabId = tab.id;
        this.renameViewTabDraft = tab.name;
        this.renameViewTabIconDraft = tab.icon ?? "";
        this.viewTabsError = "";
        d.render();
      },
      onRenameDraftChange: (name) => {
        this.renameViewTabDraft = name;
      },
      onRenameIconChange: (icon) => {
        this.renameViewTabIconDraft = icon;
      },
      onRenameSubmit: (tab) => void this.submitRenameViewTab(tab),
      onCancelRename: () => {
        this.renamingViewTabId = null;
        this.renameViewTabDraft = "";
        this.renameViewTabIconDraft = "";
        d.render();
      },
      onMove: (tab, direction) => void this.moveViewTab(tab, direction),
      onMakeDefault: (tab) => void this.makeViewTabDefault(tab),
      onDelete: (tab) => void this.removeViewTab(tab),
    });
    bar.dataset.tabProject = project.id;
    bar.dataset.tabView = this.activeCustomViewTabId ?? d.getActiveView();
    if (settings) bar.dataset.tabRevision = settings.revision;
    if (this.viewTabSubmitting) bar.setAttribute("aria-busy", "true");
    queueMicrotask(() => {
      if (!bar.isConnected) return;
      const active = bar.querySelector<HTMLElement>('[aria-selected="true"]');
      const strip = bar.querySelector<HTMLElement>(".prood-view-tab-list");
      if (active && strip) {
        const a = active.getBoundingClientRect();
        const s = strip.getBoundingClientRect();
        if (a.right > s.right) strip.scrollLeft += a.right - s.right;
        if (a.left < s.left) strip.scrollLeft -= s.left - a.left;
      }
    });
    return bar;
  }

  // Initial reads, retries and live catalog refreshes share the same one-shot
  // decision. A failed read must not consume the pending default.
  applyPendingProjectDefault(projectId: ProjectId): boolean {
    const d = this.deps;
    if (
      !this.allowDefaultViewTab ||
      d.getRouteExplicitView() ||
      this.activeCustomViewTabId ||
      this.defaultAppliedForProject === projectId ||
      this.viewTabsLoadedFor !== projectId ||
      this.retryTabs ||
      this.viewTabsLoading
    ) {
      return false;
    }
    const settings = this.tabSettings;
    const key = resolveProjectTabs(
      this.viewTabs,
      settings?.personal,
      settings?.shared,
    ).defaultKey;
    const saved = this.viewTabs.find((tab) => tab.id === key);
    const filtered = hasActiveTaskFilters(d.getTaskFilters());
    // A filtered link must remain reproducible on reload. A saved tab would
    // reapply its own filters, so use its underlying view for an explicit query.
    const defaultTab = filtered ? undefined : saved;
    const kind = saved?.viewKind ?? PROJECT_TAB_KEYS.find((k) => k === key);
    const builtin = filtered && kind && !isFilterView(kind) ? "list" : kind;
    this.defaultAppliedForProject = projectId;
    if (
      !d.getActiveTaskId() &&
      (defaultTab || (builtin && builtin !== d.getActiveView()))
    ) {
      d.setActiveView(defaultTab?.viewKind ?? builtin!);
      if (defaultTab) {
        d.setTaskFilters(viewTabFiltersToTaskFilters(defaultTab.filters));
      }
      this.activeViewLayout = defaultTab ? this.resolveTabLayout(defaultTab) : {};
      this.activeCustomViewTabId = defaultTab?.id ?? null;
      d.syncUrlState();
      void d.ensureActiveView();
      return true;
    }
    return false;
  }

  selectBuiltinView(kind: BuiltinProjectTabView): void {
    const d = this.deps;
    // The list may still be a placeholder while the default is loading.
    // Selecting it explicitly takes precedence even if the view does not change.
    if (d.getActiveView() === kind && this.activeCustomViewTabId === null) {
      this.allowDefaultViewTab = false;
      return;
    }
    if (d.deferMyTaskLeave(() => this.selectBuiltinView(kind))) return;
    if (
      kind === "board" &&
      d.getActiveView() === "board" &&
      this.activeCustomViewTabId
    ) {
      // Leaving a saved board explicitly must not transfer its private conditions.
      d.setTaskFilters({ ...DEFAULT_TASK_FILTERS });
    }
    d.guard.bumpOp("noteNavigation");
    d.guard.bumpOp("routeNavigation");
    d.setActiveView(kind);
    this.activeCustomViewTabId = null;
    this.activeViewLayout = {};
    d.setVisibleTaskIds(null);
    this.allowDefaultViewTab = false;
    d.clearFeedback();
    d.syncUrlState(true);
    d.syncRealtime();
    d.render();
    void d.ensureActiveView();
    const projectId = d.getActiveProjectId();
    if (projectId) void d.loadProjectData(projectId);
  }

  selectCustomViewTab(tab: ProjectViewTabDto): void {
    const d = this.deps;
    if (d.hasUnsavedTaskPane()) return;
    if (tab.projectId !== d.getActiveProjectId()) return;
    if (d.deferMyTaskLeave(() => this.selectCustomViewTab(tab))) return;
    const changed = this.activeCustomViewTabId !== tab.id;
    d.guard.bumpOp("noteNavigation");
    d.guard.bumpOp("routeNavigation");
    d.setActiveView(tab.viewKind);
    d.setTaskFilters(viewTabFiltersToTaskFilters(tab.filters));
    this.activeViewLayout = this.resolveTabLayout(tab);
    d.setVisibleTaskIds(null);
    this.activeCustomViewTabId = tab.id;
    this.allowDefaultViewTab = false;
    d.setRouteExplicitView(true);
    d.clearFeedback();
    d.syncUrlState(changed);
    d.syncRealtime();
    d.render();
    void d.ensureActiveView();
    const projectId = d.getActiveProjectId();
    if (projectId) void d.loadProjectData(projectId);
  }

  openBoardSave(layout: ProjectViewLayoutDto): void {
    const d = this.deps;
    if (this.viewTabSubmitting || this.activeCustomViewTabId || d.getActiveView() !== "board") return;
    this.activeViewLayout = layout;
    this.viewTabKindDraft = "board";
    this.viewTabFormOpen = true;
    this.savingBoardView = true;
    this.viewTabsError = "";
    d.render();
    queueMicrotask(() => d.getHostElement().querySelector<HTMLInputElement>("[data-view-tab-name-input]")?.focus());
  }

  async submitCreateViewTab(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    if (!workspaceId || !projectId || this.viewTabSubmitting) return;
    const name = this.viewTabNameDraft.trim();
    if (!name) return;
    const token = d.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    d.render();
    const icon = this.viewTabIconDraft.trim();
    const copyFrom =
      d.getActiveView() === "list" && this.viewTabKindDraft === "list"
        ? (this.activeCustomViewTabId ?? "list")
        : null;
    const payload = {
      name,
      viewKind: this.viewTabKindDraft,
      ...(icon ? { icon } : {}),
      ...(this.viewTabSaveFilters && viewKindSupportsFilters(this.viewTabKindDraft)
        ? { filters: taskFiltersToViewTabFilters(d.getTaskFilters()) }
        : {}),
      ...((this.viewTabKindDraft === "list" || this.viewTabKindDraft === "board") &&
      this.viewTabKindDraft === d.getActiveView() &&
      Object.keys(this.activeViewLayout).length > 0
        ? { layout: this.activeViewLayout }
        : {}),
      isDefault: this.viewTabMakeDefault,
    };
    const submission = submissionKey("project-view", [d.getActiveUserId(), workspaceId, projectId, payload]);
    const res = await createProjectViewTab(projectId, { ...payload, idempotencyKey: submission.key });
    submission.settle(res);
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError = translateApiError(d.getI18n(), res.messageKey);
      d.render();
      return;
    }
    const selectBoard = this.savingBoardView && res.data.tab.viewKind === "board";
    this.resetCreateForm();
    // A new tab inherits the creator's private presentation only in this browser.
    const userId = d.getActiveUserId();
    if (copyFrom && userId) {
      const prefix = "prood:field-columns:" + userId + ":" + projectId + ":";
      try {
        const stored = localStorage.getItem(prefix + copyFrom);
        if (stored) localStorage.setItem(prefix + res.data.tab.id, stored);
      } catch {
        this.viewTabsError = d.getI18n().t("cf.storage");
      }
    }
    if (selectBoard && d.getActiveView() === "board" && !this.activeCustomViewTabId) {
      // A realtime refresh may supersede the list request or still predate creation.
      // Select the confirmed tab immediately, invalidating older list responses.
      d.guard.bumpOp("viewTabsLoad");
      this.viewTabsLoading = false;
      const created = res.data.tab;
      this.viewTabs = sortViewTabs([
        ...this.viewTabs.filter(tab => tab.id !== created.id),
        created,
      ]);
      this.selectCustomViewTab(created);
    }
    await d.reloadViewTabs(true);
  }

  async submitRenameViewTab(tab: ProjectViewTabDto): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    const name = this.renameViewTabDraft.trim();
    if (!workspaceId || !projectId || !name || this.viewTabSubmitting) return;
    const nextIcon =
      this.renameViewTabIconDraft.trim() === ""
        ? null
        : this.renameViewTabIconDraft.trim();
    const token = d.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    d.render();
    const res = await updateProjectViewTab(projectId, tab.id, {
      name,
      ...(nextIcon !== (tab.icon ?? null) ? { icon: nextIcon } : {}),
      expectedVersion: tab.version,
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError =
        res.status === 409
          ? d.getI18n().t("viewTabs.conflict")
          : translateApiError(d.getI18n(), res.messageKey);
      if (res.status === 409) await d.reloadViewTabs(true);
      else d.render();
      return;
    }
    this.renamingViewTabId = null;
    this.renameViewTabDraft = "";
    this.renameViewTabIconDraft = "";
    await d.reloadViewTabs(true);
  }

  private focusTabControl(key?: string): void {
    const host = this.deps.getHostElement();
    if (document.activeElement !== document.body && document.activeElement !== host) {
      return;
    }
    const root = this.deps.getEnsureMountNodes();
    const trigger =
      key &&
      root?.querySelector<HTMLButtonElement>(`[data-tab-key="${key}"] [role=tab]`);
    (trigger || root?.querySelector<HTMLButtonElement>("[data-views-more]"))?.focus();
  }

  async saveTabSettings(
    change: SaveProjectTabsRequest,
    focus?: string,
  ): Promise<void> {
    const d = this.deps;
    const project = d.getActiveProjectId();
    const initial = this.tabSettings;
    if (!project || !initial || this.retryTabs) return;
    if (this.viewTabSubmitting) {
      // Each personal edit describes the entire projected layout. A single
      // pending snapshot is enough even for repeated Alt+Arrow keystrokes.
      if (
        change.scope === "personal" &&
        this.pendingTabs?.latest.scope === "personal"
      ) {
        this.pendingTabs.latest = change;
        this.pendingTabs.focus = focus;
        d.render();
        this.focusTabControl(focus);
      }
      return;
    }
    const t = d.getI18n().t;
    const token = d.guard.begin("viewTabMutation", "authority");
    const queue = { latest: change, focus };
    const activeAtStart = this.activeCustomViewTabId ?? d.getActiveView();
    this.pendingTabs = queue;
    this.viewTabSubmitting = true;
    this.viewTabsError = this.tabNotice = "";
    d.render();
    this.focusTabControl(focus);

    let previous = initial;
    let expectedRevision = change.expectedRevision;
    for (;;) {
      const request = queue.latest;
      const response = await saveProjectTabs(project, {
        ...request,
        expectedRevision,
      });
      if (
        !d.guard.isCurrent(token) ||
        project !== d.getActiveProjectId() ||
        this.pendingTabs !== queue
      ) {
        return;
      }
      const saved = response.ok ? response.data.settings : undefined;
      const newerRead =
        this.tabSettings?.revision !== previous.revision &&
        this.tabSettings?.revision !== saved?.revision;
      if (saved && !newerRead) {
        this.tabSettings = saved;
        this.tabUndo =
          request === this.tabUndo
            ? undefined
            : {
                expectedRevision: saved.revision,
                layout: previous[request.scope],
                scope: request.scope,
              };
        if (queue.latest !== request) {
          previous = saved;
          expectedRevision = saved.revision;
          continue;
        }
      }
      this.pendingTabs = undefined;
      this.viewTabSubmitting = false;
      if (!saved || newerRead) {
        if (newerRead || (!response.ok && response.status === 409)) {
          this.tabUndo = undefined;
          const refreshed = await d.reloadViewTabs(true);
          if (!d.guard.isCurrent(token) || project !== d.getActiveProjectId()) {
            return;
          }
          if (refreshed) this.viewTabsError = t("viewTabs.changed");
        } else {
          this.viewTabsError = response.ok
            ? t("viewTabs.loadError")
            : translateApiError(d.getI18n(), response.messageKey);
        }
        d.render();
        this.focusTabControl(queue.focus);
        return;
      }
      // An outstanding snapshot may predate the PUT or include a newer
      // collaborator update. Replace it with a post-commit read in either case.
      if (this.viewTabsLoading) void d.reloadViewTabs(true);
      this.tabNotice = t(
        change.scope === "shared" ? "viewTabs.sharedSaved" : "viewTabs.saved",
      );
      const active = this.activeCustomViewTabId ?? d.getActiveView();
      const next = resolveProjectTabs(this.viewTabs, saved.personal, saved.shared);
      const before = resolveProjectTabs(
        this.viewTabs,
        initial.personal,
        initial.shared,
      );
      if (
        active === activeAtStart &&
        next.hidden.includes(active) &&
        !before.hidden.includes(active) &&
        !d.getActiveTaskId() &&
        !d.hasUnsavedTaskPane()
      ) {
        const key = next.defaultKey ?? "list";
        const tab = this.viewTabs.find((item) => item.id === key);
        if (tab) this.selectCustomViewTab(tab);
        else {
          this.selectBuiltinView(PROJECT_TAB_KEYS.find((k) => k === key) ?? "list");
        }
      } else d.render();
      if (active === activeAtStart) this.focusTabControl(queue.focus);
      return;
    }
  }

  async moveViewTab(
    tab: ProjectViewTabDto,
    direction: -1 | 1,
  ): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    if (!workspaceId || !projectId || this.viewTabSubmitting) return;
    const index = this.viewTabs.findIndex((item) => item.id === tab.id);
    const nextIndex = index + direction;
    if (index < 0 || nextIndex < 0 || nextIndex >= this.viewTabs.length) return;
    const expectedOrder = this.viewTabs.map((item) => item.id);
    const ids = [...expectedOrder];
    [ids[index], ids[nextIndex]] = [ids[nextIndex]!, ids[index]!];
    const token = d.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    d.render();
    const res = await reorderProjectViewTabs(projectId, { tabIds: ids, expectedOrder });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError = translateApiError(d.getI18n(), res.messageKey);
      d.render();
      return;
    }
    this.viewTabsLoading = false;
    d.guard.bumpOp("viewTabsLoad");
    this.viewTabsLoadedFor = projectId;
    this.viewTabs = sortViewTabs(res.data.tabs);
    d.render();
  }

  async makeViewTabDefault(tab: ProjectViewTabDto): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    if (!workspaceId || !projectId || this.viewTabSubmitting || tab.isDefault) {
      return;
    }
    const token = d.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    d.render();
    const res = await updateProjectViewTab(projectId, tab.id, {
      isDefault: true,
      expectedVersion: tab.version,
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError =
        res.status === 409
          ? d.getI18n().t("viewTabs.conflict")
          : translateApiError(d.getI18n(), res.messageKey);
      d.render();
      return;
    }
    await d.reloadViewTabs(true);
  }

  async removeViewTab(tab: ProjectViewTabDto): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    if (!workspaceId || !projectId || this.viewTabSubmitting) return;
    const token = d.guard.begin("viewTabMutation", "authority");
    this.viewTabSubmitting = true;
    this.viewTabsError = "";
    d.render();
    const res = await deleteProjectViewTab(projectId, tab.id, tab.version);
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== projectId
    ) {
      return;
    }
    this.viewTabSubmitting = false;
    if (!res.ok) {
      this.viewTabsError =
        res.status === 409
          ? d.getI18n().t("viewTabs.conflict")
          : translateApiError(d.getI18n(), res.messageKey);
      if (res.status === 409) await d.reloadViewTabs(true);
      else d.render();
      return;
    }
    if (this.activeCustomViewTabId === tab.id) {
      this.activeCustomViewTabId = null;
      this.activeViewLayout = {};
      d.setActiveView("list");
      d.syncUrlState();
    }
    await d.reloadViewTabs(true);
  }

  applyLoadedTabsResult(
    projectId: ProjectId,
    res: Awaited<ReturnType<typeof listProjectViewTabs>> | null,
    useFilter: boolean,
    options: { treat404AsEmpty: boolean },
  ): { shouldReload: boolean } {
    const d = this.deps;
    this.viewTabsLoading = false;
    let shouldReload = false;
    if (res?.ok) {
      this.viewTabsLoadedFor = projectId;
      this.retryTabs = false;
      this.tabSettings = res.data.settings;
      this.viewTabs = sortViewTabs(res.data.tabs);
      this.conflictedLayouts.clear();
      this.viewTabsError = "";
      if (this.activeCustomViewTabId) {
        const matchedTab = this.viewTabs.find(
          (tab) => tab.id === this.activeCustomViewTabId,
        );
        if (!matchedTab) {
          this.activeCustomViewTabId = null;
          this.activeViewLayout = {};
          d.syncUrlState();
          if (useFilter && d.getActiveView() === "board") {
            shouldReload = true;
          }
        } else {
          const nextFilters = viewTabFiltersToTaskFilters(matchedTab.filters);
          // A late SSE snapshot can repeat the same saved tab after a viewer
          // has regrouped it locally. Only a new revision replaces that preview.
          if (this.viewerBoardVersion !== matchedTab.version ||
              matchedTab.viewKind !== "board" ||
              canWriteProject(d.getProjects().find(project => project.id === projectId))) {
            this.viewerBoardVersion = null;
            this.activeViewLayout = this.resolveTabLayout(matchedTab);
          }
          if (
            d.getActiveView() !== matchedTab.viewKind ||
            !sameTaskFilters(d.getTaskFilters(), nextFilters)
          ) {
            d.setActiveView(matchedTab.viewKind);
            d.setTaskFilters(nextFilters);
            d.syncUrlState();
            void d.ensureActiveView();
            shouldReload = true;
          }
        }
      }
    } else if (options.treat404AsEmpty) {
      this.viewTabsLoadedFor = null;
      this.viewTabs = [];
      this.tabSettings = undefined;
      const status = res && !res.ok ? res.status : 0;
      this.retryTabs = status !== 404;
      this.viewTabsError = this.retryTabs ? d.getI18n().t("viewTabs.loadError") : "";
    } else {
      this.retryTabs = true;
      this.viewTabsError = d.getI18n().t("viewTabs.loadError");
    }
    return { shouldReload };
  }

  async reloadViewTabs(force = false): Promise<boolean | undefined> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    if (!workspaceId || !projectId) return;
    if (!force && this.viewTabsLoadedFor === projectId) return;
    const token = d.guard.begin("viewTabsLoad", "project");
    this.viewTabsLoading = true;
    const res = await listProjectViewTabs(projectId);
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      d.getActiveProjectId() !== projectId
    ) {
      return;
    }
    let shouldReloadProject = this.applyLoadedTabsResult(
      projectId,
      res,
      hasActiveTaskFilters(d.getTaskFilters()),
      { treat404AsEmpty: false },
    ).shouldReload;
    if (res.ok && this.applyPendingProjectDefault(projectId)) {
      shouldReloadProject = true;
    }
    d.render();
    if (shouldReloadProject) {
      void d.loadProjectData(projectId);
    }
    return res.ok;
  }

  resolveTabLayout(tab: ProjectViewTabDto): ProjectViewLayoutDto {
    const pending = this.pendingLayoutSaves.get(tab.id);
    if (pending) return { ...pending };
    if (this.inFlightLayoutSave?.tabId === tab.id) {
      return { ...this.inFlightLayoutSave.layout };
    }
    return tab.layout ? { ...tab.layout } : {};
  }

  async handleViewLayoutChange(
    nextLayout: ProjectViewLayoutDto,
    share?: ColumnSave,
  ): Promise<void> {
    const d = this.deps;
    if (this.layoutLocked) return;
    this.activeViewLayout = { ...nextLayout };
    d.render();
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    const tabId = this.activeCustomViewTabId;
    if (!workspaceId || !projectId || !tabId) return;
    if (d.getActiveView() === "board" &&
        !canWriteProject(d.getProjects().find(project => project.id === projectId))) {
      this.viewerBoardVersion = this.viewTabs.find(tab => tab.id === tabId)?.version ?? null;
      return;
    }
    const pending = this.pendingLayoutSaves.get(tabId);
    const columnSave = share ?? (pending && this.columnSaves.get(pending));
    if (columnSave) this.columnSaves.set(nextLayout, columnSave);
    this.pendingLayoutSaves.set(tabId, nextLayout);
    await this.flushPendingLayoutSaves();
  }

  async flushPendingLayoutSaves(): Promise<void> {
    const d = this.deps;
    if (this.layoutSaveLoopId !== 0) {
      return;
    }
    const workspaceId = d.getActiveWorkspaceId();
    const projectId = d.getActiveProjectId();
    if (!workspaceId || !projectId || this.pendingLayoutSaves.size === 0) {
      return;
    }
    const myLoopId = (this.nextLayoutSaveLoopId += 1);
    this.layoutSaveLoopId = myLoopId;
    const layoutToken = d.guard.begin("viewLayoutSave", "authority");
    let invalidatedInFlightTabsLoad = false;
    try {
      while (this.pendingLayoutSaves.size > 0) {
        if (
          this.layoutSaveLoopId !== myLoopId ||
          d.getActiveWorkspaceId() !== workspaceId ||
          d.getActiveProjectId() !== projectId ||
          !d.guard.isCurrent(layoutToken)
        ) {
          break;
        }
        const nextTabId =
          this.activeCustomViewTabId &&
          this.pendingLayoutSaves.has(this.activeCustomViewTabId)
            ? this.activeCustomViewTabId
            : (this.pendingLayoutSaves.keys().next().value as
                | ProjectViewTabId
                | undefined);
        if (!nextTabId) break;
        const layoutSnapshot = this.pendingLayoutSaves.get(nextTabId);
        this.pendingLayoutSaves.delete(nextTabId);
        if (!layoutSnapshot) continue;

        const project = d.getProjects().find((item) => item.id === projectId);
        const tab = this.viewTabs.find((item) => item.id === nextTabId);
        if (!project || !canWriteProject(project) || !tab) continue;

        this.inFlightLayoutSave = {
          tabId: nextTabId,
          layout: { ...layoutSnapshot },
        };
        const share = this.columnSaves.get(layoutSnapshot);
        const res = await updateProjectViewTab(projectId, tab.id, {
          layout: layoutSnapshot,
          expectedVersion: share?.tabVersion ?? tab.version,
        });
        if (
          this.layoutSaveLoopId !== myLoopId ||
          d.getActiveWorkspaceId() !== workspaceId ||
          d.getActiveProjectId() !== projectId ||
          !d.guard.isCurrent(layoutToken)
        ) {
          break;
        }
        if (res.ok) {
          const clearedLoading = this.viewTabsLoading;
          if (clearedLoading) {
            invalidatedInFlightTabsLoad = true;
            this.viewTabsLoading = false;
          }
          d.guard.bumpOp("viewTabsLoad");
          this.viewTabs = sortViewTabs(
            this.viewTabs.map((item) =>
              item.id === res.data.tab.id ? res.data.tab : item,
            ),
          );
          this.inFlightLayoutSave = null;
          share?.saved();
          const resolvedConflict = this.layoutConflictTabId === nextTabId;
          if (resolvedConflict) this.layoutConflictTabId = null;
          if (this.viewTabsError !== "" || clearedLoading || share || resolvedConflict) {
            this.viewTabsError = "";
            d.render();
          }
        } else if (res.status === 409) {
          invalidatedInFlightTabsLoad = false;
          this.inFlightLayoutSave = null;
          this.pendingLayoutSaves.delete(nextTabId);
          // A second edit based on the stale snapshot must not be submitted
          // with the revision number from the pending conflict refresh.
          if (tab.viewKind === "board") {
            this.conflictedLayouts.add(nextTabId);
          }
          if (this.activeCustomViewTabId === nextTabId) {
            this.viewTabsError = "";
            this.layoutConflictTabId = nextTabId;
            d.render();
          }
          await d.reloadViewTabs(true);
        } else {
          this.inFlightLayoutSave = null;
          this.viewTabsError = translateApiError(d.getI18n(), res.messageKey);
          if (
            this.activeCustomViewTabId === nextTabId &&
            !this.pendingLayoutSaves.has(nextTabId)
          ) {
            const persisted = this.viewTabs.find(
              (item) => item.id === nextTabId,
            );
            this.activeViewLayout = persisted?.layout
              ? { ...persisted.layout }
              : {};
          }
          d.render();
        }
      }
    } finally {
      if (this.layoutSaveLoopId === myLoopId) {
        this.inFlightLayoutSave = null;
        this.layoutSaveLoopId = 0;
      }
    }
    if (
      invalidatedInFlightTabsLoad &&
      d.getActiveWorkspaceId() === workspaceId &&
      d.getActiveProjectId() === projectId &&
      d.guard.isCurrent(layoutToken)
    ) {
      void d.reloadViewTabs(true);
    }
    if (
      this.layoutSaveLoopId === 0 &&
      this.pendingLayoutSaves.size > 0 &&
      d.getActiveWorkspaceId() &&
      d.getActiveProjectId()
    ) {
      void this.flushPendingLayoutSaves();
    }
  }
}
