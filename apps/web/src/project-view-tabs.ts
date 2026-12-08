import type {
  CreateProjectViewTabRequest,
  ProjectViewTabDto,
  ProjectViewTabFilterDto,
  ProjectViewTabListResponse,
  ProjectViewTabResponse,
  ReorderProjectViewTabsRequest,
  DeleteProjectViewTabResponse,
  UpdateProjectViewTabRequest,
} from "@prood/contracts";
import {
  PROJECT_VIEW_KINDS,
  type ProjectId,
  type ProjectViewKind,
  type ProjectViewTabId,
  type TaskDueBucket,
  type TaskKind,
} from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import type { TaskFilterState } from "./api.js";
import { apiRequest } from "./api.js";

export const listProjectViewTabs = (projectId: ProjectId) =>
  apiRequest<ProjectViewTabListResponse>(
    `/api/v1/projects/${projectId}/views`,
  );

export const createProjectViewTab = (
  projectId: ProjectId,
  body: CreateProjectViewTabRequest,
) =>
  apiRequest<ProjectViewTabResponse>(
    `/api/v1/projects/${projectId}/views`,
    "POST",
    body,
  );

export const updateProjectViewTab = (
  projectId: ProjectId,
  tabId: ProjectViewTabId,
  body: UpdateProjectViewTabRequest,
) =>
  apiRequest<ProjectViewTabResponse>(
    `/api/v1/projects/${projectId}/views/${tabId}`,
    "PATCH",
    body,
  );

export const deleteProjectViewTab = (
  projectId: ProjectId,
  tabId: ProjectViewTabId,
  expectedVersion: number,
) =>
  apiRequest<DeleteProjectViewTabResponse>(
    `/api/v1/projects/${projectId}/views/${tabId}?expectedVersion=${expectedVersion}`,
    "DELETE",
  );

export const reorderProjectViewTabs = (
  projectId: ProjectId,
  body: ReorderProjectViewTabsRequest,
) =>
  apiRequest<ProjectViewTabListResponse>(
    `/api/v1/projects/${projectId}/views/reorder`,
    "POST",
    body,
  );

function joinFilterTokens(values: readonly string[] | undefined): string {
  if (!values || values.length === 0) return "";
  const unique: string[] = [];
  for (const value of values) {
    const trimmed = value.trim();
    if (trimmed !== "" && !unique.includes(trimmed)) {
      unique.push(trimmed);
    }
  }
  return unique.join(",");
}

function splitFilterTokens(value: string): string[] {
  if (value === "") return [];
  const unique: string[] = [];
  for (const piece of value.split(",")) {
    const trimmed = piece.trim();
    if (trimmed !== "" && !unique.includes(trimmed)) {
      unique.push(trimmed);
    }
  }
  return unique;
}

/** Returns true when a project view kind honors saved task filters. */
export function viewKindSupportsFilters(kind: ProjectViewKind): boolean {
  return (
    kind === "list" ||
    kind === "board" ||
    kind === "timeline" ||
    kind === "calendar"
  );
}

/** Converts a persisted tab filter into the list/board/timeline `TaskFilterState`. */
export function viewTabFiltersToTaskFilters(
  filters: ProjectViewTabFilterDto | undefined,
): TaskFilterState {
  const completion = filters?.completion;
  const section = joinFilterTokens(filters?.section);
  const createdBy = joinFilterTokens(filters?.createdBy);
  const taskKind = joinFilterTokens(filters?.taskKind);
  const cf = filters?.cf?.filter((entry) => entry.trim() !== "");
  return {
    status: joinFilterTokens(filters?.status),
    ...(section ? { section } : {}),
    assignee: joinFilterTokens(filters?.assignee),
    ...(createdBy ? { createdBy } : {}),
    dueBucket: joinFilterTokens(filters?.dueBucket),
    ...(taskKind ? { taskKind } : {}),
    completion:
      completion === "incomplete" || completion === "completed"
        ? completion
        : "all",
    includeSubtasks: filters?.includeSubtasks !== false,
    asOfDate: "",
    ...(cf && cf.length > 0 ? { cf } : {}),
  };
}

