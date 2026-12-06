import type {
  BulkTaskEditRequest,
  ProjectDto,
  ProjectMemberDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  TaskDto,
} from "@prood/contracts";
import {
  isTaskCompleted,
  MAX_BULK_TASK_IDS,
  type ProjectViewColumnId,
  type ProjectViewGroupBy,
  type ProjectViewSortBy,
  type SectionId,
  type StatusId,
  type TaskPublicId,
} from "@prood/domain";
import { createTask, type TaskFilterState } from "./api.js";
import { createCopyControl } from "./clipboard.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import {
  bulkEditProjectTasks,
  createProjectSection,
  deleteProjectSection,
  loadProjectMembersCached,
  peekProjectMembersCached,
  reorderProjectSection,
  reorderTask,
  updateProjectSection,
  updateTask,
} from "./task-api.js";
import {
  computeListDropNeighbors,
  computeSectionReorderNeighbors,
  groupTasksForView,
  normalizeViewLayout,
  type TaskViewGroup,
} from "./workspace/task-view-model.js";

export interface TaskListViewOptions {
  project: ProjectDto;
  tasks: TaskDto[];
  i18n: I18nInstance;
  draftTitle: string;
  draftStatusId: StatusId | "";
  creating: boolean;
  createError: string;
  createNotice: string;
  loadError: string;
  highlightedTaskId: TaskPublicId | null;
  filters?: TaskFilterState;
  asOfDate?: string;
  workspaceTimezone?: string | null;
  selectedTaskId?: TaskPublicId | null;
  sections?: ProjectSectionDto[];
  sectionsLoadError?: string;
  layout?: ProjectViewLayoutDto;
  onLayoutChange?: (layout: ProjectViewLayoutDto) => void;
  onVisibleTaskIdsChange?: (ids: TaskPublicId[]) => void;
  onRefresh?: () => void;
  onSubmitCreateInSection?: (
    title: string,
    statusId: StatusId | null | undefined,
    sectionId: SectionId | null | undefined,
  ) => Promise<boolean> | boolean | void;
  onOpenShortcuts?: () => void;
  onDraftChange: (title: string, statusId: StatusId | "") => void;
  onSubmitCreate: (title: string, statusId: StatusId | null) => void;
  onFiltersChange?: (filters: TaskFilterState) => void;
  onResetFilters?: () => void;
  onSelectTask?: (taskId: TaskPublicId) => void;
}

interface ListViewLocalState {
  projectId: string;
  selectedTaskIds: Set<TaskPublicId>;
  collapsedGroups: Set<string>;
  collapsedParents: Set<TaskPublicId>;
  expandedParents: Set<TaskPublicId>;
  editingTitleTaskId: TaskPublicId | null;
  editingStatusTaskId: TaskPublicId | null;
  editingAssigneeTaskId: TaskPublicId | null;
  editingDueTaskId: TaskPublicId | null;
  addingSubtaskFor: TaskPublicId | null;
  renamingSectionId: SectionId | null;
  deletingSectionId: SectionId | null;
  deleteFallbackSectionId: SectionId | "";
  addSectionOpen: boolean;
  columnsMenuOpen: boolean;
  bulkConfirmDelete: boolean;
  errorText: string;
  mutationQueue: Promise<void>;
  pendingMutations: number;
  latestTaskVersions: Map<TaskPublicId, number>;
  latestSectionVersions: Map<SectionId, number>;
  subtaskDrafts: Map<TaskPublicId, string>;
  sectionQuickDrafts: Map<string, string>;
  titleDrafts: Map<TaskPublicId, string>;
  sectionRenameDrafts: Map<SectionId, string>;
  addSectionDraft: string;
  rerenderLatest: (() => void) | null;
}

let activeListState: ListViewLocalState | null = null;

function getListState(project: ProjectDto, tasks: readonly TaskDto[]): ListViewLocalState {
  if (!activeListState || activeListState.projectId !== project.id) {
    activeListState = {
      projectId: project.id,
      selectedTaskIds: new Set(),
      collapsedGroups: new Set(),
      collapsedParents: new Set(),
      expandedParents: new Set(),
      editingTitleTaskId: null,
      editingStatusTaskId: null,
      editingAssigneeTaskId: null,
      editingDueTaskId: null,
      addingSubtaskFor: null,
      renamingSectionId: null,
      deletingSectionId: null,
      deleteFallbackSectionId: "",
      addSectionOpen: false,
      columnsMenuOpen: false,
      bulkConfirmDelete: false,
      errorText: "",
      mutationQueue: Promise.resolve(),
      pendingMutations: 0,
      latestTaskVersions: new Map(),
      latestSectionVersions: new Map(),
      subtaskDrafts: new Map(),
      sectionQuickDrafts: new Map(),
      titleDrafts: new Map(),
      sectionRenameDrafts: new Map(),
      addSectionDraft: "",
      rerenderLatest: null,
    };
  }
  const taskIdSet = new Set(tasks.map((task) => task.id));
  for (const id of [...activeListState.selectedTaskIds]) {
    if (!taskIdSet.has(id)) {
      activeListState.selectedTaskIds.delete(id);
    }
  }
  for (const id of [...activeListState.titleDrafts.keys()]) {
    if (!taskIdSet.has(id)) {
      activeListState.titleDrafts.delete(id);
    }
  }
  for (const id of [...activeListState.latestTaskVersions.keys()]) {
    if (!taskIdSet.has(id)) {
      activeListState.latestTaskVersions.delete(id);
    }
  }
  for (const task of tasks) {
    activeListState.latestTaskVersions.set(
      task.id,
      Math.max(activeListState.latestTaskVersions.get(task.id) ?? 0, task.version),
    );
  }
  if (project.myRole === "viewer") {
    activeListState.selectedTaskIds.clear();
    activeListState.editingTitleTaskId = null;
    activeListState.editingStatusTaskId = null;
    activeListState.editingAssigneeTaskId = null;
    activeListState.editingDueTaskId = null;
    activeListState.addingSubtaskFor = null;
    activeListState.renamingSectionId = null;
    activeListState.deletingSectionId = null;
    activeListState.addSectionOpen = false;
    activeListState.bulkConfirmDelete = false;
    activeListState.titleDrafts.clear();
    activeListState.sectionRenameDrafts.clear();
    activeListState.addSectionDraft = "";
  }
  return activeListState;
}

function clearEditModes(state: ListViewLocalState): void {
  if (state.editingTitleTaskId) {
    state.titleDrafts.delete(state.editingTitleTaskId);
  }
  state.editingTitleTaskId = null;
  state.editingStatusTaskId = null;
  state.editingAssigneeTaskId = null;
  state.editingDueTaskId = null;
}

function advanceMutationVersions(state: ListViewLocalState, data: unknown): void {
  if (!data || typeof data !== "object") return;
  const payload = data as {
    task?: { id?: TaskPublicId; version?: number };
    tasks?: Array<{ id?: TaskPublicId; version?: number }>;
    section?: { id?: SectionId; version?: number };
  };
  if (payload.task?.id && typeof payload.task.version === "number") {
    state.latestTaskVersions.set(
      payload.task.id,
      Math.max(
        state.latestTaskVersions.get(payload.task.id) ?? 0,
        payload.task.version,
      ),
    );
  }
  if (Array.isArray(payload.tasks)) {
    for (const item of payload.tasks) {
      if (item?.id && typeof item.version === "number") {
        state.latestTaskVersions.set(
          item.id,
          Math.max(
            state.latestTaskVersions.get(item.id) ?? 0,
            item.version,
          ),
        );
      }
    }
  }
  if (payload.section?.id && typeof payload.section.version === "number") {
    state.latestSectionVersions.set(
      payload.section.id,
      Math.max(
        state.latestSectionVersions.get(payload.section.id) ?? 0,
        payload.section.version,
      ),
    );
  }
}

function makeSvgIcon(pathD: string): SVGElement | null {
  if (typeof document === "undefined") return null;
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.6");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  const path = document.createElementNS(ns, "path");
  path.setAttribute("d", pathD);
  svg.appendChild(path);
  return svg;
}

function appendAssigneeOptions(
  select: HTMLSelectElement,
  projectId: string,
  members: ProjectMemberDto[],
  selected: string,
  t: I18nInstance["t"],
): void {
  const options: HTMLOptionElement[] = [
    el("option", {
      val: "",
      text: t("filter.assigneeAll"),
      selected: selected === "",
    }),
    el("option", {
      val: "me",
      text: t("filter.assigneeMe"),
      selected: selected === "me",
    }),
    el("option", {
      val: "unassigned",
      text: t("filter.assigneeUnassigned"),
      selected: selected === "unassigned",
    }),
  ];
  for (const member of members) {
    options.push(
      el("option", {
        val: member.userId,
        text: `${member.displayName} (${member.email})`,
        selected: selected === member.userId,
      }),
    );
  }
  if (
    selected !== "" &&
    selected !== "me" &&
    selected !== "unassigned" &&
    !members.some((member) => member.userId === selected)
  ) {
    const label = selected.includes(",")
      ? selected
          .split(",")
          .map((token) => {
            if (token === "me") return t("filter.assigneeMe");
            if (token === "unassigned") return t("filter.assigneeUnassigned");
            const member = members.find((item) => item.userId === token);
            return member ? `${member.displayName} (${member.email})` : token;
          })
          .join(", ")
      : selected;
    options.push(el("option", { val: selected, text: label, selected: true }));
  }
  select.replaceChildren(...options);
  select.value = selected;
  void projectId;
}

