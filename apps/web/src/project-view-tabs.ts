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
  isTaskDueFilter,
  PROJECT_VIEW_KINDS,
  type ProjectId,
  type ProjectViewKind,
  type ProjectViewTabId,
  type TaskKind,
} from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import type { TaskFilterState } from "./api.js";
import { apiRequest } from "./api.js";
import { createNavIcon, type NavIconName } from "./nav-icons.js";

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
  const dueBuckets = splitFilterTokens(filters.dueBucket).filter(isTaskDueFilter);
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

export const PROJECT_VIEW_TAB_ICONS = [
  "",
  "list",
  "board",
  "calendar",
  "timeline",
  "star",
  "flag",
  "bug",
  "rocket",
  "target",
  "folder",
  "filter",
  "clock",
] as const;

const VIEW_TAB_ICON_PATHS: Record<string, string> = {
  list: "M3 4h10M3 8h10M3 12h10",
  board: "M3 3h3v10H3zM7 3h3v7H7zM11 3h2v8h-2z",
  calendar: "M3 4h10v9H3zM5 2v2M11 2v2M3 7h10",
  timeline: "M2 5h6M6 8h7M4 11h6",
  star: "M8 2.2l1.8 3.6 4 .6-2.9 2.8.7 4-3.6-1.9-3.6 1.9.7-4L2.2 6.4l4-.6z",
  flag: "M4 2.5v11M4 3h7l-1.5 2.5L11 8H4",
  bug: "M5 6h6v5a3 3 0 0 1-6 0zM6.5 4h3M2.5 7h2.5M11 7h2.5M3 10.5h2M11 10.5h2",
  rocket: "M8 2.5c2.2 1.2 3.5 3.6 3.5 6.5l-3.5 2.5-3.5-2.5c0-2.9 1.3-5.3 3.5-6.5zM8 6.5v1",
  target: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5.8a2.2 2.2 0 1 0 0 4.4 2.2 2.2 0 0 0 0-4.4z",
  folder: "M2.5 4h4l1.2 1.5h5.8V12.5h-11z",
  filter: "M2.5 3.5h11l-4 4.8v4.2l-3-1.5V8.3z",
  clock: "M8 2.5a5.5 5.5 0 1 0 0 11 5.5 5.5 0 0 0 0-11zM8 5v3l2.2 1.4",
};

