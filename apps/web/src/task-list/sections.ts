import type { ProjectDto, ProjectSectionDto } from "@prood/contracts";
import type { SectionId } from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { isImeComposing } from "../ime.js";
import {
  createProjectSection,
  deleteProjectSection,
  reorderProjectSection,
  updateProjectSection,
} from "../task-api.js";
import { computeSectionReorderNeighbors, type TaskViewGroup } from "../workspace/task-view-model.js";
import {
  scheduleFocus,
  type ListViewLocalState,
  type RunListMutation,
} from "./state.js";

/** Builds the collapsible List section group header row with rename, reorder, and delete controls. */
export function buildSectionHeaderRow(params: {
  project: ProjectDto;
  group: TaskViewGroup;
  sections: readonly ProjectSectionDto[];
  state: ListViewLocalState;
  colSpan: number;
  collapseKey: string;
  isGroupCollapsed: boolean;
  canWrite: boolean;
  sectionsBlocked: boolean;
  resolveSectionVersion: (sec: ProjectSectionDto) => number;
  t: I18nInstance["t"];
  formatTaskCount: I18nInstance["formatTaskCount"];
  runMutation: RunListMutation;
  rerenderContainer: () => void;
}): HTMLElement {
  const {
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
  } = params;

  const sec = group.section;
  const collapseBtn = el("button", {
    type: "button",
    cls: "prood-section-toggle",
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
      attrs: { "data-section-rename-input": sec.id, maxlength: "80" },
      on: {
        input: () => {
          state.sectionRenameDrafts.set(sec.id, renameInput.value);
        },
        keydown: (event) => {
          const kb = event as KeyboardEvent;
          if (kb.key === "Escape" && !isImeComposing(kb)) {
            kb.preventDefault();
            state.sectionRenameDrafts.delete(sec.id);
            state.renamingSectionId = null;
            rerenderContainer();
          }
        },
      },
    });
    scheduleFocus(renameInput);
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
              computeSectionReorderNeighbors(sections, sec.id, "up") === null,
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
              computeSectionReorderNeighbors(sections, sec.id, "down") === null,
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
        on: {
          keydown: (event) => {
            const kb = event as KeyboardEvent;
            if (kb.key === "Escape" && !isImeComposing(kb)) {
              kb.preventDefault();
              state.deletingSectionId = null;
              state.deleteFallbackSectionId = "";
              rerenderContainer();
            }
          },
        },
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

  return el(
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
        { cls: "prood-section-header-bar prood-list-section-header" },
        el(
          "div",
          { cls: "prood-section-header-left" },
          collapseBtn,
          titleEl,
          el("span", {
            cls: "prood-badge",
            text: formatTaskCount(group.tasks.length),
          }),
        ),
        sectionControls,
      ),
      deleteConfirmEl,
    ),
  );
}

/** Appends the "+ Add section" toggle or inline creation form beneath List View. */
export function appendAddSectionControl(
  container: HTMLElement,
  project: ProjectDto,
  state: ListViewLocalState,
  t: I18nInstance["t"],
  rerenderContainer: () => void,
  runMutation: RunListMutation,
): void {
  const wrap = el("div", { cls: "prood-add-section-bar prood-add-section-wrap" });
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
      attrs: { "data-add-section-input": true, maxlength: "80", autofocus: true },
      on: {
        input: () => {
          state.addSectionDraft = input.value;
        },
        keydown: (event) => {
          const kb = event as KeyboardEvent;
          if (kb.key === "Escape" && !isImeComposing(kb)) {
            kb.preventDefault();
            state.addSectionDraft = "";
            state.addSectionOpen = false;
            rerenderContainer();
          }
        },
      },
    });
    if (
      !state.editingTitleTaskId &&
      !state.editingStatusTaskId &&
      !state.editingAssigneeTaskId &&
      !state.editingDueTaskId &&
      !state.addingSubtaskFor &&
      !state.renamingSectionId
    ) {
      scheduleFocus(input);
    }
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
              void runMutation(() => createProjectSection(project.id, { name })).then(
                (ok) => {
                  if (ok) {
                    state.addSectionDraft = "";
                    state.addSectionOpen = false;
                    state.rerenderLatest?.();
                  }
                },
              );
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
