import type { ProjectDto, ProjectSectionDto } from "@prood/contracts";
import type { SectionId } from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { isImeComposing } from "../ime.js";
import { holdRender } from "../render-session.js";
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
  movableSections: readonly ProjectSectionDto[];
  unsectioned?: ProjectSectionDto;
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
  rerenderContainer: (focusSelector?: string) => void;
}): HTMLElement {
  const {
    project,
    group,
    sections,
    movableSections,
    unsectioned,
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

  const sec = group.section ?? unsectioned;
  const collapseBtn = el("button", {
    type: "button",
    cls: "prood-section-toggle",
    attrs: {
      "data-section-collapse": group.key,
      "aria-label": group.label,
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
    let submitting = false;
    const renameInput = el("input", {
      type: "text",
      cls: "prood-input prood-input-compact",
      val: state.sectionRenameDrafts.get(sec.id) ?? group.label,
      attrs: { "data-section-rename-input": group.key, maxlength: "80" },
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
    renameInput.addEventListener("blur", event => {
      const form = renameInput.form;
      if (!form || (event.relatedTarget instanceof Node && form.contains(event.relatedTarget))) return;
      if (form.isConnected && state.renamingSectionId === sec.id && !submitting && renameInput.value.trim() && renameInput.value.trim() !== group.label) {
        form.requestSubmit();
      }
    });
    scheduleFocus(renameInput);
    if (!state.sectionRenameDrafts.has(sec.id)) queueMicrotask(() => {
      if (renameInput.isConnected) renameInput.select();
    });
    titleEl = el(
      "form",
      {
        cls: "prood-inline-form",
        attrs: { "data-section-rename-form": group.key },
        on: {
          submit: (event) => {
            event.preventDefault();
            if (submitting) return;
            const name = renameInput.value.trim();
            if (!name || name === group.label) {
              state.sectionRenameDrafts.delete(sec.id);
              state.renamingSectionId = null;
              rerenderContainer();
              return;
            }
            submitting = true;
            void runMutation(() =>
              updateProjectSection(project.id, sec.id, {
                name,
                expectedVersion: resolveSectionVersion(sec),
              }),
            ).then((ok) => {
              submitting = false;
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
      on: canWrite && sec && !sectionsBlocked ? {
        click: () => {
          state.renamingSectionId = sec.id;
          rerenderContainer();
        },
      } : undefined,
    });
  }

  const sectionControls =
    canWrite && !sectionsBlocked && sec
      ? el(
          "div",
          {
            cls: "prood-section-menu",
            id: "section-menu-" + sec.id,
            attrs: { popover: "auto", "data-section-menu": group.key, role: "group", "aria-label": group.label },
          },
          el("button", {
            type: "button",
            cls: "prood-popover-item",
            attrs: { "data-section-rename": group.key },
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
            cls: "prood-popover-item",
            attrs: { "data-section-move-up": group.key },
            disabled:
              computeSectionReorderNeighbors(movableSections, sec.id, "up") === null,
            text: t("board.card.moveUp"),
            on: {
              click: () => {
                const neighbors = computeSectionReorderNeighbors(
                  movableSections,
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
            cls: "prood-popover-item",
            attrs: { "data-section-move-down": group.key },
            disabled:
              computeSectionReorderNeighbors(movableSections, sec.id, "down") === null,
            text: t("board.card.moveDown"),
            on: {
              click: () => {
                const neighbors = computeSectionReorderNeighbors(
                  movableSections,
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
          group.section && el("button", {
            type: "button",
            cls: "prood-popover-item is-danger",
            attrs: { "data-section-delete": group.key },
            text: t("sections.delete"),
            on: {
              click: () => {
                state.deletingSectionId =
                  state.deletingSectionId === sec.id ? null : sec.id;
                state.deleteFallbackSectionId = "";
                rerenderContainer(`[data-section-delete-fallback="${sec.id}"]`);
              },
            },
          }),
        )
      : null;

  let actions: HTMLButtonElement | null = null;
  if (sectionControls && sec) {
    const menu = sectionControls;
    const trigger = el("button", {
      cls: "prood-section-toggle",
      text: "⋯",
      attrs: {
        "data-section-actions": group.key, popovertarget: menu.id, "aria-expanded": "false",
        "aria-label": t("sections.actions", { name: group.label }), title: t("sections.actions", { name: group.label }),
      },
    });
    actions = trigger;
    const holdPress = (event: PointerEvent) => {
      const viewport = trigger.closest<HTMLElement>("[data-list-scroll]");
      if (event.button === 0 && viewport) holdRender(viewport, "press");
    };
    trigger.addEventListener("pointerdown", holdPress);
    menu.addEventListener("pointerdown", holdPress);
    const close = () => {
      menu.hidePopover();
      trigger.focus({ preventScroll: true });
    };
    // Let the native invoker handle a second click and outside dismissal.
    menu.addEventListener("beforetoggle", event => {
      const open = (event as ToggleEvent).newState === "open";
      trigger.setAttribute("aria-expanded", String(open));
      if (!open) return;
      requestAnimationFrame(() => {
        if (!menu.matches(":popover-open")) return;
        const rect = trigger.getBoundingClientRect();
        const left = Math.min(rect.left, window.innerWidth - menu.offsetWidth - 8);
        const top = rect.bottom + 4 + menu.offsetHeight <= window.innerHeight
          ? rect.bottom + 4 : rect.top - menu.offsetHeight - 4;
        menu.style.left = Math.max(8, left) + "px";
        menu.style.top = Math.max(8, top) + "px";
        if (!menu.contains(document.activeElement)) {
          menu.querySelector("button")?.focus({ preventScroll: true });
        }
      });
    });
    menu.addEventListener("click", event => {
      if ((event.target as Element).closest("button")) close();
    }, true);
    menu.addEventListener("keydown", event => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      } else if (event.key === "ArrowUp" || event.key === "ArrowDown") {
        event.preventDefault();
        event.stopPropagation();
        const items = Array.from(menu.querySelectorAll<HTMLButtonElement>("button:enabled"));
        const direction = event.key === "ArrowUp" ? -1 : 1;
        items[(items.indexOf(event.target as HTMLButtonElement) + direction + items.length) % items.length]?.focus();
      }
    });
  }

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
        attrs: { "data-section-delete-fallback": sec.id, "aria-label": t("sections.fallback") },
        on: {
          change: () => {
            state.deleteFallbackSectionId =
              fallbackSelect.value as SectionId | "";
          },
        },
      },
      el("option", {
        val: "",
        text: unsectioned?.name || t("sections.noSection"),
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
              rerenderContainer(`[data-section-actions="${sec.id}"]`);
            }
          },
        },
      },
      el("span", { text: t("sections.fallback") }),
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
            rerenderContainer(`[data-section-actions="${sec.id}"]`);
          },
        },
      }),
    );
  }

  return el(
    "tr",
    {
      cls: "prood-list-section-row",
      attrs: { "data-section-header": group.key, "data-section-order-id": sec?.id },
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
          canWrite && sec && !sectionsBlocked ? el("span", {
            cls: "prood-list-grip", text: "⠿",
            attrs: { "data-section-grip": group.key, draggable: "true", title: t("sections.drag") },
          }) : null,
          collapseBtn,
          titleEl,
          el("span", {
            cls: "prood-badge",
            text: formatTaskCount(group.tasks.length),
          }),
          actions,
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
      !state.insertion &&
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

/** Reorder a section as a unit, independently of task-row drag targets. */
export function bindSectionDrag(
  table: HTMLElement, project: ProjectDto, sections: readonly ProjectSectionDto[],
  runMutation: RunListMutation, onRefresh: () => void,
) {
  const ordered = [...sections].sort((a, b) => a.sortOrder < b.sortOrder ? -1 : a.sortOrder > b.sortOrder ? 1 : a.id.localeCompare(b.id));
  let source: ProjectSectionDto | undefined;
  let marker: HTMLElement | null = null;
  const clear = () => {
    if (marker) delete marker.dataset.dropEdge;
    marker = null;
  };
  table.addEventListener("dragstart", event => {
    const grip = (event.target as HTMLElement).closest("[data-section-grip]");
    const id = grip?.closest<HTMLElement>("[data-section-header]")?.dataset.sectionOrderId;
    if (!id) return;
    source = ordered.find(section => section.id === id);
    if (!source) return;
    event.dataTransfer?.setData("text/plain", source.id);
    if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
  });
  table.addEventListener("dragend", () => { clear(); source = undefined; });
  table.addEventListener("dragleave", event => {
    if (!(event.relatedTarget instanceof Node && table.contains(event.relatedTarget))) clear();
  });
  function destination(event: DragEvent) {
    if (!source) return;
    event.stopPropagation();
    const body = (event.target as Element).closest("tbody");
    const header = body?.querySelector<HTMLElement>("[data-section-header]");
    const target = header?.dataset.sectionOrderId;
    const others = ordered.filter(section => section !== source);
    const index = others.findIndex(section => section.id === target);
    clear();
    if (!body || !header || index < 0) return;
    event.preventDefault();
    const rect = header.getBoundingClientRect();
    const before = event.clientY < rect.top + rect.height / 2;
    marker = before ? header : body.lastElementChild as HTMLElement;
    marker.dataset.dropEdge = before ? "before" : "after";
    const slot = before ? index : index + 1;
    if (slot === ordered.indexOf(source)) return;
    return {
      beforeSectionId: others[slot - 1]?.id ?? null, afterSectionId: others[slot]?.id ?? null,
      ...(others[slot - 1] ? { expectedBeforeVersion: others[slot - 1]!.version } : {}),
      ...(others[slot] ? { expectedAfterVersion: others[slot]!.version } : {}),
    };
  }
  table.addEventListener("dragover", destination, true);
  table.addEventListener("drop", event => {
    if (!source) return;
    const placement = destination(event);
    const section = source;
    clear();
    source = undefined;
    if (placement) void runMutation(() => reorderProjectSection(project.id, section.id, {
      ...placement, expectedVersion: section.version,
    })).then(ok => { if (!ok) onRefresh(); });
  }, true);
}