function renderTabIconBadge(iconId: string | null | undefined): HTMLElement | null {
  if (!iconId) return null;
  if (Object.hasOwn(VIEW_TAB_ICON_PATHS, iconId)) {
    const pathD = VIEW_TAB_ICON_PATHS[iconId]!;
    const badge = el("span", {
      cls: "prood-view-tab-icon",
      attrs: {
        "data-view-tab-icon": iconId,
        "aria-hidden": "true",
      },
    });
    if (typeof document !== "undefined") {
      const ns = "http://www.w3.org/2000/svg";
      const svg = document.createElementNS(ns, "svg");
      svg.setAttribute("viewBox", "0 0 16 16");
      svg.setAttribute("width", "14");
      svg.setAttribute("height", "14");
      svg.setAttribute("aria-hidden", "true");
      svg.setAttribute("fill", "none");
      svg.setAttribute("stroke", "currentColor");
      svg.setAttribute("stroke-width", "1.5");
      svg.setAttribute("stroke-linecap", "round");
      svg.setAttribute("stroke-linejoin", "round");
      const path = document.createElementNS(ns, "path");
      path.setAttribute("d", pathD);
      svg.appendChild(path);
      badge.appendChild(svg);
    }
    return badge;
  }
  const svg = createNavIcon(iconId as NavIconName, 14);
  if (!svg) return null;
  const badge = el("span", {
    cls: "prood-view-tab-icon",
    attrs: {
      "data-view-tab-icon": iconId,
      "aria-hidden": "true",
    },
  });
  badge.appendChild(svg);
  return badge;
}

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
  iconDraft?: string;
  saveFilters: boolean;
  makeDefault: boolean;
  renamingTabId: ProjectViewTabId | null;
  renameDraft: string;
  renameIconDraft?: string;
  submitting: boolean;
  onSelectBuiltin: (kind: BuiltinProjectTabView) => void;
  onSelectTab: (tab: ProjectViewTabDto) => void;
  onToggleForm: () => void;
  onNameChange: (name: string) => void;
  onKindChange: (kind: ProjectViewKind) => void;
  onIconChange?: (icon: string) => void;
  onSaveFiltersChange: (checked: boolean) => void;
  onMakeDefaultChange: (checked: boolean) => void;
  onSubmit: () => void;
  onCancelForm: () => void;
  onStartRename: (tab: ProjectViewTabDto) => void;
  onRenameDraftChange: (name: string) => void;
  onRenameIconChange?: (icon: string) => void;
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
  iconId?: string | null,
): HTMLButtonElement {
  return el(
    "button",
    {
      type: "button",
      cls: active ? "prood-view-tab is-active" : "prood-view-tab",
      attrs: {
        role: "tab",
        "aria-selected": String(active),
        ...attrs,
      },
      on: { click: onClick },
    },
    renderTabIconBadge(iconId),
    label,
  );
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
    const isCurrentView = opts.activeView === kind;
    const isActive = isCurrentView && opts.activeCustomTabId === null;
    list.appendChild(
      tabButton(
        t(`nav.${kind}`),
        isActive,
        {
          "data-builtin-view-tab": kind,
          "data-nav-view": kind,
          ...(isCurrentView ? { "aria-current": "page" } : {}),
        },
        () => opts.onSelectBuiltin(kind),
        kind,
      ),
    );
  }

  list.appendChild(
    tabButton(
      t("nav.automation"),
      opts.activeView === "automation" && opts.activeCustomTabId === null,
      {
        "data-builtin-view-tab": "automation",
        "data-nav-view": "automation",
        ...(opts.activeView === "automation" ? { "aria-current": "page" } : {}),
      },
      () => opts.onSelectBuiltin("automation"),
      "automation",
    ),
  );

  list.appendChild(
    tabButton(
      t("nav.dev-flow"),
      opts.activeView === "dev-flow" && opts.activeCustomTabId === null,
      {
        "data-builtin-view-tab": "dev-flow",
        "data-nav-view": "dev-flow",
        ...(opts.activeView === "dev-flow" ? { "aria-current": "page" } : {}),
      },
      () => opts.onSelectBuiltin("dev-flow"),
      "dev-flow",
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
        tab.icon,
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
      const currentRenameIcon = opts.renameIconDraft ?? tab.icon ?? "";
      const renameIconSelect = opts.onRenameIconChange
        ? el(
            "select",
            {
              cls: "prood-select prood-select-compact",
              attrs: {
                "data-rename-view-tab-icon": tab.id,
                "aria-label": t("viewTabs.iconLabel"),
              },
              on: {
                change: (event) =>
                  opts.onRenameIconChange?.(
                    (event.currentTarget as HTMLSelectElement).value,
                  ),
              },
            },
            ...PROJECT_VIEW_TAB_ICONS.map((iconId) =>
              el("option", {
                val: iconId,
                selected: currentRenameIcon === iconId,
                text: t(
                  iconId === ""
                    ? "viewTabs.icon.none"
                    : (`viewTabs.icon.${iconId}` as const),
                ),
              }),
            ),
            currentRenameIcon !== "" &&
              !PROJECT_VIEW_TAB_ICONS.includes(
                currentRenameIcon as (typeof PROJECT_VIEW_TAB_ICONS)[number],
              )
              ? el("option", {
                  val: currentRenameIcon,
                  selected: true,
                  text: currentRenameIcon,
                })
              : null,
          )
        : null;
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
          renameIconSelect,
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
  const more = el("button", {
    cls: "prood-view-more", text: t("complete.more"),
    attrs: { "aria-expanded": "false", "data-views-more": true },
  });
  const expand = (open: boolean) => {
    bar.classList.toggle("is-expanded", open);
    more.setAttribute("aria-expanded", String(open));
    more.textContent = t(open ? "complete.less" : "complete.more");
  };
  more.onclick = () => expand(!bar.classList.contains("is-expanded"));
  bar.addEventListener("keydown", e => {
    if (e.key === "Escape" && bar.classList.contains("is-expanded") && !e.defaultPrevented && !e.isComposing) {
      expand(false);
      more.focus();
    }
  });
  bar.append(more);
  if (opts.formOpen) expand(true);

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
      const currentIconDraft = opts.iconDraft ?? "";
      const iconSelect = opts.onIconChange
        ? el(
            "select",
            {
              id: "prood-view-tab-icon",
              cls: "prood-select",
              attrs: { "data-view-tab-icon-select": true },
              on: {
                change: (event) =>
                  opts.onIconChange?.(
                    (event.currentTarget as HTMLSelectElement).value,
                  ),
              },
            },
            ...PROJECT_VIEW_TAB_ICONS.map((iconId) =>
              el("option", {
                val: iconId,
                selected: currentIconDraft === iconId,
                text: t(
                  iconId === ""
                    ? "viewTabs.icon.none"
                    : (`viewTabs.icon.${iconId}` as const),
                ),
              }),
            ),
          )
        : null;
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
          iconSelect
            ? el(
                "label",
                { cls: "prood-field" },
                el("span", { cls: "prood-label", text: t("viewTabs.iconLabel") }),
                iconSelect,
              )
            : null,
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