export function renderFilterBar(
  opts: Pick<
    TaskListViewOptions,
    "project" | "i18n" | "filters" | "sections" | "onFiltersChange" | "onResetFilters"
  >,
): HTMLElement {
  const { project, i18n, filters } = opts;
  const { t } = i18n;
  const sections = opts.sections ?? [];
  const current: TaskFilterState = filters ?? {
    status: "",
    section: "",
    assignee: "",
    createdBy: "",
    dueBucket: "",
    completion: "all",
    includeSubtasks: true,
    asOfDate: "",
  };
  let sectionSelect: HTMLSelectElement | null = null;
  const emit = () => {
    opts.onFiltersChange?.({
      status: status.value,
      ...(sectionSelect
        ? { section: sectionSelect.value }
        : current.section
          ? { section: current.section }
          : {}),
      assignee: assignee.value,
      ...(current.createdBy ? { createdBy: current.createdBy } : {}),
      dueBucket: dueBucket.value,
      completion: completion.value as TaskFilterState["completion"],
      includeSubtasks: includeSubtasks.checked,
      asOfDate: current.asOfDate,
    });
  };

  const knownStatusIds = new Set<string>(project.statuses.map((item) => item.id));
  const extraStatusOption =
    current.status !== "" &&
    current.status !== "none" &&
    !knownStatusIds.has(current.status)
      ? el("option", {
          val: current.status,
          text: current.status
            .split(",")
            .map((token) =>
              token === "none"
                ? t("taskPane.statusNone")
                : (project.statuses.find((item) => item.id === token)?.name ??
                  token),
            )
            .join(", "),
          selected: true,
        })
      : null;
  const status = el(
    "select",
    {
      id: "prood-filter-status",
      cls: "prood-select",
      attrs: { "data-task-filter": "status" },
    },
    el("option", {
      val: "",
      text: t("filter.statusAll"),
      selected: current.status === "",
    }),
    ...project.statuses.map((item) =>
      el("option", {
        val: item.id,
        text: item.name,
        selected: current.status === item.id,
      }),
    ),
    el("option", {
      val: "none",
      text: t("taskPane.statusNone"),
      selected: current.status === "none",
    }),
    extraStatusOption,
  );

  if (sections.length > 0 || (current.section ?? "") !== "") {
    const knownSectionIds = new Set<string>(sections.map((s) => s.id));
    const currentSection = current.section ?? "";
    const extraSection =
      currentSection !== "" &&
      currentSection !== "none" &&
      !knownSectionIds.has(currentSection)
        ? el("option", {
            val: currentSection,
            text: currentSection,
            selected: true,
          })
        : null;
    sectionSelect = el(
      "select",
      {
        id: "prood-filter-section",
        cls: "prood-select",
        attrs: { "data-task-filter": "section" },
      },
      el("option", {
        val: "",
        text: t("filter.sectionAll"),
        selected: currentSection === "",
      }),
      ...sections.map((sec) =>
        el("option", {
          val: sec.id,
          text: sec.name,
          selected: currentSection === sec.id,
        }),
      ),
      el("option", {
        val: "none",
        text: t("sections.noSection"),
        selected: currentSection === "none",
      }),
      extraSection,
    );
    sectionSelect.addEventListener("change", emit);
  }

  const assignee = el("select", {
    id: "prood-filter-assignee",
    cls: "prood-select",
    attrs: { "data-task-filter": "assignee" },
  });
  const cached = peekProjectMembersCached(project.id);
  appendAssigneeOptions(
    assignee,
    project.id,
    cached?.members ?? [],
    current.assignee,
    t,
  );
  if (!cached?.fresh) {
    void loadProjectMembersCached(project.id).then((members) => {
      if (typeof document !== "undefined" && assignee.isConnected) {
        appendAssigneeOptions(
          assignee,
          project.id,
          members,
          assignee.value,
          t,
        );
      }
    });
  }
  const dueBucketValues = ["overdue", "today", "next_7_days", "later", "none"] as const;
  const knownDueBuckets = new Set<string>(dueBucketValues);
  const extraDueBucketOption =
    current.dueBucket !== "" && !knownDueBuckets.has(current.dueBucket)
      ? el("option", {
          val: current.dueBucket,
          text: current.dueBucket
            .split(",")
            .map((token) =>
              knownDueBuckets.has(token)
                ? t(`filter.due.${token as (typeof dueBucketValues)[number]}`)
                : token,
            )
            .join(", "),
          selected: true,
        })
      : null;
  const dueBucket = el(
    "select",
    {
      id: "prood-filter-due",
      cls: "prood-select",
      attrs: { "data-task-filter": "dueBucket" },
    },
    el("option", {
      val: "",
      text: t("filter.dueAll"),
      selected: current.dueBucket === "",
    }),
    ...dueBucketValues.map((bucket) =>
      el("option", {
        val: bucket,
        text: t(`filter.due.${bucket}`),
        selected: current.dueBucket === bucket,
      }),
    ),
    extraDueBucketOption,
  );
  const completion = el(
    "select",
    {
      id: "prood-filter-completion",
      cls: "prood-select",
      attrs: { "data-task-filter": "completion" },
    },
    el("option", {
      val: "all",
      text: t("filter.completionAll"),
      selected: current.completion === "all",
    }),
    el("option", {
      val: "incomplete",
      text: t("filter.completionIncomplete"),
      selected: current.completion === "incomplete",
    }),
    el("option", {
      val: "completed",
      text: t("filter.completionCompleted"),
      selected: current.completion === "completed",
    }),
  );
  const includeSubtasks = el("input", {
    id: "prood-filter-subtasks",
    type: "checkbox",
    checked: current.includeSubtasks,
    attrs: { "data-task-filter": "includeSubtasks" },
  });
  for (const control of [status, assignee, dueBucket, completion, includeSubtasks]) {
    control.addEventListener("change", emit);
  }
  return el(
    "form",
    {
      cls: "prood-task-filters",
      attrs: {
        "data-task-filter-bar": true,
        "aria-label": t("aria.taskFilters"),
      },
      on: { submit: (event) => event.preventDefault() },
    },
    fieldGroup("prood-filter-status", t("filter.status"), status),
    sectionSelect
      ? fieldGroup("prood-filter-section", t("filter.section"), sectionSelect)
      : null,
    fieldGroup("prood-filter-assignee", t("filter.assignee"), assignee),
    fieldGroup("prood-filter-due", t("filter.dueBucket"), dueBucket),
    fieldGroup("prood-filter-completion", t("filter.completion"), completion),
    el(
      "label",
      { cls: "prood-checkbox-row" },
      includeSubtasks,
      el("span", { text: t("filter.includeSubtasks") }),
    ),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-task-filter-reset": true },
      text: t("filter.reset"),
      on: { click: () => opts.onResetFilters?.() },
    }),
  );
}

function approvalBadge(
  task: TaskDto,
  t: I18nInstance["t"],
): HTMLElement | null {
  const status = task.approvalStatus;
  if (!status || status === "cancelled") return null;
  const key =
    status === "pending"
      ? "approval.badge.pending"
      : status === "approved"
        ? "approval.badge.approved"
        : status === "expired"
          ? "approval.badge.expired"
          : "approval.badge.rejected";
  return el("span", {
    cls: `prood-approval-badge is-${status}`,
    attrs: { "data-approval-badge": status },
    text: t(key),
  });
}

function renderActiveFilterChips(
  opts: Pick<
    TaskListViewOptions,
    "project" | "i18n" | "filters" | "sections" | "onFiltersChange" | "onResetFilters"
  >,
): HTMLElement | null {
  const filters = opts.filters;
  if (!filters) return null;
  const { t } = opts.i18n;
  const chips: Array<{ key: string; label: string; clear: () => void }> = [];

  if (filters.status) {
    const label =
      filters.status === "none"
        ? t("taskPane.statusNone")
        : (opts.project.statuses.find((s) => s.id === filters.status)?.name ??
          filters.status);
    chips.push({
      key: "status",
      label: `${t("filter.status")}: ${label}`,
      clear: () => opts.onFiltersChange?.({ ...filters, status: "" }),
    });
  }
  if (filters.section) {
    const label =
      filters.section === "none"
        ? t("sections.noSection")
        : ((opts.sections ?? []).find((s) => s.id === filters.section)?.name ??
          filters.section);
    chips.push({
      key: "section",
      label: `${t("filter.section")}: ${label}`,
      clear: () => opts.onFiltersChange?.({ ...filters, section: "" }),
    });
  }
  if (filters.assignee) {
    chips.push({
      key: "assignee",
      label: `${t("filter.assignee")}: ${filters.assignee}`,
      clear: () => opts.onFiltersChange?.({ ...filters, assignee: "" }),
    });
  }
  if (filters.dueBucket) {
    chips.push({
      key: "dueBucket",
      label: `${t("filter.dueBucket")}: ${filters.dueBucket}`,
      clear: () => opts.onFiltersChange?.({ ...filters, dueBucket: "" }),
    });
  }
  if (filters.completion !== "all") {
    chips.push({
      key: "completion",
      label: `${t("filter.completion")}: ${filters.completion}`,
      clear: () => opts.onFiltersChange?.({ ...filters, completion: "all" }),
    });
  }
  if (!filters.includeSubtasks) {
    chips.push({
      key: "includeSubtasks",
      label: t("filter.excludeSubtasksChip"),
      clear: () => opts.onFiltersChange?.({ ...filters, includeSubtasks: true }),
    });
  }
  if (chips.length === 0) return null;
  return el(
    "div",
    {
      cls: "prood-filter-chips",
      attrs: { "data-filter-chips": true },
    },
    ...chips.map((chip) =>
      el(
        "button",
        {
          type: "button",
          cls: "prood-filter-chip",
          attrs: { "data-filter-chip": chip.key },
          on: { click: chip.clear },
        },
        `${chip.label} ×`,
      ),
    ),
  );
}