/** Converts the active list filters into a persisted tab filter payload. */
export function taskFiltersToViewTabFilters(
  filters: TaskFilterState,
): ProjectViewTabFilterDto {
  const statuses = splitFilterTokens(filters.status);
  const sections = splitFilterTokens(filters.section ?? "");
  const assignees = splitFilterTokens(filters.assignee);
  const createdBy = splitFilterTokens(filters.createdBy ?? "");
  const dueBuckets = splitFilterTokens(filters.dueBucket) as TaskDueBucket[];
  const taskKinds = splitFilterTokens(filters.taskKind ?? "") as TaskKind[];
  const cf = filters.cf?.filter((entry) => entry.trim() !== "");
  return {
    ...(statuses.length > 0 ? { status: statuses } : {}),
    ...(sections.length > 0 ? { section: sections } : {}),
    ...(assignees.length > 0 ? { assignee: assignees } : {}),
    ...(createdBy.length > 0 ? { createdBy } : {}),
    ...(dueBuckets.length > 0 ? { dueBucket: dueBuckets } : {}),
    ...(taskKinds.length > 0 ? { taskKind: taskKinds } : {}),
    ...(cf && cf.length > 0 ? { cf } : {}),
    completion: filters.completion,
    includeSubtasks: filters.includeSubtasks,
  };
}

export type BuiltinProjectTabView = ProjectViewKind | "automation" | "dev-flow";

export interface ProjectViewTabsOptions {
  i18n: I18nInstance;
  tabs: ProjectViewTabDto[];
  activeView: BuiltinProjectTabView;
  activeCustomTabId: ProjectViewTabId | null;
  canManage: boolean;
  loading: boolean;
  error: string;
  formOpen: boolean;
  nameDraft: string;
  kindDraft: ProjectViewKind;
  saveFilters: boolean;
  makeDefault: boolean;
  renamingTabId: ProjectViewTabId | null;
  renameDraft: string;
  submitting: boolean;
  onSelectBuiltin: (kind: BuiltinProjectTabView) => void;
  onSelectTab: (tab: ProjectViewTabDto) => void;
  onToggleForm: () => void;
  onNameChange: (name: string) => void;
  onKindChange: (kind: ProjectViewKind) => void;
  onSaveFiltersChange: (checked: boolean) => void;
  onMakeDefaultChange: (checked: boolean) => void;
  onSubmit: () => void;
  onCancelForm: () => void;
  onStartRename: (tab: ProjectViewTabDto) => void;
  onRenameDraftChange: (name: string) => void;
  onRenameSubmit: (tab: ProjectViewTabDto) => void;
  onCancelRename: () => void;
  onMove: (tab: ProjectViewTabDto, direction: -1 | 1) => void;
  onMakeDefault: (tab: ProjectViewTabDto) => void;
  onDelete: (tab: ProjectViewTabDto) => void;
}

function tabButton(
  label: string,
  active: boolean,
  attrs: Record<string, string | boolean>,
  onClick: () => void,
): HTMLButtonElement {
  return el("button", {
    type: "button",
    cls: active ? "prood-view-tab is-active" : "prood-view-tab",
    attrs: {
      role: "tab",
      "aria-selected": String(active),
      ...attrs,
    },
    text: label,
    on: { click: onClick },
  });
}

/**
 * Renders the project view tab bar. Loaded only after authentication so none
 * of this markup or copy enters the eager shell critical path.
 */
