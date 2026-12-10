import type {
  CustomFieldDefinitionDto,
  ProjectMemberDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  TaskDto,
} from "@prood/contracts";
import {
  isTaskCompleted,
  type CustomFieldValue,
  type ProjectViewColumnId,
  type StatusId,
  type TaskKind,
  type TaskPublicId,
  type TaskTemplateId,
} from "@prood/domain";
import { createTask } from "./api.js";
import { createCopyControl } from "./clipboard.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import { canWriteProject } from "./project-permissions.js";
import {
  loadProjectMembersCached,
  peekProjectMembersCached,
  reorderTask,
  updateTask,
} from "./task-api.js";
import { renderActiveFilterChips, renderFilterBar } from "./task-list/filters.js";
import { appendAddSectionControl, buildSectionHeaderRow } from "./task-list/sections.js";
import {
  advanceMutationVersions,
  approvalBadge,
  clearEditModes,
  getListState,
  isListStateCurrent,
  makeSvgIcon,
  milestoneBadge,
  renderTaskProgressBar,
  resetTaskListState,
  scheduleFocus,
  type RunListMutation,
  type TaskListViewOptions,
} from "./task-list/state.js";
import { buildBulkActionBar, buildListToolbar } from "./task-list/toolbar-and-bulk.js";
import {
  computeListDropNeighbors,
  groupTasksForView,
  normalizeViewLayout,
  resolveOrderedListColumns,
  subGroupTasksForView,
  type ListDataColumnId,
  type TaskViewGroup,
} from "./workspace/task-view-model.js";

export type { TaskListViewOptions } from "./task-list/state.js";
export { renderFilterBar, resetTaskListState };

function formatTaskCustomFieldBadgeValue(
  def: CustomFieldDefinitionDto,
  val: unknown,
  t: I18nInstance["t"],
  members?: readonly ProjectMemberDto[],
): string {
  if (def.fieldType === "boolean") {
    return val ? t("taskPane.customFields.boolTrue") : t("taskPane.customFields.boolFalse");
  }
  if (def.fieldType === "single_select") {
    return def.options.find((o) => o.id === val)?.label ?? String(val);
  }
  if (def.fieldType === "multi_select" && Array.isArray(val)) {
    return val
      .map((optId) => def.options.find((o) => o.id === optId)?.label ?? String(optId))
      .join(", ");
  }
  if (def.fieldType === "user" && typeof val === "string") {
    const member = members?.find((m) => m.userId === val);
    return member?.displayName ?? val;
  }
  return String(val);
}

function appendInlineAssigneeSelectOptions(
  select: HTMLSelectElement,
  members: readonly ProjectMemberDto[],
  selectedUserId: string,
  t: I18nInstance["t"],
): void {
  const options: HTMLOptionElement[] = [
    el("option", {
      val: "",
      text: t("taskPane.unassigned"),
      selected: selectedUserId === "",
    }),
    ...members.map((m) =>
      el("option", {
        val: m.userId,
        text: m.displayName,
        selected: selectedUserId === m.userId,
      }),
    ),
  ];
  if (
    selectedUserId !== "" &&
    !members.some((m) => m.userId === selectedUserId)
  ) {
    options.push(
      el("option", {
        val: selectedUserId,
        text: selectedUserId,
        selected: true,
      }),
    );
  }
  select.replaceChildren(...options);
  select.value = selectedUserId;
}