export function renderTaskListView(opts: TaskListViewOptions): HTMLElement {
  const { project, tasks, i18n } = opts;
  const { t, formatTaskCount } = i18n;
  const canWrite = project.myRole !== "viewer";
  const sections = opts.sections ?? [];
  const state = getListState(project, tasks);
  const sectionIdSet = new Set(sections.map((sec) => sec.id));
  for (const id of [...state.latestSectionVersions.keys()]) {
    if (!sectionIdSet.has(id)) {
      state.latestSectionVersions.delete(id);
    }
  }
  for (const sec of sections) {
    state.latestSectionVersions.set(
      sec.id,
      Math.max(state.latestSectionVersions.get(sec.id) ?? 0, sec.version),
    );
  }
  const resolveTaskVersion = (task: TaskDto): number =>
    Math.max(task.version, state.latestTaskVersions.get(task.id) ?? 0);
  const resolveSectionVersion = (sec: ProjectSectionDto): number =>
    Math.max(sec.version, state.latestSectionVersions.get(sec.id) ?? 0);
  const layout = normalizeViewLayout(opts.layout, "section");
  const hiddenColumns = new Set<ProjectViewColumnId>(layout.hiddenColumns);

  let liveDraftTitle = opts.draftTitle;
  let liveDraftStatusId = opts.draftStatusId;

  const rerenderContainer = () => {
    const parent = container.parentNode;
    if (!parent) return;
    const replacement = renderTaskListView({
      ...opts,
      draftTitle: liveDraftTitle,
      draftStatusId: liveDraftStatusId,
    });
    parent.replaceChild(replacement, container);
  };
  state.rerenderLatest = rerenderContainer;

  const emitLayout = (patch: Partial<ProjectViewLayoutDto>) => {
    const next: ProjectViewLayoutDto = {
      ...opts.layout,
      ...patch,
    };
    opts.onLayoutChange?.(next);
  };

  const runMutation = (
    action: () => Promise<{ ok: boolean; messageKey?: string; data?: unknown }>,
    refreshAfter = true,
  ): Promise<boolean> => {
    if (project.myRole === "viewer") return Promise.resolve(false);
    if (state.pendingMutations === 0) {
      state.errorText = "";
    }
    state.pendingMutations += 1;
    const execute = async (): Promise<boolean> => {
      try {
        if (activeListState !== state) return false;
        const res = await action();
        if (activeListState !== state) return false;
        if (!res.ok) {
          state.errorText = t(
            (res.messageKey as MessageKey | undefined) ?? "error.generic",
          );
          state.rerenderLatest?.();
          return false;
        }
        advanceMutationVersions(state, res.data);
        if (refreshAfter) {
          opts.onRefresh?.();
        }
        return true;
      } finally {
        state.pendingMutations = Math.max(0, state.pendingMutations - 1);
      }
    };
    const resultPromise = state.mutationQueue.then(execute, execute);
    state.mutationQueue = resultPromise.then(
      () => undefined,
      () => undefined,
    );
    return resultPromise;
  };

  const titleRow = el(
    "div",
    { cls: "prood-view-title-row" },
    el("h1", { cls: "prood-view-title", text: project.name }),
    el("span", {
      cls: "prood-badge",
      attrs: { "data-project-kind": project.kind },
      text: t(
        project.kind === "development"
          ? "project.kind.development"
          : "project.kind.general",
      ),
    }),
    el("span", {
      cls: "prood-badge",
      text: t(
        project.visibility === "private"
          ? "project.visibility.private"
          : "project.visibility.workspace",
      ),
    }),
    project.devSettings
      ? el("code", {
          cls: "prood-key-badge",
          attrs: { "data-project-prefix": project.devSettings.prefix },
          text: project.devSettings.prefix,
        })
      : null,
  );

  const countEl = opts.loadError
    ? null
    : el("p", {
        cls: "prood-count",
        attrs: { "data-task-count": String(tasks.length) },
        text: formatTaskCount(tasks.length),
      });

  const container = el(
    "section",
    { cls: "prood-panel", attrs: { "aria-label": t("aria.taskList") } },
    el("div", { cls: "prood-view-header" }, titleRow, countEl),
  );

  // View toolbar (Group / Sort / Subtasks / Columns / Shortcuts ?)
  const groupSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: {
        "data-list-group-by": true,
        "aria-label": t("list.groupByLabel"),
      },
      on: {
        change: () =>
          emitLayout({ groupBy: groupSelect.value as ProjectViewGroupBy }),
      },
    },
    ...(["section", "status", "assignee", "due", "none"] as ProjectViewGroupBy[]).map(
      (axis) =>
        el("option", {
          val: axis,
          selected: layout.groupBy === axis,
          text: t(`list.groupBy.${axis}`),
        }),
    ),
  );

  const sortSelect = el(
    "select",
    {
      cls: "prood-select prood-select-compact",
      attrs: {
        "data-list-sort-by": true,
        "aria-label": t("list.sortByLabel"),
      },
      on: {
        change: () =>
          emitLayout({ sortBy: sortSelect.value as ProjectViewSortBy }),
      },
    },
    ...(
      [
        "manual",
        "due",
        "start",
        "assignee",
        "status",
        "title",
        "createdAt",
        "updatedAt",
        "completedAt",
      ] as ProjectViewSortBy[]
    ).map((field) =>
      el("option", {
        val: field,
        selected: layout.sortBy === field,
        text: t(`list.sortBy.${field}`),
      }),
    ),
  );

  const toggleColumnsMenu = el("div", {
    cls: "prood-columns-popover",
    attrs: { "data-list-columns-menu": true, hidden: !state.columnsMenuOpen },
  });
  const toggleableColumns = [
    "status",
    "section",
    "assignee",
    "startOn",
    "dueOn",
  ] as const;
  for (const colId of toggleableColumns) {
    const visible = !hiddenColumns.has(colId);
    const checkbox = el("input", {
      type: "checkbox",
      checked: visible,
      attrs: { "data-list-column-toggle": colId },
      on: {
        change: () => {
          const next = new Set(hiddenColumns);
          if (checkbox.checked) next.delete(colId);
          else next.add(colId);
          emitLayout({ hiddenColumns: [...next] });
        },
      },
    });
    toggleColumnsMenu.appendChild(
      el(
        "label",
        { cls: "prood-checkbox-row" },
        checkbox,
        el("span", { text: t(`list.col.${colId}`) }),
      ),
    );
  }

  const toolbar = el(
    "div",
    { cls: "prood-list-toolbar", attrs: { "data-list-toolbar": true } },
    el("label", { cls: "prood-toolbar-item" }, el("span", { cls: "prood-label", text: t("list.groupByLabel") }), groupSelect),
    el("label", { cls: "prood-toolbar-item" }, el("span", { cls: "prood-label", text: t("list.sortByLabel") }), sortSelect),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: layout.sortBy === "manual",
      attrs: {
        "data-list-sort-dir": layout.sortDir,
        "aria-label": t("list.sortDirToggle"),
      },
      text: layout.sortDir === "asc" ? "↑" : "↓",
      on: {
        click: () =>
          emitLayout({ sortDir: layout.sortDir === "asc" ? "desc" : "asc" }),
      },
    }),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: {
        "data-list-subtasks-toggle": true,
        "aria-pressed": String(layout.subtasksExpanded),
      },
      text: layout.subtasksExpanded
        ? t("list.subtasksCollapse")
        : t("list.subtasksExpand"),
      on: {
        click: () => {
          state.collapsedParents.clear();
          state.expandedParents.clear();
          emitLayout({ subtasksExpanded: !layout.subtasksExpanded });
        },
      },
    }),
    el(
      "div",
      { cls: "prood-columns-popover-wrap" },
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: {
          "data-list-columns-toggle": true,
          "aria-expanded": String(state.columnsMenuOpen),
        },
        text: t("list.columnsButton"),
        on: {
          click: () => {
            state.columnsMenuOpen = !state.columnsMenuOpen;
            rerenderContainer();
          },
        },
      }),
      toggleColumnsMenu,
    ),
    opts.onOpenShortcuts
      ? el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: {
            "data-open-shortcuts": true,
            "aria-label": t("shortcuts.open"),
            title: t("shortcuts.open"),
          },
          text: "?",
          on: { click: () => opts.onOpenShortcuts?.() },
        })
      : null,
  );
  container.append(toolbar, renderFilterBar(opts));
  const chipsEl = renderActiveFilterChips(opts);
  if (chipsEl) container.appendChild(chipsEl);

  if (canWrite) {
    const titleInput = el("input", {
      id: "prood-new-task-title",
      cls: "prood-input",
      type: "text",
      required: true,
      placeholder: t("task.titlePlaceholder"),
      val: opts.draftTitle,
      attrs: { "data-task-title-input": true },
    });
    const statusSelect = el(
      "select",
      {
        id: "prood-new-task-status",
        cls: "prood-select",
        attrs: { "data-task-status-select": true },
      },
      ...project.statuses.map((st) =>
        el("option", {
          val: st.id,
          text: st.name,
          selected: opts.draftStatusId === st.id,
        }),
      ),
    );
    const emitDraft = () => {
      liveDraftTitle = titleInput.value;
      liveDraftStatusId = (statusSelect.value as StatusId | "") || "";
      opts.onDraftChange(liveDraftTitle, liveDraftStatusId);
    };
    titleInput.addEventListener("input", emitDraft);
    statusSelect.addEventListener("change", emitDraft);

    const form = el(
      "form",
      {
        cls: "prood-inline-form",
        attrs: { "data-create-task-form": true },
        on: {
          submit: (e) => {
            e.preventDefault();
            opts.onSubmitCreate(
              titleInput.value,
              (statusSelect.value || null) as StatusId | null,
            );
          },
        },
      },
      fieldGroup(
        "prood-new-task-title",
        t("task.titleLabel"),
        titleInput,
        "prood-field prood-grow",
      ),
      fieldGroup(
        "prood-new-task-status",
        t("task.statusLabel"),
        statusSelect,
        "prood-field prood-status-col",
      ),
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: opts.creating,
        attrs: { "data-create-task-submit": true },
        text: opts.creating ? t("task.creating") : t("action.createTask"),
      }),
    );
    container.appendChild(form);
  } else {
    container.appendChild(
      el("p", {
        cls: "prood-notice",
        attrs: { "data-readonly-notice": true },
        text: t("task.readOnlyNotice"),
      }),
    );
  }

  const notice = alertBanner(opts.createError, opts.createNotice);
  if (notice) container.appendChild(notice);

  if (opts.sectionsLoadError) {
    container.appendChild(
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-sections-load-error": true },
        text: opts.sectionsLoadError,
      }),
    );
  }

  if (state.errorText) {
    container.appendChild(
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-list-mutation-error": true },
        text: state.errorText,
      }),
    );
  }

  if (opts.loadError) {
    opts.onVisibleTaskIdsChange?.([]);
    container.appendChild(
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-task-load-error": true },
        text: opts.loadError,
      }),
    );
    return container;
  }

  const showKeyColumn =
    (project.kind === "development" ||
      project.devSettings !== null ||
      tasks.some((item) => item.issueKey !== null)) &&
    !hiddenColumns.has("issueKey");
  const showSectionColumn =
    sections.length > 0 &&
    layout.groupBy !== "section" &&
    !hiddenColumns.has("section");
  const showStatusColumn = !hiddenColumns.has("status");
  const showAssigneeColumn = !hiddenColumns.has("assignee");
  const showStartColumn =
    !hiddenColumns.has("startOn") &&
    tasks.some((item) => item.startOn !== null);
  const showDueColumn =
    !hiddenColumns.has("dueOn") &&
    (tasks.some((item) => item.dueOn !== null) || opts.layout !== undefined);

  const statusById = new Map(project.statuses.map((st) => [st.id, st.name]));
  const statusCategoryById = new Map(
    project.statuses.map((st) => [st.id, st.category]),
  );
  const sectionById = new Map(sections.map((s) => [s.id, s]));

  // Floating bulk bar (PR 29b integration) when tasks are selected
  if (canWrite && state.selectedTaskIds.size > 0) {
    const taskById = new Map(tasks.map((item) => [item.id, item]));
    const filterTopLevelDeleteTargets = (
      selectedIds: readonly TaskPublicId[],
    ): TaskPublicId[] => {
      const selectedSet = new Set(selectedIds);
      return selectedIds.filter((id) => {
        let cur = taskById.get(id);
        const seen = new Set<TaskPublicId>();
        while (cur && cur.parentTaskId !== null && !seen.has(cur.id)) {
          seen.add(cur.id);
          if (selectedSet.has(cur.parentTaskId)) return false;
          cur = taskById.get(cur.parentTaskId);
        }
        return true;
      });
    };

    const runBulkAction = (
      actionName: BulkTaskEditRequest["action"],
      buildBody: (chunkIds: TaskPublicId[]) => BulkTaskEditRequest,
    ): void => {
      const selectedSnapshot = [...state.selectedTaskIds];
      const targetIds =
        actionName === "delete"
          ? filterTopLevelDeleteTargets(selectedSnapshot)
          : selectedSnapshot;
      if (targetIds.length === 0) return;
      if (actionName === "delete") {
        state.bulkConfirmDelete = false;
      }
      void runMutation(async () => {
        let remaining = [...targetIds];
        let lastRes: Awaited<ReturnType<typeof bulkEditProjectTasks>> | null =
          null;
        let anySucceeded = false;
        while (remaining.length > 0) {
          const chunk = remaining.splice(0, MAX_BULK_TASK_IDS);
          const res = await bulkEditProjectTasks(project.id, buildBody(chunk));
          lastRes = res;
          if (!res.ok) {
            for (const id of [...chunk, ...remaining]) {
              state.selectedTaskIds.add(id);
            }
            if (anySucceeded) {
              opts.onRefresh?.();
            }
            return res;
          }
          anySucceeded = true;
          advanceMutationVersions(state, res.data);
          const removed = new Set<TaskPublicId>([
            ...chunk,
            ...(res.data.deletedTaskIds ?? []),
            ...(res.data.deletedDescendantIds ?? []),
          ]);
          for (const id of removed) {
            state.selectedTaskIds.delete(id);
          }
          if (actionName === "delete") {
            remaining = remaining.filter((id) => !removed.has(id));
          }
        }
        if (actionName === "delete") {
          for (const id of selectedSnapshot) {
            state.selectedTaskIds.delete(id);
          }
        }
        state.bulkConfirmDelete = false;
        return (
          lastRes ?? {
            ok: true,
            data: { contractVersion: 1, tasks: [], deletedTaskIds: [] },
          }
        );
      });
    };

    const sectionsBlocked = Boolean(opts.sectionsLoadError);
    const bulkSectionSelect = el(
      "select",
      {
        cls: "prood-select prood-select-compact",
        disabled: sectionsBlocked,
        attrs: { "data-bulk-section": true, "aria-label": t("bulk.setSection") },
        on: {
          change: () => {
            const val = bulkSectionSelect.value;
            if (val === "__prompt__") return;
            const targetSectionId = val === "none" ? null : (val as SectionId);
            runBulkAction("setSection", (chunkIds) => ({
              action: "setSection",
              taskIds: chunkIds,
              sectionId: targetSectionId,
            }));
          },
        },
      },
      el("option", { val: "__prompt__", text: t("bulk.setSection") }),
      el("option", { val: "none", text: t("sections.noSection") }),
      ...sections.map((s) => el("option", { val: s.id, text: s.name })),
    );

    const bulkStatusSelect = el(
      "select",
      {
        cls: "prood-select prood-select-compact",
        attrs: { "data-bulk-status": true, "aria-label": t("bulk.setStatus") },
        on: {
          change: () => {
            const val = bulkStatusSelect.value;
            if (val === "__prompt__") return;
            const targetStatusId = val === "none" ? null : (val as StatusId);
            runBulkAction("setStatus", (chunkIds) => ({
              action: "setStatus",
              taskIds: chunkIds,
              statusId: targetStatusId,
            }));
          },
        },
      },
      el("option", { val: "__prompt__", text: t("bulk.setStatus") }),
      el("option", { val: "none", text: t("taskPane.statusNone") }),
      ...project.statuses.map((s) => el("option", { val: s.id, text: s.name })),
    );

    const bulkAssigneeSelect = el(
      "select",
      {
        cls: "prood-select prood-select-compact",
        attrs: {
          "data-bulk-assignee": true,
          "aria-label": t("bulk.setAssignee"),
        },
        on: {
          change: () => {
            const val = bulkAssigneeSelect.value;
            if (val === "__prompt__") return;
            const targetAssignee = val === "unassigned" ? null : val;
            runBulkAction("setAssignee", (chunkIds) => ({
              action: "setAssignee",
              taskIds: chunkIds,
              assigneeId: targetAssignee as TaskDto["assigneeId"],
            }));
          },
        },
      },
      el("option", { val: "__prompt__", text: t("bulk.setAssignee") }),
      el("option", { val: "unassigned", text: t("taskPane.unassigned") }),
      ...(peekProjectMembersCached(project.id)?.members ?? []).map((m) =>
        el("option", { val: m.userId, text: m.displayName }),
      ),
    );
    if (!peekProjectMembersCached(project.id)?.fresh) {
      void loadProjectMembersCached(project.id).then((members) => {
        if (activeListState !== state) return;
        if (
          state.selectedTaskIds.size > 0 &&
          (members.length > 0 ||
            Boolean(peekProjectMembersCached(project.id)?.fresh))
        ) {
          state.rerenderLatest?.();
        }
      });
    }

    const bulkBar = el(
      "div",
      {
        cls: "prood-bulk-bar",
        attrs: { role: "region", "data-bulk-bar": true },
      },
      el("strong", {
        attrs: { "data-bulk-count": String(state.selectedTaskIds.size) },
        text: t("bulk.selectedCount", { count: state.selectedTaskIds.size }),
      }),
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: { "data-bulk-complete": true },
        text: t("bulk.complete"),
        on: {
          click: () =>
            runBulkAction("complete", (chunkIds) => ({
              action: "complete",
              taskIds: chunkIds,
            })),
        },
      }),
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: { "data-bulk-reopen": true },
        text: t("bulk.reopen"),
        on: {
          click: () =>
            runBulkAction("reopen", (chunkIds) => ({
              action: "reopen",
              taskIds: chunkIds,
            })),
        },
      }),
      bulkSectionSelect,
      bulkStatusSelect,
      bulkAssigneeSelect,
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: { "data-bulk-delete": true },
        text: state.bulkConfirmDelete
          ? t("bulk.confirmDelete")
          : t("bulk.delete"),
        on: {
          click: () => {
            if (!state.bulkConfirmDelete) {
              state.bulkConfirmDelete = true;
              rerenderContainer();
              return;
            }
            runBulkAction("delete", (chunkIds) => ({
              action: "delete",
              taskIds: chunkIds,
            }));
          },
        },
      }),
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: { "data-bulk-clear": true },
        text: t("bulk.clear"),
        on: {
          click: () => {
            state.selectedTaskIds.clear();
            state.bulkConfirmDelete = false;
            rerenderContainer();
          },
        },
      }),
    );
    container.appendChild(bulkBar);
  }

  if (tasks.length === 0 && sections.length === 0) {
    opts.onVisibleTaskIdsChange?.([]);
    container.appendChild(
      el(
        "section",
        { cls: "prood-empty" },
        el("h2", { text: t("empty.tasks.title") }),
        el("p", { text: t("empty.tasks.description") }),
      ),
    );
    if (canWrite) {
      appendAddSectionControl(container, project, state, t, rerenderContainer, runMutation);
    }
    return container;
  }

  const childrenByParent = new Map<TaskPublicId, TaskDto[]>();
  for (const task of tasks) {
    if (task.parentTaskId) {
      const list = childrenByParent.get(task.parentTaskId) ?? [];
      list.push(task);
      childrenByParent.set(task.parentTaskId, list);
    }
  }

  const groups: TaskViewGroup[] = groupTasksForView(
    tasks,
    project,
    sections,
    layout,
    i18n,
    opts.asOfDate || opts.filters?.asOfDate,
    opts.workspaceTimezone,
  );
  const visibleTaskIds: TaskPublicId[] = [];

  // Header columns: leading controls cell + visible columns + trailing publicId cell
  const headCells: HTMLElement[] = [
    el(
      "th",
      { cls: "prood-col-select", attrs: { scope: "col", "aria-label": t("bulk.selectAll") } },
      canWrite && tasks.length > 0
        ? el("input", {
            type: "checkbox",
            checked: tasks.length > 0 && state.selectedTaskIds.size === tasks.length,
            attrs: { "data-task-select-all": true, "aria-label": t("bulk.selectAll") },
            on: {
              change: (event) => {
                const checked = (event.target as HTMLInputElement).checked;
                state.selectedTaskIds.clear();
                if (checked) {
                  for (const item of tasks) state.selectedTaskIds.add(item.id);
                }
                rerenderContainer();
              },
            },
          })
        : null,
    ),
  ];
  if (showKeyColumn) headCells.push(el("th", { attrs: { scope: "col" }, text: t("task.col.key") }));
  headCells.push(el("th", { attrs: { scope: "col" }, text: t("task.col.title") }));
  if (showSectionColumn) {
    headCells.push(el("th", { attrs: { scope: "col" }, text: t("list.col.section") }));
  }
  if (showStatusColumn) {
    headCells.push(el("th", { attrs: { scope: "col" }, text: t("task.col.status") }));
  }
  if (showAssigneeColumn) {
    headCells.push(el("th", { attrs: { scope: "col" }, text: t("task.col.assignee") }));
  }
  if (showStartColumn) {
    headCells.push(el("th", { attrs: { scope: "col" }, text: t("list.col.startOn") }));
  }
  if (showDueColumn) {
    headCells.push(el("th", { attrs: { scope: "col" }, text: t("list.col.dueOn") }));
  }
  headCells.push(el("th", { attrs: { scope: "col" }, text: t("task.col.publicId") }));

  const colSpan = headCells.length;
  let dragTaskId: TaskPublicId | null = null;
  const sectionsBlocked = Boolean(opts.sectionsLoadError);
  const allowManualDnd = canWrite && layout.sortBy === "manual" && !sectionsBlocked;
  const showSectionChrome = sections.length > 0 || layout.groupBy !== "section";

  const isParentExpanded = (taskId: TaskPublicId): boolean =>
    layout.subtasksExpanded
      ? !state.collapsedParents.has(taskId)
      : state.expandedParents.has(taskId);

  function buildTaskRow(
    task: TaskDto,
    group: TaskViewGroup,
    isChild = false,
  ): HTMLElement {
    const subTasks = childrenByParent.get(task.id) ?? [];
    const hasSubtasks = subTasks.length > 0;
    const isParentCollapsed = !isParentExpanded(task.id);

    const keyCell = showKeyColumn
      ? el(
          "td",
          { attrs: { "data-label": t("task.col.key") } },
          task.issueKey
            ? el(
                "div",
                { cls: "prood-id-cell" },
                el("code", {
                  id: `key-${task.id}`,
                  cls: "prood-key-badge",
                  attrs: { "data-task-key": task.issueKey },
                  text: task.issueKey,
                }),
                createCopyControl({
                  targetId: `key-${task.id}`,
                  buttonText: t("action.copyKey"),
                  screenReaderSuffix: task.issueKey,
                  copyKind: "key",
                }),
              )
            : "—",
        )
      : null;

    // Leading action/selection cell (SVG buttons only -> keeps th[scope="row"] textContent clean!)
    const selectCheckbox = canWrite
      ? el("input", {
          type: "checkbox",
          checked: state.selectedTaskIds.has(task.id),
          attrs: {
            "data-task-select": task.id,
            "aria-label": t("bulk.selectTask", { title: task.title }),
          },
          on: {
            change: () => {
              if (state.selectedTaskIds.has(task.id)) {
                state.selectedTaskIds.delete(task.id);
              } else {
                state.selectedTaskIds.add(task.id);
              }
              rerenderContainer();
            },
          },
        })
      : null;

    const statusCategory = task.statusId
      ? (statusCategoryById.get(task.statusId) ?? null)
      : null;
    const effectivelyCompleted = isTaskCompleted(task, statusCategory);

    const completeBtn = canWrite
      ? el(
          "button",
          {
            type: "button",
            cls: effectivelyCompleted
              ? "prood-icon-btn prood-complete-btn is-completed"
              : "prood-icon-btn prood-complete-btn",
            attrs: {
              "data-task-complete-toggle": task.id,
              "aria-label": effectivelyCompleted
                ? t("list.markIncomplete")
                : t("list.markComplete"),
              title: effectivelyCompleted
                ? t("list.markIncomplete")
                : t("list.markComplete"),
            },
            on: {
              click: () => {
                const reopenStatus =
                  effectivelyCompleted && statusCategory === "done"
                    ? ([...project.statuses]
                        .sort((a, b) => a.position - b.position)
                        .find((st) => st.category !== "done")?.id ?? null)
                    : undefined;
                void runMutation(() =>
                  updateTask(task.id, {
                    completedAt: effectivelyCompleted
                      ? null
                      : new Date().toISOString(),
                    ...(reopenStatus !== undefined
                      ? { statusId: reopenStatus }
                      : {}),
                    expectedVersion: resolveTaskVersion(task),
                  }),
                );
              },
            },
          },
          makeSvgIcon(
            effectivelyCompleted
              ? "M3.5 8.5l3 3 6-6"
              : "M8 2a6 6 0 1 1 0 12A6 6 0 0 1 8 2",
          ),
        )
      : null;

    const editTitleBtn = canWrite
      ? el(
          "button",
          {
            type: "button",
            cls: "prood-icon-btn prood-inline-edit-trigger",
            attrs: {
              "data-inline-edit-title": task.id,
              "aria-label": t("list.editTitle"),
              title: t("list.editTitle"),
            },
            on: {
              click: () => {
                clearEditModes(state);
                state.editingTitleTaskId = task.id;
                rerenderContainer();
              },
            },
          },
          makeSvgIcon("M11.5 2.5l2 2-8 8H3.5v-2l8-8z"),
        )
      : null;

    const subToggleBtn = hasSubtasks
      ? el(
          "button",
          {
            type: "button",
            cls: "prood-icon-btn",
            attrs: {
              "data-subtask-toggle": task.id,
              "aria-expanded": String(!isParentCollapsed),
              "aria-label": isParentCollapsed
                ? t("list.expandSubtasks")
                : t("list.collapseSubtasks"),
            },
            on: {
              click: () => {
                if (layout.subtasksExpanded) {
                  if (state.collapsedParents.has(task.id)) {
                    state.collapsedParents.delete(task.id);
                  } else {
                    state.collapsedParents.add(task.id);
                  }
                } else {
                  if (state.expandedParents.has(task.id)) {
                    state.expandedParents.delete(task.id);
                  } else {
                    state.expandedParents.add(task.id);
                  }
                }
                rerenderContainer();
              },
            },
          },
          makeSvgIcon(isParentCollapsed ? "M6 4l4 4-4 4" : "M4 6l4 4 4-4"),
        )
      : null;

    const leadingCell = el(
      "td",
      { cls: "prood-list-leading-cell" },
      selectCheckbox,
      completeBtn,
      editTitleBtn,
      subToggleBtn,
    );

    // Title cell (preserved text parity at rest!)
    let titleCellContent: HTMLElement | Array<HTMLElement | null>;
    if (canWrite && state.editingTitleTaskId === task.id) {
      const titleInput = el("input", {
        type: "text",
        cls: "prood-input prood-inline-title-input",
        val: state.titleDrafts.get(task.id) ?? task.title,
        attrs: {
          "data-inline-title-input": task.id,
          autofocus: true,
        },
        on: {
          input: () => {
            state.titleDrafts.set(task.id, titleInput.value);
          },
          keydown: (raw) => {
            const event = raw as KeyboardEvent;
            if (isImeComposing(event)) return;
            if (event.key === "Escape") {
              event.preventDefault();
              clearEditModes(state);
              rerenderContainer();
            } else if (event.key === "Enter") {
              event.preventDefault();
              const nextTitle = titleInput.value.trim();
              if (!nextTitle) return;
              if (nextTitle === task.title) {
                clearEditModes(state);
                rerenderContainer();
                return;
              }
              void runMutation(() =>
                updateTask(task.id, {
                  title: nextTitle,
                  expectedVersion: resolveTaskVersion(task),
                }),
              ).then((ok) => {
                if (ok) {
                  state.titleDrafts.delete(task.id);
                  if (state.editingTitleTaskId === task.id) {
                    clearEditModes(state);
                  }
                  state.rerenderLatest?.();
                }
              });
            }
          },
        },
      });
      titleCellContent = titleInput;
    } else {
      titleCellContent = [
        el("span", {
          cls: effectivelyCompleted
            ? "prood-task-title is-completed"
            : "prood-task-title",
          text: task.title,
        }),
        approvalBadge(task, t),
      ];
    }
    const titleCell = el(
      "th",
      {
        cls: isChild ? "prood-subtask-title-cell" : undefined,
        attrs: { scope: "row" },
      },
      ...(Array.isArray(titleCellContent)
        ? titleCellContent
        : [titleCellContent]),
    );

    // Section cell (when visible)
    const sectionCell = showSectionColumn
      ? el("td", {
          attrs: {
            "data-label": t("list.col.section"),
            "data-task-section": task.sectionId ?? "",
          },
          text:
            (task.sectionId && sectionById.get(task.sectionId)?.name) ||
            t("sections.noSection"),
        })
      : null;

    // Status cell (clean rest-state text, click opens inline <select>)
    let statusCellContent: string | HTMLElement =
      (task.statusId && statusById.get(task.statusId)) || "—";
    if (canWrite && state.editingStatusTaskId === task.id) {
      const sel = el(
        "select",
        {
          cls: "prood-select prood-select-compact",
          attrs: { "data-inline-status-select": task.id },
          on: {
            change: () => {
              const val = sel.value === "none" ? null : (sel.value as StatusId);
              clearEditModes(state);
              void runMutation(() =>
                updateTask(task.id, {
                  statusId: val,
                  expectedVersion: resolveTaskVersion(task),
                }),
              );
            },
            blur: () => {
              clearEditModes(state);
              rerenderContainer();
            },
          },
        },
        el("option", {
          val: "none",
          text: t("taskPane.statusNone"),
          selected: task.statusId === null,
        }),
        ...project.statuses.map((st) =>
          el("option", {
            val: st.id,
            text: st.name,
            selected: task.statusId === st.id,
          }),
        ),
      );
      statusCellContent = sel;
    } else if (canWrite) {
      statusCellContent = el(
        "span",
        { cls: "prood-inline-cell-inner" },
        el("span", { text: statusCellContent }),
        el(
          "button",
          {
            type: "button",
            cls: "prood-icon-btn prood-cell-edit-btn",
            attrs: {
              "data-inline-edit-status": task.id,
              "aria-label": t("list.editStatus"),
              title: t("list.editStatus"),
            },
            on: {
              click: () => {
                clearEditModes(state);
                state.editingStatusTaskId = task.id;
                rerenderContainer();
              },
            },
          },
          makeSvgIcon("M11.5 2.5l2 2-7.5 7.5H4v-2l7.5-7.5z"),
        ),
      );
    }
    const statusCell = showStatusColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell" : undefined,
            attrs: {
              "data-label": t("task.col.status"),
              "data-task-status": task.statusId ?? "",
            },
          },
          statusCellContent,
        )
      : null;

    // Assignee cell (rest state ALWAYS exact name or "—"!)
    let assigneeCellContent: string | HTMLElement =
      task.assigneeDisplayName ?? task.assigneeId ?? "—";
    if (canWrite && state.editingAssigneeTaskId === task.id) {
      const cachedMembers = peekProjectMembersCached(project.id)?.members ?? [];
      const sel = el(
        "select",
        {
          cls: "prood-select prood-select-compact",
          attrs: { "data-inline-assignee-select": task.id },
          on: {
            change: () => {
              const val = sel.value === "" ? null : sel.value;
              clearEditModes(state);
              void runMutation(() =>
                updateTask(task.id, {
                  assigneeId: val as TaskDto["assigneeId"],
                  expectedVersion: resolveTaskVersion(task),
                }),
              );
            },
            blur: () => {
              clearEditModes(state);
              rerenderContainer();
            },
          },
        },
        el("option", {
          val: "",
          text: t("taskPane.unassigned"),
          selected: task.assigneeId === null,
        }),
        ...cachedMembers.map((m) =>
          el("option", {
            val: m.userId,
            text: m.displayName,
            selected: task.assigneeId === m.userId,
          }),
        ),
      );
      assigneeCellContent = sel;
    } else if (canWrite) {
      assigneeCellContent = el(
        "span",
        { cls: "prood-inline-cell-inner" },
        el("span", { text: assigneeCellContent }),
        el(
          "button",
          {
            type: "button",
            cls: "prood-icon-btn prood-cell-edit-btn",
            attrs: {
              "data-inline-edit-assignee": task.id,
              "aria-label": t("list.editAssignee"),
              title: t("list.editAssignee"),
            },
            on: {
              click: () => {
                clearEditModes(state);
                state.editingAssigneeTaskId = task.id;
                if (!peekProjectMembersCached(project.id)?.fresh) {
                  void loadProjectMembersCached(project.id).then((members) => {
                    if (activeListState !== state) return;
                    if (
                      state.editingAssigneeTaskId === task.id &&
                      (members.length > 0 ||
                        Boolean(peekProjectMembersCached(project.id)?.fresh))
                    ) {
                      state.rerenderLatest?.();
                    }
                  });
                }
                rerenderContainer();
              },
            },
          },
          makeSvgIcon("M11.5 2.5l2 2-7.5 7.5H4v-2l7.5-7.5z"),
        ),
      );
    }
    const assigneeCell = showAssigneeColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell" : undefined,
            attrs: {
              "data-label": t("task.col.assignee"),
              "data-task-assignee": task.assigneeId ?? "",
            },
          },
          assigneeCellContent,
        )
      : null;

    // Due date cell (when visible)
    const startCell = showStartColumn
      ? el(
          "td",
          {
            attrs: {
              "data-label": t("list.col.startOn"),
              "data-task-start": task.startOn ?? "",
            },
          },
          task.startOn ?? "—",
        )
      : null;

    let dueCellContent: string | HTMLElement = task.dueOn ?? "—";
    if (canWrite && state.editingDueTaskId === task.id) {
      const dateInput = el("input", {
        type: "date",
        cls: "prood-input prood-input-compact",
        val: task.dueOn ?? "",
        attrs: { "data-inline-due-input": task.id },
        on: {
          change: () => {
            const val = dateInput.value === "" ? null : dateInput.value;
            clearEditModes(state);
            void runMutation(() =>
              updateTask(task.id, {
                dueOn: val,
                expectedVersion: resolveTaskVersion(task),
              }),
            );
          },
          keydown: (raw) => {
            if ((raw as KeyboardEvent).key === "Escape") {
              clearEditModes(state);
              rerenderContainer();
            }
          },
        },
      });
      dueCellContent = dateInput;
    } else if (canWrite) {
      dueCellContent = el(
        "span",
        { cls: "prood-inline-cell-inner" },
        el("span", { text: dueCellContent }),
        el(
          "button",
          {
            type: "button",
            cls: "prood-icon-btn prood-cell-edit-btn",
            attrs: {
              "data-inline-edit-due": task.id,
              "aria-label": t("list.editDue"),
              title: t("list.editDue"),
            },
            on: {
              click: () => {
                clearEditModes(state);
                state.editingDueTaskId = task.id;
                rerenderContainer();
              },
            },
          },
          makeSvgIcon("M11.5 2.5l2 2-7.5 7.5H4v-2l7.5-7.5z"),
        ),
      );
    }
    const dueCell = showDueColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell" : undefined,
            attrs: {
              "data-label": t("list.col.dueOn"),
              "data-task-due": task.dueOn ?? "",
            },
          },
          dueCellContent,
        )
      : null;

    const addSubtaskBtn =
      canWrite && !task.parentTaskId
        ? el(
            "button",
            {
              type: "button",
              cls: "prood-icon-btn",
              attrs: {
                "data-inline-add-subtask": task.id,
                "aria-label": t("taskPane.addSubtask"),
                title: t("taskPane.addSubtask"),
              },
              on: {
                click: () => {
                  state.addingSubtaskFor =
                    state.addingSubtaskFor === task.id ? null : task.id;
                  rerenderContainer();
                },
              },
            },
            makeSvgIcon("M8 3v10M3 8h10"),
          )
        : null;

    const rowClasses = [
      opts.highlightedTaskId === task.id || opts.selectedTaskId === task.id
        ? "prood-row-highlight"
        : "",
      isChild ? "prood-subtask-row" : "",
      state.selectedTaskIds.has(task.id) ? "is-selected" : "",
    ]
      .filter(Boolean)
      .join(" ");

    const row = el(
      "tr",
      {
        cls: rowClasses || undefined,
        attrs: {
          "data-task-row": task.id,
          ...(task.sectionId ? { "data-task-section-id": task.sectionId } : {}),
          ...(allowManualDnd ? { draggable: "true" } : {}),
          ...(opts.onSelectTask
            ? {
                tabindex: 0,
                "aria-label": t("aria.taskRow", { title: task.title }),
              }
            : {}),
        },
        on: opts.onSelectTask
          ? {
              click: (event) => {
                const target = event.target as Element | null;
                if (target?.closest("button, a, input, select, textarea")) return;
                opts.onSelectTask!(task.id);
              },
              keydown: (event) => {
                if (
                  isImeComposing(event as KeyboardEvent) ||
                  event.target !== event.currentTarget
                ) {
                  return;
                }
                const key = (event as KeyboardEvent).key;
                if (key === "Enter" || key === " ") {
                  event.preventDefault();
                  opts.onSelectTask!(task.id);
                }
              },
            }
          : undefined,
      },
      leadingCell,
      keyCell,
      titleCell,
      sectionCell,
      statusCell,
      assigneeCell,
      startCell,
      dueCell,
      el(
        "td",
        { attrs: { "data-label": t("task.col.publicId") } },
        el(
          "div",
          { cls: "prood-id-cell" },
          el("code", {
            id: `id-${task.id}`,
            cls: "prood-mono",
            attrs: { "data-task-public-id": task.id },
            text: task.id,
          }),
          createCopyControl({
            targetId: `id-${task.id}`,
            buttonText: t("action.copyId"),
            screenReaderSuffix: task.id,
            copyKind: "id",
          }),
          addSubtaskBtn,
        ),
      ),
    );

    if (allowManualDnd) {
      row.addEventListener("dragstart", (event) => {
        dragTaskId = task.id;
        event.dataTransfer?.setData("text/plain", task.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        row.classList.add("is-dragging");
      });
      row.addEventListener("dragend", () => {
        dragTaskId = null;
        row.classList.remove("is-dragging");
      });
      row.addEventListener("dragover", (event) => {
        if (!dragTaskId || dragTaskId === task.id) return;
        const dragged = tasks.find((item) => item.id === dragTaskId);
        if (
          layout.groupBy !== "section" &&
          layout.groupBy !== "none" &&
          (!dragged || !group.tasks.some((item) => item.id === dragged.id))
        ) {
          return;
        }
        event.preventDefault();
        if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
      });
      row.addEventListener("drop", (event) => {
        event.preventDefault();
        const draggedId =
          dragTaskId ??
          (event.dataTransfer?.getData("text/plain") as TaskPublicId);
        dragTaskId = null;
        if (!draggedId || draggedId === task.id) return;
        const draggedTask = tasks.find((item) => item.id === draggedId);
        if (!draggedTask) return;
        if (
          layout.groupBy !== "section" &&
          layout.groupBy !== "none" &&
          !group.tasks.some((item) => item.id === draggedTask.id)
        ) {
          return;
        }
        const rect = row.getBoundingClientRect();
        const position =
          rect.height > 0 && event.clientY < rect.top + rect.height / 2
            ? "before"
            : "after";
        let effectiveTarget: TaskDto = task;
        let effectivePosition: "before" | "after" = position;
        if (
          draggedTask.parentTaskId === null &&
          effectiveTarget.parentTaskId !== null
        ) {
          const byId = new Map(group.tasks.map((item) => [item.id, item]));
          let cur: TaskDto | undefined = effectiveTarget;
          const seen = new Set<TaskPublicId>();
          while (cur && cur.parentTaskId !== null && !seen.has(cur.id)) {
            seen.add(cur.id);
            cur = byId.get(cur.parentTaskId);
          }
          if (!cur || cur.parentTaskId !== null) return;
          effectiveTarget = cur;
          effectivePosition = "after";
        }
        if (
          effectiveTarget.parentTaskId !== draggedTask.parentTaskId ||
          effectiveTarget.id === draggedTask.id
        ) {
          return;
        }
        const siblingScope = group.tasks.filter(
          (item) => item.parentTaskId === draggedTask.parentTaskId,
        );
        const neighbors = computeListDropNeighbors(
          siblingScope,
          draggedTask.id,
          effectiveTarget.id,
          effectivePosition,
        );
        if (!neighbors) return;
        const sectionUpdate =
          layout.groupBy === "section" &&
          draggedTask.sectionId !== group.sectionId
            ? { sectionId: group.sectionId }
            : {};
        void runMutation(() =>
          reorderTask(draggedTask.id, {
            ...neighbors,
            ...sectionUpdate,
          }),
        );
      });
    }

    return row;
  }

  const bodies: HTMLElement[] = [];
  for (const group of groups) {
    const tbody = el("tbody", {
      attrs: { "data-list-group": group.key },
    });
    const collapseKey = `${layout.groupBy}:${group.key}`;
    const isGroupCollapsed =
      showSectionChrome && state.collapsedGroups.has(collapseKey);

    if (showSectionChrome) {
      const sec = group.section;
      const collapseBtn = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: {
          "data-section-collapse": group.key,
          "aria-expanded": String(!isGroupCollapsed),
        },
        text: isGroupCollapsed ? "▸" : "▾",
        on: {
          click: () => {
            if (state.collapsedGroups.has(collapseKey)) {
              state.collapsedGroups.delete(collapseKey);
            } else {
              state.collapsedGroups.add(collapseKey);
            }
            rerenderContainer();
          },
        },
      });

      let titleEl: HTMLElement;
      if (canWrite && sec && state.renamingSectionId === sec.id) {
        const renameInput = el("input", {
          type: "text",
          cls: "prood-input prood-input-compact",
          val: state.sectionRenameDrafts.get(sec.id) ?? sec.name,
          attrs: { "data-section-rename-input": sec.id, maxlength: 120 },
          on: {
            input: () => {
              state.sectionRenameDrafts.set(sec.id, renameInput.value);
            },
          },
        });
        titleEl = el(
          "form",
          {
            cls: "prood-inline-form",
            attrs: { "data-section-rename-form": sec.id },
            on: {
              submit: (event) => {
                event.preventDefault();
                const name = renameInput.value.trim();
                if (!name || name === sec.name) {
                  state.sectionRenameDrafts.delete(sec.id);
                  state.renamingSectionId = null;
                  rerenderContainer();
                  return;
                }
                void runMutation(() =>
                  updateProjectSection(project.id, sec.id, {
                    name,
                    expectedVersion: resolveSectionVersion(sec),
                  }),
                ).then((ok) => {
                  if (ok) {
                    state.sectionRenameDrafts.delete(sec.id);
                    if (state.renamingSectionId === sec.id) {
                      state.renamingSectionId = null;
                    }
                    state.rerenderLatest?.();
                  }
                });
              },
            },
          },
          renameInput,
          el("button", {
            type: "submit",
            cls: "prood-btn-primary prood-btn-compact",
            text: t("viewTabs.renameSave"),
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("action.cancel"),
            on: {
              click: () => {
                state.sectionRenameDrafts.delete(sec.id);
                state.renamingSectionId = null;
                rerenderContainer();
              },
            },
          }),
        );
      } else {
        titleEl = el("strong", {
          cls: "prood-list-section-name",
          attrs: { "data-section-name": group.key },
          text: group.label,
        });
      }

      const sectionControls =
        canWrite && !sectionsBlocked && sec
          ? el(
              "div",
              { cls: "prood-section-header-actions" },
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: { "data-section-rename": sec.id },
                text: t("sections.rename"),
                on: {
                  click: () => {
                    state.renamingSectionId = sec.id;
                    rerenderContainer();
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: { "data-section-move-up": sec.id },
                disabled:
                  computeSectionReorderNeighbors(sections, sec.id, "up") ===
                  null,
                text: "↑",
                on: {
                  click: () => {
                    const neighbors = computeSectionReorderNeighbors(
                      sections,
                      sec.id,
                      "up",
                    );
                    if (!neighbors) return;
                    void runMutation(() =>
                      reorderProjectSection(project.id, sec.id, {
                        ...neighbors,
                        expectedVersion: resolveSectionVersion(sec),
                      }),
                    );
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: { "data-section-move-down": sec.id },
                disabled:
                  computeSectionReorderNeighbors(sections, sec.id, "down") ===
                  null,
                text: "↓",
                on: {
                  click: () => {
                    const neighbors = computeSectionReorderNeighbors(
                      sections,
                      sec.id,
                      "down",
                    );
                    if (!neighbors) return;
                    void runMutation(() =>
                      reorderProjectSection(project.id, sec.id, {
                        ...neighbors,
                        expectedVersion: resolveSectionVersion(sec),
                      }),
                    );
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: { "data-section-delete": sec.id },
                text: t("sections.delete"),
                on: {
                  click: () => {
                    state.deletingSectionId =
                      state.deletingSectionId === sec.id ? null : sec.id;
                    state.deleteFallbackSectionId = "";
                    rerenderContainer();
                  },
                },
              }),
            )
          : null;

      let deleteConfirmEl: HTMLElement | null = null;
      if (canWrite && sec && state.deletingSectionId === sec.id) {
        const fallbackSections = sections.filter((other) => other.id !== sec.id);
        const activeFallback: SectionId | "" = fallbackSections.some(
          (other) => other.id === state.deleteFallbackSectionId,
        )
          ? state.deleteFallbackSectionId
          : "";
        state.deleteFallbackSectionId = activeFallback;
        const fallbackSelect = el(
          "select",
          {
            cls: "prood-select prood-select-compact",
            attrs: { "data-section-delete-fallback": sec.id },
            on: {
              change: () => {
                state.deleteFallbackSectionId =
                  fallbackSelect.value as SectionId | "";
              },
            },
          },
          el("option", {
            val: "",
            text: t("sections.noSection"),
            selected: activeFallback === "",
          }),
          ...fallbackSections.map((other) =>
            el("option", {
              val: other.id,
              text: other.name,
              selected: activeFallback === other.id,
            }),
          ),
        );
        fallbackSelect.value = activeFallback;
        deleteConfirmEl = el(
          "div",
          {
            cls: "prood-inline-form prood-section-delete-confirm",
            attrs: { "data-section-delete-confirm": sec.id },
          },
          fallbackSelect,
          el("button", {
            type: "button",
            cls: "prood-btn-primary prood-btn-compact",
            attrs: { "data-section-delete-submit": sec.id },
            text: t("sections.confirmDelete"),
            on: {
              click: () => {
                const fallbackSectionId = fallbackSelect.value
                  ? (fallbackSelect.value as SectionId)
                  : null;
                state.deletingSectionId = null;
                state.deleteFallbackSectionId = "";
                void runMutation(() =>
                  deleteProjectSection(project.id, sec.id, {
                    fallbackSectionId,
                    expectedVersion: resolveSectionVersion(sec),
                  }),
                );
              },
            },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("action.cancel"),
            on: {
              click: () => {
                state.deletingSectionId = null;
                state.deleteFallbackSectionId = "";
                rerenderContainer();
              },
            },
          }),
        );
      }

      const headerRow = el(
        "tr",
        {
          cls: "prood-list-section-row",
          attrs: { "data-section-header": group.key },
        },
        el(
          "td",
          { attrs: { colspan: colSpan } },
          el(
            "div",
            { cls: "prood-list-section-header" },
            collapseBtn,
            titleEl,
            el("span", {
              cls: "prood-badge",
              text: formatTaskCount(group.tasks.length),
            }),
            sectionControls,
          ),
          deleteConfirmEl,
        ),
      );

      if (allowManualDnd && layout.groupBy === "section") {
        headerRow.addEventListener("dragover", (event) => {
          if (!dragTaskId) return;
          event.preventDefault();
          if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
        });
        headerRow.addEventListener("drop", (event) => {
          event.preventDefault();
          const draggedId =
            dragTaskId ??
            (event.dataTransfer?.getData("text/plain") as TaskPublicId);
          dragTaskId = null;
          const dragged = tasks.find((item) => item.id === draggedId);
          if (!dragged || dragged.parentTaskId !== null) return;
          const siblingScope = group.tasks.filter(
            (item) => item.parentTaskId === null,
          );
          const neighbors = computeListDropNeighbors(
            siblingScope,
            dragged.id,
            null,
            "end",
          );
          if (!neighbors) return;
          void runMutation(() =>
            reorderTask(dragged.id, {
              ...neighbors,
              sectionId: group.sectionId,
            }),
          );
        });
      }

      tbody.appendChild(headerRow);
    }

    if (!isGroupCollapsed) {
      // Group parents first with recursive subtask indentation; keep orphan/filtered children visible too
      const groupTaskIds = new Set(group.tasks.map((item) => item.id));
      const renderedIds = new Set<TaskPublicId>();
      const appendTaskSubtree = (task: TaskDto, isChild: boolean): void => {
        if (renderedIds.has(task.id)) return;
        renderedIds.add(task.id);
        visibleTaskIds.push(task.id);
        tbody.appendChild(buildTaskRow(task, group, isChild));
        const subChildren = group.tasks.filter(
          (candidate) => candidate.parentTaskId === task.id,
        );
        const expanded = isParentExpanded(task.id);
        if (expanded) {
          for (const sub of subChildren) {
            appendTaskSubtree(sub, true);
          }
        }
        if (canWrite && state.addingSubtaskFor === task.id) {
          const subInput = el("input", {
            type: "text",
            cls: "prood-input prood-input-compact",
            val: state.subtaskDrafts.get(task.id) ?? "",
            placeholder: t("taskPane.subtaskPlaceholder"),
            attrs: { "data-inline-subtask-input": task.id },
            on: {
              input: () => state.subtaskDrafts.set(task.id, subInput.value),
            },
          });
          tbody.appendChild(
            el(
              "tr",
              { cls: "prood-inline-quick-add-row" },
              el(
                "td",
                { attrs: { colspan: colSpan } },
                el(
                  "form",
                  {
                    cls: "prood-inline-form",
                    attrs: { "data-inline-subtask-form": task.id },
                    on: {
                      submit: (event) => {
                        event.preventDefault();
                        const title = subInput.value.trim();
                        if (!title) return;
                        state.subtaskDrafts.set(task.id, title);
                        void runMutation(() =>
                          createTask(project.id, {
                            title,
                            parentTaskId: task.id,
                            ...(task.sectionId ? { sectionId: task.sectionId } : {}),
                          }),
                        ).then((created) => {
                          if (created) {
                            if (state.subtaskDrafts.get(task.id) === title) {
                              state.subtaskDrafts.delete(task.id);
                            }
                            if (state.addingSubtaskFor === task.id) {
                              state.addingSubtaskFor = null;
                            }
                            state.rerenderLatest?.();
                          }
                        });
                      },
                    },
                  },
                  subInput,
                  el("button", {
                    type: "submit",
                    cls: "prood-btn-primary prood-btn-compact",
                    text: t("taskPane.addSubtaskSubmit"),
                  }),
                  el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact",
                    text: t("action.cancel"),
                    on: {
                      click: () => {
                        state.addingSubtaskFor = null;
                        rerenderContainer();
                      },
                    },
                  }),
                ),
              ),
            ),
          );
        }
      };
      for (const task of group.tasks) {
        const hasVisibleParent =
          task.parentTaskId !== null && groupTaskIds.has(task.parentTaskId);
        if (hasVisibleParent) continue;
        appendTaskSubtree(task, false);
      }

      if (canWrite && showSectionChrome && layout.groupBy === "section") {
        const quickInput = el("input", {
          type: "text",
          cls: "prood-input prood-input-compact",
          val: state.sectionQuickDrafts.get(group.key) ?? "",
          placeholder: t("sections.quickAddPlaceholder"),
          attrs: { "data-section-quick-add": group.key },
          on: {
            input: () =>
              state.sectionQuickDrafts.set(group.key, quickInput.value),
          },
        });
        tbody.appendChild(
          el(
            "tr",
            { cls: "prood-inline-quick-add-row" },
            el(
              "td",
              { attrs: { colspan: colSpan } },
              el(
                "form",
                {
                  cls: "prood-inline-form",
                  attrs: { "data-section-quick-add-form": group.key },
                  on: {
                    submit: (event) => {
                      event.preventDefault();
                      const title = quickInput.value.trim();
                      if (!title) return;
                      state.sectionQuickDrafts.set(group.key, title);
                      if (opts.onSubmitCreateInSection) {
                        void Promise.resolve(
                          opts.onSubmitCreateInSection(
                            title,
                            undefined,
                            group.sectionId,
                          ),
                        ).then((created) => {
                          if (
                            created !== false &&
                            state.sectionQuickDrafts.get(group.key) === title
                          ) {
                            state.sectionQuickDrafts.delete(group.key);
                            state.rerenderLatest?.();
                          }
                        });
                      } else {
                        void runMutation(() =>
                          createTask(project.id, {
                            title,
                            ...(group.sectionId
                              ? { sectionId: group.sectionId }
                              : {}),
                          }),
                        ).then((created) => {
                          if (
                            created &&
                            state.sectionQuickDrafts.get(group.key) === title
                          ) {
                            state.sectionQuickDrafts.delete(group.key);
                            state.rerenderLatest?.();
                          }
                        });
                      }
                    },
                  },
                },
                quickInput,
                el("button", {
                  type: "submit",
                  cls: "prood-btn-secondary prood-btn-compact",
                  attrs: { "data-section-quick-add-submit": group.key },
                  text: t("sections.quickAddSubmit"),
                }),
              ),
            ),
          ),
        );
      }
    }

    bodies.push(tbody);
  }

  const table = el(
    "table",
    { cls: "prood-table" },
    el("caption", {
      id: "prood-task-table-caption",
      cls: "prood-sr-only",
      text: t("task.tableCaption"),
    }),
    el("thead", {}, el("tr", {}, ...headCells)),
    ...bodies,
  );

  container.appendChild(
    el(
      "div",
      {
        cls: "prood-table-wrap",
        attrs: {
          tabindex: 0,
          role: "region",
          "aria-labelledby": "prood-task-table-caption",
        },
      },
      table,
    ),
  );

  if (canWrite && !sectionsBlocked) {
    appendAddSectionControl(
      container,
      project,
      state,
      t,
      rerenderContainer,
      runMutation,
    );
  }

  opts.onVisibleTaskIdsChange?.(visibleTaskIds);
  return container;
}