export function renderProjectViewTabs(
  opts: ProjectViewTabsOptions,
): HTMLElement {
  const { t } = opts.i18n;
  const bar = el("nav", {
    cls: "prood-view-tabs",
    attrs: {
      "data-project-view-tabs": true,
      ...(opts.activeCustomTabId
        ? { "data-active-custom-tab": opts.activeCustomTabId }
        : {}),
      "aria-label": t("viewTabs.label"),
    },
  });
  const list = el("div", {
    cls: "prood-view-tab-list",
    attrs: { role: "tablist" },
  });

  for (const kind of PROJECT_VIEW_KINDS) {
    const isActive = opts.activeView === kind && opts.activeCustomTabId === null;
    list.appendChild(
      tabButton(
        t(`nav.${kind}`),
        isActive,
        { "data-builtin-view-tab": kind },
        () => opts.onSelectBuiltin(kind),
      ),
    );
  }

  list.appendChild(
    tabButton(
      t("nav.automation"),
      opts.activeView === "automation" && opts.activeCustomTabId === null,
      { "data-builtin-view-tab": "automation" },
      () => opts.onSelectBuiltin("automation"),
    ),
  );

  list.appendChild(
    tabButton(
      t("nav.dev-flow"),
      opts.activeView === "dev-flow" && opts.activeCustomTabId === null,
      { "data-builtin-view-tab": "dev-flow" },
      () => opts.onSelectBuiltin("dev-flow"),
    ),
  );

  for (const tab of opts.tabs) {
    const isActive = opts.activeCustomTabId === tab.id;
    const wrapper = el("div", { cls: "prood-view-tab-item" });
    wrapper.appendChild(
      tabButton(
        tab.name,
        isActive,
        {
          "data-custom-view-tab": tab.id,
          ...(isActive ? { "data-active-custom-tab": tab.id } : {}),
        },
        () => opts.onSelectTab(tab),
      ),
    );
    if (tab.isDefault) {
      wrapper.appendChild(
        el("span", {
          cls: "prood-view-tab-default",
          attrs: {
            "data-view-tab-default-badge": true,
            "aria-label": t("viewTabs.defaultBadge"),
          },
          text: t("viewTabs.defaultBadge"),
        }),
      );
    }

    if (opts.canManage) {
      const actions = el("div", {
        cls: "prood-view-tab-actions",
        attrs: { "data-view-tab-actions": tab.id },
      });
      actions.append(
        el("button", {
          type: "button",
          cls: "prood-icon-btn",
          attrs: {
            "data-move-view-tab-left": tab.id,
            "aria-label": `${t("viewTabs.moveLeft")}: ${tab.name}`,
            title: t("viewTabs.moveLeft"),
          },
          text: "←",
          on: { click: () => opts.onMove(tab, -1) },
        }),
        el("button", {
          type: "button",
          cls: "prood-icon-btn",
          attrs: {
            "data-move-view-tab-right": tab.id,
            "aria-label": `${t("viewTabs.moveRight")}: ${tab.name}`,
            title: t("viewTabs.moveRight"),
          },
          text: "→",
          on: { click: () => opts.onMove(tab, 1) },
        }),
        el("button", {
          type: "button",
          cls: "prood-icon-btn",
          attrs: {
            "data-rename-view-tab": tab.id,
            "aria-label": `${t("viewTabs.rename")}: ${tab.name}`,
            title: t("viewTabs.rename"),
          },
          text: "✎",
          on: { click: () => opts.onStartRename(tab) },
        }),
        el("button", {
          type: "button",
          cls: "prood-icon-btn",
          disabled: tab.isDefault || opts.submitting,
          attrs: {
            "data-default-view-tab": tab.id,
            "aria-label": `${t("viewTabs.makeDefault")}: ${tab.name}`,
            title: t("viewTabs.makeDefault"),
          },
          text: "★",
          on: { click: () => opts.onMakeDefault(tab) },
        }),
        el("button", {
          type: "button",
          cls: "prood-icon-btn prood-icon-btn-danger",
          disabled: opts.submitting,
          attrs: {
            "data-delete-view-tab": tab.id,
            "aria-label": `${t("viewTabs.delete")}: ${tab.name}`,
            title: t("viewTabs.delete"),
          },
          text: "×",
          on: { click: () => opts.onDelete(tab) },
        }),
      );
      wrapper.appendChild(actions);
    }

    if (opts.renamingTabId === tab.id) {
      const renameSaveButton = el("button", {
        type: "submit",
        cls: "prood-btn-primary prood-btn-compact",
        disabled: opts.submitting || opts.renameDraft.trim() === "",
        text: t("viewTabs.renameSave"),
      });
      const renameInput = el("input", {
        type: "text",
        cls: "prood-input prood-view-tab-input",
        val: opts.renameDraft,
        placeholder: t("viewTabs.namePlaceholder"),
        attrs: {
          "data-rename-view-tab-input": tab.id,
          "aria-label": t("viewTabs.renameLabel"),
          maxlength: 80,
        },
        on: {
          input: () => {
            opts.onRenameDraftChange(renameInput.value);
            renameSaveButton.disabled =
              opts.submitting || renameInput.value.trim() === "";
          },
        },
      });
      wrapper.appendChild(
        el(
          "form",
          {
            cls: "prood-view-tab-inline-form",
            attrs: { "data-rename-view-tab-form": tab.id },
            on: {
              submit: (event) => {
                event.preventDefault();
                opts.onRenameSubmit(tab);
              },
            },
          },
          renameInput,
          renameSaveButton,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("action.cancel"),
            on: { click: opts.onCancelRename },
          }),
        ),
      );
    }

    list.appendChild(wrapper);
  }

  bar.appendChild(list);

  if (opts.canManage) {
    const addButton = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: {
        "data-add-view-tab": true,
        "aria-expanded": String(opts.formOpen),
        "aria-controls": "prood-view-tab-form",
      },
      text: opts.formOpen ? t("action.cancel") : t("viewTabs.add"),
      on: { click: opts.onToggleForm },
    });
    bar.appendChild(addButton);

    if (opts.formOpen) {
      const submitButton = el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: opts.submitting || opts.nameDraft.trim() === "",
        attrs: { "data-view-tab-submit": true },
        text: t("viewTabs.create"),
      });
      const nameInput = el("input", {
        id: "prood-view-tab-name",
        type: "text",
        cls: "prood-input",
        val: opts.nameDraft,
        placeholder: t("viewTabs.namePlaceholder"),
        attrs: { "data-view-tab-name-input": true, maxlength: 80 },
        on: {
          input: () => {
            opts.onNameChange(nameInput.value);
            submitButton.disabled =
              opts.submitting || nameInput.value.trim() === "";
          },
        },
      });
      const initialSupportsFilters = viewKindSupportsFilters(opts.kindDraft);
      const saveFiltersCheck = el("input", {
        type: "checkbox",
        checked: initialSupportsFilters && opts.saveFilters,
        disabled: !initialSupportsFilters,
        attrs: { "data-view-tab-save-filters": true },
        on: {
          change: () => opts.onSaveFiltersChange(saveFiltersCheck.checked),
        },
      });
      const kindSelect = el("select", {
        id: "prood-view-tab-kind",
        cls: "prood-select",
        attrs: { "data-view-tab-kind-select": true },
        on: {
          change: () => {
            const nextKind = kindSelect.value as ProjectViewKind;
            opts.onKindChange(nextKind);
            const supports = viewKindSupportsFilters(nextKind);
            saveFiltersCheck.disabled = !supports;
            if (!supports && saveFiltersCheck.checked) {
              saveFiltersCheck.checked = false;
              opts.onSaveFiltersChange(false);
            }
          },
        },
      });
      for (const kind of PROJECT_VIEW_KINDS) {
        kindSelect.appendChild(
          el("option", {
            val: kind,
            selected: opts.kindDraft === kind,
            text: t(`nav.${kind}`),
          }),
        );
      }
      const defaultCheck = el("input", {
        type: "checkbox",
        checked: opts.makeDefault,
        attrs: { "data-view-tab-default": true },
        on: {
          change: () => opts.onMakeDefaultChange(defaultCheck.checked),
        },
      });
      bar.appendChild(
        el(
          "form",
          {
            id: "prood-view-tab-form",
            cls: "prood-view-tab-form prood-view-tab-popover",
            attrs: { "data-view-tab-form": true },
            on: {
              submit: (event) => {
                event.preventDefault();
                opts.onSubmit();
              },
            },
          },
          el(
            "label",
            { cls: "prood-field" },
            el("span", { cls: "prood-label", text: t("viewTabs.nameLabel") }),
            nameInput,
          ),
          el(
            "label",
            { cls: "prood-field" },
            el("span", { cls: "prood-label", text: t("viewTabs.kindLabel") }),
            kindSelect,
          ),
          el(
            "label",
            { cls: "prood-checkbox-row" },
            saveFiltersCheck,
            el("span", { text: t("viewTabs.saveFilters") }),
          ),
          el(
            "label",
            { cls: "prood-checkbox-row" },
            defaultCheck,
            el("span", { text: t("viewTabs.setDefault") }),
          ),
          el(
            "div",
            { cls: "prood-actions" },
            submitButton,
            el("button", {
              type: "button",
              cls: "prood-btn-secondary",
              text: t("action.cancel"),
              on: { click: opts.onCancelForm },
            }),
          ),
        ),
      );
    }
  }

  if (opts.error) {
    bar.appendChild(
      el("p", {
        cls: "prood-view-tabs-error",
        attrs: { role: "alert", "data-view-tabs-error": true },
        text: opts.error,
      }),
    );
  } else if (opts.loading) {
    bar.appendChild(
      el("p", {
        cls: "prood-count",
        attrs: { role: "status", "data-view-tabs-loading": true },
        text: t("viewTabs.loading"),
      }),
    );
  }

  return bar;
}