/** Renders the project List View table, toolbar, filters, bulk bar, and inline editing/reordering controls. */
export function renderTaskListView(opts: TaskListViewOptions): HTMLElement {
  const { project, tasks, i18n } = opts;
  const { t, formatTaskCount } = i18n;
  const canWrite = canWriteProject(project);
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
  let liveDraftTaskKind: TaskKind = opts.draftTaskKind ?? "task";

  const rerenderContainer = () => {
    const parent = container.parentNode;
    if (!parent) return;
    const replacement = renderTaskListView({
      ...opts,
      draftTitle: liveDraftTitle,
      draftStatusId: liveDraftStatusId,
      draftTaskKind: liveDraftTaskKind,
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

  const runMutation: RunListMutation = (action, refreshAfter = true) => {
    if (!canWriteProject(project) || !isListStateCurrent(state)) {
      return Promise.resolve(false);
    }
    if (state.pendingMutations === 0) {
      state.errorText = "";
    }
    state.pendingMutations += 1;
    const execute = async (): Promise<boolean> => {
      try {
        if (!isListStateCurrent(state)) return false;
        const res = await action();
        if (!isListStateCurrent(state)) return false;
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
    project.icon
      ? el("span", {
          cls: "prood-project-icon",
          attrs: {
            "aria-hidden": "true",
            "data-project-header-icon": true,
          },
          text: project.icon,
        })
      : null,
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
    project.projectStatus
      ? el("span", {
          cls: "prood-project-status-badge",
          attrs: {
            "data-project-status-badge": true,
            "data-project-status": project.projectStatus,
          },
          text: t(`project.status.${project.projectStatus}`),
        })
      : null,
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

  const toolbar = buildListToolbar({
    state,
    project: opts.project,
    canWrite,
    layout,
    hiddenColumns,
    t,
    emitLayout,
    rerenderContainer,
    onRefresh: opts.onRefresh,
    onOpenShortcuts: opts.onOpenShortcuts,
  });
  container.append(toolbar);
  if (state.csvError) {
    container.appendChild(
      el("p", {
        cls: "prood-error",
        attrs: { role: "alert", "data-list-csv-error": true },
        text: state.csvError,
      }),
    );
  } else if (state.csvNotice) {
    container.appendChild(
      el("p", {
        cls: "prood-notice",
        attrs: { role: "status", "data-list-csv-notice": true },
        text: state.csvNotice,
      }),
    );
  }
  container.append(renderFilterBar(opts));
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
    const kindSelect = el(
      "select",
      {
        id: "prood-new-task-kind",
        cls: "prood-select",
        attrs: { "data-create-task-kind": true },
      },
      el("option", {
        val: "task",
        text: t("task.kind.task"),
        selected: liveDraftTaskKind !== "milestone",
      }),
      el("option", {
        val: "milestone",
        text: t("task.kind.milestone"),
        selected: liveDraftTaskKind === "milestone",
      }),
    );
    kindSelect.value = liveDraftTaskKind;
    const emitDraft = () => {
      liveDraftTitle = titleInput.value;
      liveDraftStatusId = (statusSelect.value as StatusId | "") || "";
      liveDraftTaskKind =
        kindSelect.value === "milestone" ? "milestone" : "task";
      opts.onDraftChange(liveDraftTitle, liveDraftStatusId, liveDraftTaskKind);
    };
    titleInput.addEventListener("input", emitDraft);
    statusSelect.addEventListener("change", emitDraft);
    kindSelect.addEventListener("change", emitDraft);

    const requiredDefs = (opts.customFields ?? []).filter(
      (f) => f.deletedAt === null && f.required,
    );
    if (state.pendingCreateSubmit && !opts.creating) {
      if (!opts.createError) {
        state.createCustomFieldDrafts.clear();
      }
      state.pendingCreateSubmit = false;
    }
    const activeReqIds = new Set(requiredDefs.map((d) => d.id));
    for (const draftKey of Array.from(state.createCustomFieldDrafts.keys())) {
      if (!activeReqIds.has(draftKey as CustomFieldDefinitionDto["id"])) {
        state.createCustomFieldDrafts.delete(draftKey);
      }
    }
    const requiredFieldGetters: Array<() => [string, CustomFieldValue | null]> =
      [];
    const requiredFieldNodes: HTMLElement[] = [];
    for (const def of requiredDefs) {
      const controlId = `prood-new-task-cf-${def.id}`;
      const existingDraft = state.createCustomFieldDrafts.get(def.id);
      let getValue: () => CustomFieldValue | null = () => null;
      let control: HTMLElement;
      switch (def.fieldType) {
        case "text": {
          const inp = el("input", {
            id: controlId,
            type: "text",
            cls: "prood-input prood-input-compact",
            val: typeof existingDraft === "string" ? existingDraft : "",
            required: true,
            attrs: { "data-create-cf-input": def.id },
            on: {
              input: () => {
                if (inp.value === "") state.createCustomFieldDrafts.delete(def.id);
                else state.createCustomFieldDrafts.set(def.id, inp.value);
              },
            },
          });
          getValue = () => (inp.value === "" ? null : inp.value);
          control = inp;
          break;
        }
        case "number": {
          const inp = el("input", {
            id: controlId,
            type: "number",
            cls: "prood-input prood-input-compact",
            val: typeof existingDraft === "number" ? String(existingDraft) : "",
            required: true,
            attrs: { step: "any", "data-create-cf-input": def.id },
            on: {
              input: () => {
                if (inp.value.trim() === "") {
                  state.createCustomFieldDrafts.delete(def.id);
                } else {
                  const n = Number(inp.value);
                  if (Number.isFinite(n)) state.createCustomFieldDrafts.set(def.id, n);
                  else state.createCustomFieldDrafts.delete(def.id);
                }
              },
            },
          });
          getValue = () => {
            if (inp.value.trim() === "") return null;
            const n = Number(inp.value);
            return Number.isFinite(n) ? n : null;
          };
          control = inp;
          break;
        }
        case "date": {
          const inp = el("input", {
            id: controlId,
            type: "date",
            cls: "prood-input prood-input-compact",
            val: typeof existingDraft === "string" ? existingDraft : "",
            required: true,
            attrs: { "data-create-cf-input": def.id },
            on: {
              change: () => {
                if (inp.value === "") state.createCustomFieldDrafts.delete(def.id);
                else state.createCustomFieldDrafts.set(def.id, inp.value);
              },
            },
          });
          getValue = () => (inp.value === "" ? null : inp.value);
          control = inp;
          break;
        }
        case "boolean": {
          const initBool =
            existingDraft === true
              ? "true"
              : existingDraft === false
                ? "false"
                : "";
          const sel = el(
            "select",
            {
              id: controlId,
              cls: "prood-select",
              required: true,
              attrs: { "data-create-cf-input": def.id },
              on: {
                change: () => {
                  if (sel.value === "true") state.createCustomFieldDrafts.set(def.id, true);
                  else if (sel.value === "false") state.createCustomFieldDrafts.set(def.id, false);
                  else state.createCustomFieldDrafts.delete(def.id);
                },
              },
            },
            el("option", { val: "", text: t("taskPane.customFields.unset"), selected: initBool === "" }),
            el("option", { val: "true", text: t("taskPane.customFields.boolTrue"), selected: initBool === "true" }),
            el("option", { val: "false", text: t("taskPane.customFields.boolFalse"), selected: initBool === "false" }),
          );
          sel.value = initBool;
          getValue = () =>
            sel.value === "true" ? true : sel.value === "false" ? false : null;
          control = sel;
          break;
        }
        case "single_select": {
          const activeOpts = def.options.filter((o) => !o.archived);
          const initOpt = typeof existingDraft === "string" ? existingDraft : "";
          const validInitOpt = activeOpts.some((o) => o.id === initOpt) ? initOpt : "";
          if (typeof existingDraft === "string" && !validInitOpt) {
            state.createCustomFieldDrafts.delete(def.id);
          }
          const sel = el(
            "select",
            {
              id: controlId,
              cls: "prood-select",
              required: true,
              attrs: { "data-create-cf-input": def.id },
              on: {
                change: () => {
                  if (sel.value === "") state.createCustomFieldDrafts.delete(def.id);
                  else state.createCustomFieldDrafts.set(def.id, sel.value);
                },
              },
            },
            el("option", { val: "", text: t("taskPane.customFields.unset"), selected: validInitOpt === "" }),
            ...activeOpts.map((opt) =>
              el("option", { val: opt.id, text: opt.label, selected: validInitOpt === opt.id }),
            ),
          );
          sel.value = validInitOpt;
          getValue = () => (sel.value === "" ? null : sel.value);
          control = sel;
          break;
        }
        case "multi_select": {
          const activeOpts = def.options.filter((o) => !o.archived);
          const activeOptIds = new Set<string>(activeOpts.map((o) => o.id));
          const selected = new Set<string>(
            (Array.isArray(existingDraft) ? existingDraft : []).filter((id) =>
              activeOptIds.has(id),
            ),
          );
          if (Array.isArray(existingDraft)) {
            if (selected.size > 0) {
              state.createCustomFieldDrafts.set(def.id, Array.from(selected));
            } else {
              state.createCustomFieldDrafts.delete(def.id);
            }
          }
          const row = el(
            "div",
            {
              id: controlId,
              cls: "prood-row prood-row-wrap prood-row-gap-xs",
              attrs: { "data-create-cf-input": def.id },
            },
            ...activeOpts.map((opt) => {
              const cb = el("input", {
                type: "checkbox",
                val: opt.id,
                checked: selected.has(opt.id),
                on: {
                  change: () => {
                    if (cb.checked) selected.add(opt.id);
                    else selected.delete(opt.id);
                    if (selected.size > 0) {
                      state.createCustomFieldDrafts.set(def.id, Array.from(selected));
                    } else {
                      state.createCustomFieldDrafts.delete(def.id);
                    }
                  },
                },
              });
              return el(
                "label",
                { cls: "prood-checkbox-row" },
                cb,
                el("span", { text: opt.label }),
              );
            }),
          );
          getValue = () =>
            selected.size > 0 ? Array.from(selected) : null;
          control = row;
          break;
        }
        case "user": {
          const members = peekProjectMembersCached(project.id)?.members ?? [];
          if (members.length === 0) {
            void loadProjectMembersCached(project.id);
          }
          const initUser = typeof existingDraft === "string" ? existingDraft : "";
          const sel = el(
            "select",
            {
              id: controlId,
              cls: "prood-select",
              required: true,
              attrs: { "data-create-cf-input": def.id },
              on: {
                change: () => {
                  if (sel.value === "") state.createCustomFieldDrafts.delete(def.id);
                  else state.createCustomFieldDrafts.set(def.id, sel.value);
                },
              },
            },
            el("option", { val: "", text: t("taskPane.customFields.unset"), selected: initUser === "" }),
            ...members.map((m) =>
              el("option", { val: m.userId, text: m.displayName, selected: initUser === m.userId }),
            ),
          );
          if (members.some((m) => m.userId === initUser)) {
            sel.value = initUser;
          }
          if (members.length === 0) {
            void loadProjectMembersCached(project.id).then((loaded) => {
              if (!sel.isConnected) return;
              for (const m of loaded) {
                if (!Array.from(sel.options).some((o) => o.value === m.userId)) {
                  sel.appendChild(
                    el("option", {
                      val: m.userId,
                      text: m.displayName,
                      selected: m.userId === state.createCustomFieldDrafts.get(def.id),
                    }),
                  );
                }
              }
              const restored = state.createCustomFieldDrafts.get(def.id);
              if (typeof restored === "string" && loaded.some((m) => m.userId === restored)) {
                sel.value = restored;
              }
            });
          }
          getValue = () => (sel.value === "" ? null : sel.value);
          control = sel;
          break;
        }
      }
      requiredFieldGetters.push(() => [def.id, getValue()]);
      requiredFieldNodes.push(
        fieldGroup(
          controlId,
          `${def.name} *`,
          control,
          "prood-field",
        ),
      );
    }

    container.appendChild(
      el(
        "form",
        {
          cls: "prood-inline-form",
          attrs: { "data-create-task-form": true },
          on: {
            submit: (e) => {
              e.preventDefault();
              state.pendingCreateSubmit = true;
              if (requiredFieldGetters.length > 0) {
                const cfValues: Record<string, CustomFieldValue> = {};
                for (const getter of requiredFieldGetters) {
                  const [fid, val] = getter();
                  if (val !== null) cfValues[fid] = val;
                }
                opts.onSubmitCreate(
                  titleInput.value,
                  (statusSelect.value || null) as StatusId | null,
                  kindSelect.value === "milestone" ? "milestone" : "task",
                  cfValues,
                );
                return;
              }
              opts.onSubmitCreate(
                titleInput.value,
                (statusSelect.value || null) as StatusId | null,
                ...(kindSelect.value === "milestone"
                  ? ["milestone" as const]
                  : []),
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
        fieldGroup(
          "prood-new-task-kind",
          t("task.kindLabel"),
          kindSelect,
          "prood-field prood-kind-col",
        ),
        ...requiredFieldNodes,
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: opts.creating,
          attrs: { "data-create-task-submit": true },
          text: opts.creating ? t("task.creating") : t("action.createTask"),
        }),
      ),
    );

    const taskTemplates = opts.taskTemplates ?? [];
    if (taskTemplates.length > 0 && opts.onApplyTaskTemplate) {
      const selectedTplId =
        opts.selectedTaskTemplateId &&
        taskTemplates.some((tpl) => tpl.id === opts.selectedTaskTemplateId)
          ? opts.selectedTaskTemplateId
          : taskTemplates[0]!.id;
      const tplSelect = el(
        "select",
        {
          cls: "prood-select",
          disabled: Boolean(opts.applyingTaskTemplate),
          attrs: {
            "aria-label": t("tasks.templateSelect"),
            "data-list-task-template-select": true,
          },
        },
        ...taskTemplates.map((tpl) =>
          el("option", {
            val: tpl.id,
            text: tpl.name,
            selected: tpl.id === selectedTplId,
          }),
        ),
      );
      tplSelect.addEventListener("change", () => {
        opts.onTaskTemplateChange?.(
          (tplSelect.value as TaskTemplateId | "") || "",
        );
      });
      container.appendChild(
        el(
          "div",
          {
            cls: "prood-template-apply-row",
            attrs: { "data-list-task-template-bar": true },
          },
          tplSelect,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary",
            disabled: Boolean(opts.applyingTaskTemplate),
            attrs: { "data-apply-task-template-btn": true },
            text: t("tasks.applyTemplate"),
            on: {
              click: () => {
                const targetId = (tplSelect.value ||
                  selectedTplId) as TaskTemplateId;
                if (targetId) opts.onApplyTaskTemplate?.(targetId);
              },
            },
          }),
        ),
      );
    }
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
    (tasks.some((item) => item.startOn !== null) || opts.layout !== undefined);
  const showDueColumn =
    !hiddenColumns.has("dueOn") &&
    (tasks.some((item) => item.dueOn !== null) || opts.layout !== undefined);
  const showProgressColumn = !hiddenColumns.has("progress");
  const orderedDataColumns = resolveOrderedListColumns(layout.columnOrder, {
    section: showSectionColumn,
    status: showStatusColumn,
    assignee: showAssigneeColumn,
    startOn: showStartColumn,
    dueOn: showDueColumn,
    progress: showProgressColumn,
  });

  const statusById = new Map(project.statuses.map((st) => [st.id, st.name]));
  const statusCategoryById = new Map(
    project.statuses.map((st) => [st.id, st.category]),
  );
  const sectionById = new Map(sections.map((s) => [s.id, s]));
  const sectionsBlocked = Boolean(opts.sectionsLoadError);

  if (canWrite && state.selectedTaskIds.size > 0) {
    container.appendChild(
      buildBulkActionBar({
        project,
        tasks,
        sections,
        sectionsBlocked,
        state,
        t,
        opts,
        runMutation,
        rerenderContainer,
      }),
    );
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

  const headCells: HTMLElement[] = [
    el(
      "th",
      {
        cls: "prood-col-select",
        attrs: { scope: "col", "aria-label": t("bulk.selectAll") },
      },
      canWrite && tasks.length > 0
        ? el("input", {
            type: "checkbox",
            checked: tasks.length > 0 && state.selectedTaskIds.size === tasks.length,
            attrs: {
              "data-task-select-all": true,
              "aria-label": t("bulk.selectAll"),
            },
            on: {
              change: (event) => {
                const checked = (event.target as HTMLInputElement).checked;
                state.selectedTaskIds.clear();
                state.bulkConfirmDelete = false;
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
  const columnHeaderLabelKey: Record<ListDataColumnId, MessageKey> = {
    section: "list.col.section",
    status: "task.col.status",
    assignee: "task.col.assignee",
    startOn: "list.col.startOn",
    dueOn: "list.col.dueOn",
    progress: "list.col.progress",
  };
  for (const colId of orderedDataColumns) {
    headCells.push(
      el("th", {
        attrs: { scope: "col", "data-list-col-header": colId },
        text: t(columnHeaderLabelKey[colId]),
      }),
    );
  }
  headCells.push(el("th", { attrs: { scope: "col" }, text: t("task.col.publicId") }));

  const colSpan = headCells.length;
  let dragTaskId: TaskPublicId | null = null;
  const allowManualDnd = canWrite && layout.sortBy === "manual" && !sectionsBlocked;
  const showSectionChrome = sections.length > 0 || layout.groupBy !== "section";

  const isParentExpanded = (taskId: TaskPublicId): boolean =>
    layout.subtasksExpanded
      ? !state.collapsedParents.has(taskId)
      : state.expandedParents.has(taskId);

  function buildTaskRow(
    task: TaskDto,
    group: TaskViewGroup,
    allowedTaskIds: ReadonlySet<TaskPublicId>,
    scopeTasks: readonly TaskDto[],
    isChild = false,
  ): HTMLElement {
    const subTasks = (childrenByParent.get(task.id) ?? []).filter((sub) =>
      allowedTaskIds.has(sub.id),
    );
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
              state.bulkConfirmDelete = false;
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
      { cls: "prood-list-leading-cell prood-leading-controls" },
      selectCheckbox,
      completeBtn,
      editTitleBtn,
      subToggleBtn,
    );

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
      scheduleFocus(titleInput);
      titleCellContent = titleInput;
    } else {
      const cfBadges: HTMLElement[] = [];
      if (task.customFields && opts.customFields) {
        const cfMembers = peekProjectMembersCached(project.id)?.members;
        for (const def of opts.customFields) {
          if (def.deletedAt !== null) continue;
          const cfVal = task.customFields[def.id];
          if (cfVal === undefined) continue;
          cfBadges.push(
            el("span", {
              cls: "prood-badge prood-badge-muted prood-ml-xs",
              attrs: { "data-task-cf-badge": def.id },
              text: `${def.name}: ${formatTaskCustomFieldBadgeValue(def, cfVal, t, cfMembers)}`,
            }),
          );
        }
      }
      titleCellContent = [
        milestoneBadge(task, t),
        el("span", {
          cls: effectivelyCompleted
            ? "prood-task-title is-completed prood-row-title-completed"
            : "prood-task-title",
          text: task.title,
        }),
        approvalBadge(task, t),
        ...cfBadges,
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
              rerenderContainer();
              void runMutation(() =>
                updateTask(task.id, {
                  statusId: val,
                  expectedVersion: resolveTaskVersion(task),
                }),
              );
            },
            keydown: (raw) => {
              const kb = raw as KeyboardEvent;
              if (kb.key === "Escape" && !isImeComposing(kb)) {
                kb.preventDefault();
                clearEditModes(state);
                rerenderContainer();
              }
            },
            blur: () => {
              if (!sel.isConnected || state.editingStatusTaskId !== task.id) {
                return;
              }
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
      scheduleFocus(sel);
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

    let assigneeCellContent: string | HTMLElement =
      task.assigneeDisplayName ?? task.assigneeId ?? "—";
    if (canWrite && state.editingAssigneeTaskId === task.id) {
      const cached = peekProjectMembersCached(project.id);
      const cachedMembers = cached?.members ?? [];
      const sel = el("select", {
        cls: "prood-select prood-select-compact",
        attrs: { "data-inline-assignee-select": task.id },
        on: {
          change: () => {
            const val = sel.value === "" ? null : sel.value;
            clearEditModes(state);
            rerenderContainer();
            void runMutation(() =>
              updateTask(task.id, {
                assigneeId: val as TaskDto["assigneeId"],
                expectedVersion: resolveTaskVersion(task),
              }),
            );
          },
          keydown: (raw) => {
            const kb = raw as KeyboardEvent;
            if (kb.key === "Escape" && !isImeComposing(kb)) {
              kb.preventDefault();
              clearEditModes(state);
              rerenderContainer();
            }
          },
          blur: () => {
            if (!sel.isConnected || state.editingAssigneeTaskId !== task.id) {
              return;
            }
            clearEditModes(state);
            rerenderContainer();
          },
        },
      });
      appendInlineAssigneeSelectOptions(
        sel,
        cachedMembers,
        task.assigneeId ?? "",
        t,
      );
      if (!cached?.fresh) {
        void loadProjectMembersCached(project.id).then((members) => {
          if (
            !isListStateCurrent(state) ||
            state.editingAssigneeTaskId !== task.id
          ) {
            return;
          }
          if (sel.isConnected) {
            appendInlineAssigneeSelectOptions(
              sel,
              members,
              sel.value || (task.assigneeId ?? ""),
              t,
            );
          } else if (
            members.length > 0 ||
            Boolean(peekProjectMembersCached(project.id)?.fresh)
          ) {
            state.rerenderLatest?.();
          }
        });
      }
      scheduleFocus(sel);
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

    let startCellContent: string | HTMLElement = task.startOn ?? "—";
    if (canWrite && state.editingStartTaskId === task.id) {
      let startActionActive = false;
      const commitStartDate = (nextVal: string | null) => {
        if (nextVal === task.startOn) {
          clearEditModes(state);
          rerenderContainer();
          return;
        }
        if (nextVal !== null && task.dueOn !== null && nextVal > task.dueOn) {
          state.errorText = t("error.invalidDateRange");
          clearEditModes(state);
          rerenderContainer();
          return;
        }
        clearEditModes(state);
        rerenderContainer();
        void runMutation(() =>
          updateTask(task.id, {
            startOn: nextVal,
            expectedVersion: resolveTaskVersion(task),
          }),
        );
      };
      const startInput = el("input", {
        type: "date",
        cls: "prood-input prood-input-compact",
        val: task.startOn ?? "",
        attrs: {
          "data-inline-start-input": task.id,
          "aria-label": t("list.editStart"),
        },
        on: {
          change: () => commitStartDate(startInput.value === "" ? null : startInput.value),
          keydown: (raw) => {
            const kb = raw as KeyboardEvent;
            if (kb.key === "Escape" && !isImeComposing(kb)) {
              kb.preventDefault();
              clearEditModes(state);
              rerenderContainer();
            }
          },
          blur: (raw) => {
            const focusEvent = raw as FocusEvent;
            if (
              startActionActive ||
              focusEvent.relatedTarget === clearStartBtn ||
              !startInput.isConnected ||
              state.editingStartTaskId !== task.id
            ) {
              return;
            }
            clearEditModes(state);
            rerenderContainer();
          },
        },
      });
      const clearStartBtn = el("button", {
        type: "button",
        cls: "prood-icon-btn",
        attrs: {
          "data-inline-clear-start": task.id,
          "aria-label": t("list.clearStart"),
          title: t("list.clearStart"),
        },
        text: "×",
        on: {
          mousedown: (event) => {
            event.preventDefault();
            startActionActive = true;
          },
          mouseleave: () => {
            startActionActive = false;
          },
          blur: (raw) => {
            startActionActive = false;
            const focusEvent = raw as FocusEvent;
            if (
              focusEvent.relatedTarget === startInput ||
              !clearStartBtn.isConnected ||
              state.editingStartTaskId !== task.id
            ) {
              return;
            }
            clearEditModes(state);
            rerenderContainer();
          },
          click: () => {
            startActionActive = false;
            commitStartDate(null);
          },
        },
      });
      scheduleFocus(startInput);
      startCellContent = el(
        "span",
        { cls: "prood-inline-date-wrap" },
        startInput,
        clearStartBtn,
      );
    } else if (canWrite) {
      startCellContent = el(
        "span",
        { cls: "prood-inline-cell-inner" },
        el("span", { text: startCellContent }),
        el(
          "button",
          {
            type: "button",
            cls: "prood-icon-btn prood-cell-edit-btn",
            attrs: {
              "data-inline-edit-start": task.id,
              "aria-label": t("list.editStart"),
              title: t("list.editStart"),
            },
            on: {
              click: () => {
                clearEditModes(state);
                state.editingStartTaskId = task.id;
                rerenderContainer();
              },
            },
          },
          makeSvgIcon("M11.5 2.5l2 2-7.5 7.5H4v-2l7.5-7.5z"),
        ),
      );
    }
    const startCell = showStartColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell" : undefined,
            attrs: {
              "data-label": t("list.col.startOn"),
              "data-task-start": task.startOn ?? "",
            },
          },
          startCellContent,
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
            rerenderContainer();
            void runMutation(() =>
              updateTask(task.id, {
                dueOn: val,
                expectedVersion: resolveTaskVersion(task),
              }),
            );
          },
          keydown: (raw) => {
            const kb = raw as KeyboardEvent;
            if (kb.key === "Escape" && !isImeComposing(kb)) {
              kb.preventDefault();
              clearEditModes(state);
              rerenderContainer();
            }
          },
          blur: () => {
            if (!dateInput.isConnected || state.editingDueTaskId !== task.id) {
              return;
            }
            clearEditModes(state);
            rerenderContainer();
          },
        },
      });
      scheduleFocus(dateInput);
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

    let progressCellContent: HTMLElement | null = null;
    if (showProgressColumn) {
      if (canWrite && state.editingProgressTaskId === task.id) {
        let committed = false;
        const commitProgress = () => {
          if (committed) return;
          committed = true;
          const raw = Number(progressInput.value);
          clearEditModes(state);
          rerenderContainer();
          if (
            !Number.isInteger(raw) ||
            raw < 0 ||
            raw > 100 ||
            raw === task.progress
          ) {
            return;
          }
          void runMutation(() =>
            updateTask(task.id, {
              progress: raw,
              expectedVersion: resolveTaskVersion(task),
            }),
          );
        };
        const progressInput = el("input", {
          type: "number",
          cls: "prood-input prood-input-compact prood-inline-progress-input",
          val: String(task.progress),
          attrs: {
            "data-inline-progress-input": task.id,
            min: "0",
            max: "100",
            step: "1",
          },
          on: {
            keydown: (raw) => {
              const kb = raw as KeyboardEvent;
              if (isImeComposing(kb)) return;
              if (kb.key === "Escape") {
                kb.preventDefault();
                committed = true;
                clearEditModes(state);
                rerenderContainer();
              } else if (kb.key === "Enter") {
                kb.preventDefault();
                commitProgress();
              }
            },
            blur: () => {
              if (!progressInput.isConnected || state.editingProgressTaskId !== task.id) {
                return;
              }
              commitProgress();
            },
          },
        });
        scheduleFocus(progressInput);
        progressCellContent = progressInput;
      } else {
        const barEl = renderTaskProgressBar(task.progress);
        progressCellContent = canWrite
          ? el(
              "span",
              { cls: "prood-inline-cell-inner" },
              barEl,
              el(
                "button",
                {
                  type: "button",
                  cls: "prood-icon-btn prood-cell-edit-btn",
                  attrs: {
                    "data-inline-edit-progress": task.id,
                    "aria-label": t("list.editProgress"),
                    title: t("list.editProgress"),
                  },
                  on: {
                    click: () => {
                      clearEditModes(state);
                      state.editingProgressTaskId = task.id;
                      rerenderContainer();
                    },
                  },
                },
                makeSvgIcon("M11.5 2.5l2 2-7.5 7.5H4v-2l7.5-7.5z"),
              ),
            )
          : barEl;
      }
    }
    const progressCell = showProgressColumn
      ? el(
          "td",
          {
            cls: canWrite ? "prood-inline-cell prood-progress-cell" : "prood-progress-cell",
            attrs: {
              "data-label": t("list.col.progress"),
              "data-task-progress-cell": String(task.progress),
            },
          },
          progressCellContent,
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

    const siblingScope = allowManualDnd
      ? scopeTasks.filter((item) => item.parentTaskId === task.parentTaskId)
      : [];
    const siblingIndex = allowManualDnd
      ? siblingScope.findIndex((item) => item.id === task.id)
      : -1;
    const moveSiblingTask = (direction: "up" | "down"): void => {
      if (!allowManualDnd || siblingIndex < 0) return;
      const swapIndex = direction === "up" ? siblingIndex - 1 : siblingIndex + 1;
      const targetSibling = siblingScope[swapIndex];
      if (!targetSibling) return;
      const neighbors = computeListDropNeighbors(
        siblingScope,
        task.id,
        targetSibling.id,
        direction === "up" ? "before" : "after",
      );
      if (!neighbors) return;
      void runMutation(() => reorderTask(task.id, neighbors));
    };
    const moveUpBtn = allowManualDnd
      ? el("button", {
          type: "button",
          cls: "prood-icon-btn",
          disabled: siblingIndex <= 0,
          attrs: {
            "data-list-move-up": task.id,
            "aria-label": t("board.card.moveUp"),
            title: t("board.card.moveUp"),
          },
          text: "↑",
          on: { click: () => moveSiblingTask("up") },
        })
      : null;
    const moveDownBtn = allowManualDnd
      ? el("button", {
          type: "button",
          cls: "prood-icon-btn",
          disabled: siblingIndex < 0 || siblingIndex >= siblingScope.length - 1,
          attrs: {
            "data-list-move-down": task.id,
            "aria-label": t("board.card.moveDown"),
            title: t("board.card.moveDown"),
          },
          text: "↓",
          on: { click: () => moveSiblingTask("down") },
        })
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

    const dataCellsByCol: Record<ListDataColumnId, HTMLElement | null> = {
      section: sectionCell,
      status: statusCell,
      assignee: assigneeCell,
      startOn: startCell,
      dueOn: dueCell,
      progress: progressCell,
    };
    const orderedRowCells = orderedDataColumns.map((colId) => dataCellsByCol[colId]);

    const row = el(
      "tr",
      {
        cls: rowClasses || undefined,
        attrs: {
          "data-task-row": task.id,
          "data-task-kind": task.taskKind,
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
      ...orderedRowCells,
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
          moveUpBtn,
          moveDownBtn,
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
          ((layout.groupBy !== "section" && layout.groupBy !== "none") ||
            (layout.subGroupBy !== undefined && layout.subGroupBy !== "none")) &&
          (!dragged || !scopeTasks.some((item) => item.id === dragged.id))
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
          ((layout.groupBy !== "section" && layout.groupBy !== "none") ||
            (layout.subGroupBy !== undefined && layout.subGroupBy !== "none")) &&
          !scopeTasks.some((item) => item.id === draggedTask.id)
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
          const byId = new Map(scopeTasks.map((item) => [item.id, item]));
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
        const dropScope = scopeTasks.filter(
          (item) => item.parentTaskId === draggedTask.parentTaskId,
        );
        const neighbors = computeListDropNeighbors(
          dropScope,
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
      const headerRow = buildSectionHeaderRow({
        project,
        group,
        sections,
        state,
        colSpan,
        collapseKey,
        isGroupCollapsed,
        canWrite,
        sectionsBlocked,
        resolveSectionVersion,
        t,
        formatTaskCount,
        runMutation,
        rerenderContainer,
      });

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
      const groupTaskIds = new Set(group.tasks.map((item) => item.id));
      const renderedIds = new Set<TaskPublicId>();
      const appendTaskSubtree = (
        task: TaskDto,
        isChild: boolean,
        allowedTaskIds: ReadonlySet<TaskPublicId>,
        scopeTasks: readonly TaskDto[],
      ): void => {
        if (renderedIds.has(task.id)) return;
        renderedIds.add(task.id);
        visibleTaskIds.push(task.id);
        tbody.appendChild(
          buildTaskRow(task, group, allowedTaskIds, scopeTasks, isChild),
        );
        const subChildren = scopeTasks.filter(
          (candidate) =>
            candidate.parentTaskId === task.id && allowedTaskIds.has(candidate.id),
        );
        const expanded = isParentExpanded(task.id);
        if (expanded) {
          for (const sub of subChildren) {
            appendTaskSubtree(sub, true, allowedTaskIds, scopeTasks);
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
              keydown: (raw) => {
                const kb = raw as KeyboardEvent;
                if (kb.key === "Escape" && !isImeComposing(kb)) {
                  kb.preventDefault();
                  state.addingSubtaskFor = null;
                  rerenderContainer();
                }
              },
            },
          });
          scheduleFocus(subInput);
          tbody.appendChild(
            el(
              "tr",
              { cls: "prood-subtask-quick-row prood-inline-quick-add-row" },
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
      const subGroups = subGroupTasksForView(
        group.tasks,
        project,
        layout,
        i18n,
        opts.asOfDate || opts.filters?.asOfDate,
        opts.workspaceTimezone,
      );
      if (subGroups) {
        for (const sub of subGroups) {
          tbody.appendChild(
            el(
              "tr",
              {
                cls: "prood-subgroup-row",
                attrs: { "data-list-subgroup": `${group.key}:${sub.key}` },
              },
              el("td", {
                attrs: { colspan: colSpan },
                text: `${sub.label} (${formatTaskCount(sub.tasks.length)})`,
              }),
            ),
          );
          const subTaskIds = new Set(sub.tasks.map((item) => item.id));
          for (const task of sub.tasks) {
            const hasVisibleParentInSub =
              task.parentTaskId !== null && subTaskIds.has(task.parentTaskId);
            if (hasVisibleParentInSub) continue;
            appendTaskSubtree(task, false, subTaskIds, sub.tasks);
          }
        }
      } else {
        for (const task of group.tasks) {
          const hasVisibleParent =
            task.parentTaskId !== null && groupTaskIds.has(task.parentTaskId);
          if (hasVisibleParent) continue;
          appendTaskSubtree(task, false, groupTaskIds, group.tasks);
        }
      }

      if (canWrite && !sectionsBlocked && showSectionChrome && layout.groupBy === "section") {
        const quickInput = el("input", {
          type: "text",
          cls: "prood-input prood-input-compact",
          val: state.sectionQuickDrafts.get(group.key) ?? "",
          placeholder: t("sections.quickAddPlaceholder"),
          attrs: { "data-section-quick-add": group.key },
          on: {
            input: () =>
              state.sectionQuickDrafts.set(group.key, quickInput.value),
            keydown: (raw) => {
              const kb = raw as KeyboardEvent;
              if (kb.key === "Escape" && !isImeComposing(kb)) {
                kb.preventDefault();
                state.sectionQuickDrafts.delete(group.key);
                quickInput.value = "";
              }
            },
          },
        });
        tbody.appendChild(
          el(
            "tr",
            { cls: "prood-section-quick-row prood-inline-quick-add-row" },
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
                            isListStateCurrent(state) &&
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
                            isListStateCurrent(state) &&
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