function appendAddSectionControl(
  container: HTMLElement,
  project: ProjectDto,
  state: ListViewLocalState,
  t: I18nInstance["t"],
  rerenderContainer: () => void,
  runMutation: (
    action: () => Promise<{ ok: boolean; messageKey?: string }>,
    refreshAfter?: boolean,
  ) => Promise<boolean>,
): void {
  const wrap = el("div", { cls: "prood-add-section-wrap" });
  if (!state.addSectionOpen) {
    wrap.appendChild(
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: { "data-add-section-btn": true },
        text: t("sections.add"),
        on: {
          click: () => {
            state.addSectionOpen = true;
            rerenderContainer();
          },
        },
      }),
    );
  } else {
    const input = el("input", {
      type: "text",
      cls: "prood-input prood-input-compact",
      val: state.addSectionDraft,
      placeholder: t("sections.namePlaceholder"),
      attrs: { "data-add-section-input": true, maxlength: 120, autofocus: true },
      on: {
        input: () => {
          state.addSectionDraft = input.value;
        },
      },
    });
    wrap.appendChild(
      el(
        "form",
        {
          cls: "prood-inline-form",
          attrs: { "data-add-section-form": true },
          on: {
            submit: (event) => {
              event.preventDefault();
              const name = input.value.trim();
              if (!name) return;
              void runMutation(() =>
                createProjectSection(project.id, { name }),
              ).then((ok) => {
                if (ok) {
                  state.addSectionDraft = "";
                  state.addSectionOpen = false;
                  state.rerenderLatest?.();
                }
              });
            },
          },
        },
        input,
        el("button", {
          type: "submit",
          cls: "prood-btn-primary prood-btn-compact",
          attrs: { "data-add-section-submit": true },
          text: t("sections.create"),
        }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("action.cancel"),
          on: {
            click: () => {
              state.addSectionDraft = "";
              state.addSectionOpen = false;
              rerenderContainer();
            },
          },
        }),
      ),
    );
  }
  container.appendChild(wrap);
}
