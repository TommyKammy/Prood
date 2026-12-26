import { columnInitial } from "../workspace/board-columns.js";
import type { TaskDto, TaskPlacementDto } from "@prood/contracts";
import { type TaskPublicId } from "@prood/domain";
import { el } from "../dom.js";
import { isImeComposing } from "../ime.js";
import { createProjectSection, deleteProjectSection, peekProjectMembersCached, updateProjectSection } from "../task-api.js";
import { groupDisplayItems, groupTasksForView, normalizeViewLayout } from "../workspace/task-view-model.js";
import { type BoardContext } from "./context.js";
import { groupBoardColumns, compareSections } from "./model.js";
import { type BoardActions } from "./actions.js";
import { type BoardMoves } from "./moves.js";
import { type BoardPopovers } from "./popovers.js";
import { type QuickAdd } from "./quick-add.js";

import type { ColumnContent } from "./column-content.js";

export function createBoardColumns(ctx: BoardContext, actions: BoardActions, moves: BoardMoves, popovers: BoardPopovers, quickAddForm: QuickAdd, content: ColumnContent) {
  const { opts, project, i18n, t, formatTaskCount, todayIso, canWrite, sectionsBlocked, stages,
    activeCustomFields, groupableCustomFields, view, displayAxis, filtered, boardTasks, boardState,
    completion, columnsWrap, destinations, links, memberLabels } = ctx;
  const { runSectionAction } = actions;
  const { bindValueDrop, bindColumnDrop } = moves;
  const { bindBoardPopover } = popovers;

  const { populateColumnCards, resolveMemberLabels, linkedCard } = content;
  function renderColumns(): void {
    view.drag = null;
    memberLabels.clear();
    destinations.clear();
    const next: HTMLElement[] = [];
    const visibleTaskIds: TaskPublicId[] = [];

    const axis = displayAxis();
    if (axis) {
      const groups = groupDisplayItems<TaskDto | TaskPlacementDto>(
        [...boardTasks, ...links], axis, project.name, i18n, view.activeShowEmptyGroups, todayIso,
        task => "taskId" in task ? task.completed : completion(task).completed,
      );
      if (axis === "completion") {
        destinations.set("incomplete", t("filter.completionIncomplete"));
        destinations.set("completed", t("filter.completionCompleted"));
      }
      if (axis === "assignee" && !groups.some(g => g.key === "unassigned")) {
        groups.push({ key: "unassigned", label: t("taskPane.unassigned"), tasks: [] });
      }
      for (const group of groups) {
        destinations.set(group.key, group.label);
        if (!view.activeShowEmptyGroups && !group.tasks.length) continue;
        const cards = el("div", { cls: "prood-board-cards" });
        const tasks = group.tasks.filter((item): item is TaskDto => !("taskId" in item));
        const linked = group.tasks.filter((item): item is TaskPlacementDto => "taskId" in item);
        populateColumnCards(cards, group.key, tasks, null, visibleTaskIds, linked);
        const initial = columnInitial(axis, group.key);
        const column = el("section", { cls: "prood-board-column", attrs: { "data-board-column": group.key } },
          el("header", { cls: "prood-board-column-head" },
            el("h2", { cls: "prood-view-subtitle", text: group.label }),
            el("span", { cls: "prood-badge", text: formatTaskCount(group.tasks.length) })), cards,
          canWrite && initial ? quickAddForm(axis + ":" + group.key, undefined, undefined, initial) : null);
        bindValueDrop(column, group.key);
        next.push(column);
      }
    } else if (view.grouping.axis === "custom_field" && view.grouping.fieldId) {
      const def = groupableCustomFields.find((f) => f.id === view.grouping.fieldId);
      const members = peekProjectMembersCached(project.id)?.members;
      if (def) {
        const groups = groupTasksForView(
          boardTasks,
          project,
          view.sections,
          normalizeViewLayout(
            {
              ...(opts.layout ?? {}),
              groupBy: "custom_field",
              groupByFieldId: def.id,
              sortBy: "manual",
              sortDir: "asc",
              showEmptyGroups: true,
            },
            "section",
          ),
          i18n,
          opts.asOfDate,
          opts.workspaceTimezone,
          opts.unsectioned,
          { customFields: activeCustomFields, members },
        );
        for (const group of groups) {
          destinations.set(group.key, group.label);
          const isFallbackCol = group.key === "cf:__unset__";
          if (!view.activeShowEmptyGroups && !group.tasks.length && !(isFallbackCol && links.length)) continue;
          const cardsWrap = el("div", { cls: "prood-board-cards" });
          const linkedCount = isFallbackCol ? links.length : 0;
          populateColumnCards(cardsWrap, group.key, group.tasks, null, visibleTaskIds, isFallbackCol ? links : []);
          const initial = columnInitial(view.grouping.axis, group.key, def);
          const heading = el("h2", { cls: "prood-view-subtitle", text: group.label });
          if (def.fieldType === "user" && !isFallbackCol) {
            memberLabels.set(heading, { id: group.key.slice(3), prefix: "" });
          }
          const colEl = el(
            "section",
            {
              cls: "prood-board-column",
              attrs: {
                "data-board-column": group.key,
                ...(group.optionColor ? { "data-cf-tone": group.optionColor } : {}),
              },
            },
            el(
              "header",
              { cls: "prood-board-column-head" },
              heading,
              el("span", { cls: "prood-badge", text: formatTaskCount(group.tasks.length + linkedCount) }),
            ),
            cardsWrap,
            canWrite && initial ? quickAddForm(def.id + ":" + group.key, undefined, undefined, initial) : null,
          );
          bindValueDrop(colEl, group.key);
          next.push(colEl);
        }
      }
    } else if (view.grouping.axis === "section") {
      const groups = groupTasksForView(
        boardTasks,
        project,
        view.sections,
        normalizeViewLayout(
          {
            ...(opts.layout ?? {}),
            groupBy: "section",
            sortBy: "manual",
            sortDir: "asc",
            showEmptyGroups: view.activeShowEmptyGroups || links.length > 0,
          },
          "section",
        ),
        i18n,
        opts.asOfDate,
        opts.workspaceTimezone,
        opts.unsectioned,
      );
      for (const section of view.sections) destinations.set(section.id, section.name);
      destinations.set("none", opts.unsectioned?.name || t("sections.noSection"));
      for (const group of groups) {
        const linked = links.filter(item => (view.sections.some(s => s.id === item.sectionId) ? item.sectionId : null) === group.sectionId);
        if (!view.activeShowEmptyGroups && !group.tasks.length && !linked.length) continue;
        const sec = group.section;
        const columnTasks = group.tasks;
        const cardsWrap = el("div", { cls: "prood-board-cards" });
        populateColumnCards(
          cardsWrap,
          `section:${group.key}`,
          columnTasks,
          group.sectionId,
          visibleTaskIds,
          linked,
        );
        let headTitle: HTMLElement;
        if (canWrite && sec && boardState.renamingSectionId === sec.id) {
          const renameInput = el("input", {
            type: "text",
            val: boardState.sectionRenameDrafts.get(sec.id) ?? sec.name,
            cls: "prood-input prood-input-compact",
            attrs: {
              maxlength: "80",
              "aria-label": t("board.column.rename"),
              "data-board-rename-input": sec.id,
            },
            on: {
              input: () => {
                boardState.sectionRenameDrafts.set(sec.id, renameInput.value);
              },
              keydown: (event) => {
                const kb = event as KeyboardEvent;
                if (kb.key === "Escape" && !isImeComposing(kb)) {
                  kb.preventDefault();
                  boardState.sectionRenameDrafts.delete(sec.id);
                  boardState.renamingSectionId = null;
                  renderColumns();
                }
              },
            },
          });
          headTitle = el(
            "form",
            {
              cls: "prood-inline-form",
              attrs: { "data-board-rename-form": sec.id },
              on: {
                submit: (event) => {
                  event.preventDefault();
                  const name = renameInput.value.trim();
                  if (!name) return;
                  if (name === sec.name) {
                    boardState.sectionRenameDrafts.delete(sec.id);
                    boardState.renamingSectionId = null;
                    renderColumns();
                    return;
                  }
                  void runSectionAction(
                    () =>
                      updateProjectSection(project.id, sec.id, {
                        name,
                        expectedVersion: sec.version,
                      }),
                    (data) => {
                      boardState.sectionRenameDrafts.delete(sec.id);
                      if (boardState.renamingSectionId === sec.id) {
                        boardState.renamingSectionId = null;
                      }
                      view.sections = view.sections.map((item) =>
                        item.id === sec.id ? data.section : item,
                      );
                    },
                  );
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
                  boardState.sectionRenameDrafts.delete(sec.id);
                  boardState.renamingSectionId = null;
                  renderColumns();
                },
              },
            }),
          );
        } else {
          headTitle = el("h2", { cls: "prood-view-subtitle", text: group.label });
        }

        let secControls: HTMLElement | null = null;
        if (canWrite && !sectionsBlocked && sec && boardState.renamingSectionId !== sec.id) {
          const secMenuTrigger = el("button", {
            type: "button",
            cls: "prood-icon-btn prood-board-section-menu-btn",
            attrs: {
              "data-board-section-menu": sec.id,
              "aria-label": `${t("board.column.actionsMenu")}: ${sec.name}`,
              title: t("board.column.actionsMenu"),
              "aria-haspopup": "menu",
              "aria-expanded": "false",
            },
            text: "⋯",
          });
          const secMenuPanel = el(
            "div",
            {
              cls: "prood-board-menu",
              attrs: {
                popover: "auto",
                role: "menu",
                "data-board-section-menu-panel": sec.id,
                "aria-label": `${t("board.column.actionsMenu")}: ${sec.name}`,
              },
            },
            el("button", {
              type: "button",
              cls: "prood-popover-item",
              attrs: {
                role: "menuitem",
                "data-board-rename-section": sec.id,
                "aria-label": `${t("board.column.rename")}: ${sec.name}`,
              },
              text: t("board.column.rename"),
              on: {
                click: () => {
                  closeSecMenu();
                  boardState.renamingSectionId = sec.id;
                  boardState.confirmingDeleteSectionId = null;
                  renderColumns();
                },
              },
            }),
            el("hr"),
            el("button", {
              type: "button",
              cls: "prood-popover-item is-danger",
              attrs: {
                role: "menuitem",
                "data-board-delete-section": sec.id,
                "aria-label": `${t("board.column.delete")}: ${sec.name}`,
              },
              text: t("board.column.delete"),
              on: {
                click: () => {
                  closeSecMenu();
                  boardState.confirmingDeleteSectionId = sec.id;
                  renderColumns();
                  view.boardEl?.querySelector<HTMLButtonElement>(
                    `[data-board-cancel-delete-section="${sec.id}"]`,
                  )?.focus({ preventScroll: true });
                },
              },
            }),
          );
          const closeSecMenu = bindBoardPopover(secMenuTrigger, secMenuPanel);
          secControls = el(
            "div",
            { cls: "prood-board-section-actions" },
            secMenuTrigger,
            secMenuPanel,
          );
        }

        const deleteConfirmBox =
          canWrite && !sectionsBlocked && sec && boardState.confirmingDeleteSectionId === sec.id
            ? el(
                "div",
                {
                  cls: "prood-board-delete-confirm",
                  attrs: {
                    role: "alertdialog",
                    "aria-labelledby": `prood-board-del-${sec.id}`,
                    "data-board-delete-confirm-box": sec.id,
                  },
                },
                el("p", {
                  id: `prood-board-del-${sec.id}`,
                  cls: "prood-board-delete-confirm-text",
                  text: filtered
                    ? t("board.column.deleteImpactFiltered", { name: sec.name })
                    : t("board.column.deleteImpact", {
                        name: sec.name,
                        count: (() => {
                          const byId = new Map(opts.tasks.map((item) => [item.id, item]));
                          for (const item of boardTasks) byId.set(item.id, item);
                          let count = 0;
                          for (const item of byId.values()) {
                            if (
                              item.sectionId === sec.id &&
                              (item.projectId === project.id || item.projectId === null)
                            ) {
                              count += 1;
                            }
                          }
                          return count;
                        })(),
                      }),
                }),
                el(
                  "div",
                  { cls: "prood-board-delete-confirm-actions" },
                  el("button", {
                    type: "button",
                    cls: "prood-btn-danger prood-btn-compact",
                    attrs: { "data-board-confirm-delete-section": sec.id },
                    text: t("sections.confirmDelete"),
                    on: {
                      click: () => {
                        boardState.confirmingDeleteSectionId = null;
                        void runSectionAction(
                          () =>
                            deleteProjectSection(project.id, sec.id, {
                              expectedVersion: sec.version,
                            }),
                          () => {
                            view.sections = view.sections.filter(
                              (item) => item.id !== sec.id,
                            );
                          },
                        );
                      },
                    },
                  }),
                  el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact",
                    attrs: { "data-board-cancel-delete-section": sec.id },
                    text: t("action.cancel"),
                    on: {
                      click: () => {
                        boardState.confirmingDeleteSectionId = null;
                        renderColumns();
                        view.boardEl?.querySelector<HTMLButtonElement>(
                          `[data-board-section-menu="${sec.id}"]`,
                        )?.focus({ preventScroll: true });
                      },
                    },
                  }),
                ),
              )
            : null;

        const columnEl = el(
          "section",
          {
            cls: "prood-board-column",
            attrs: { "data-board-column": group.sectionId ?? "none" },
          },
          el(
            "header",
            { cls: "prood-board-column-head" },
            headTitle,
            el("span", {
              cls: "prood-badge",
              text: formatTaskCount(columnTasks.length + linked.length),
            }),
            secControls,
          ),
          deleteConfirmBox,
          cardsWrap,
          canWrite && !sectionsBlocked
            ? quickAddForm(group.key, undefined, group.sectionId)
            : null,
        );
        if (!sectionsBlocked) {
          bindColumnDrop(columnEl, columnTasks, null, group.sectionId);
        }
        next.push(columnEl);
      }

      if (canWrite && !sectionsBlocked) {
        const addCol = el("div", { cls: "prood-board-add-section" });
        if (!boardState.addSectionOpen) {
          addCol.appendChild(
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-board-add-section": true },
              text: t("board.column.add"),
              on: {
                click: () => {
                  boardState.addSectionOpen = true;
                  renderColumns();
                },
              },
            }),
          );
        } else {
          const addInput = el("input", {
            type: "text",
            val: boardState.addSectionDraft,
            cls: "prood-input prood-input-compact",
            attrs: {
              maxlength: "80",
              placeholder: t("sections.namePlaceholder"),
              "aria-label": t("sections.namePlaceholder"),
              "data-board-add-section-input": true,
            },
            on: {
              input: () => {
                boardState.addSectionDraft = addInput.value;
              },
              keydown: (event) => {
                const kb = event as KeyboardEvent;
                if (kb.key === "Escape" && !isImeComposing(kb)) {
                  kb.preventDefault();
                  boardState.addSectionDraft = "";
                  boardState.addSectionOpen = false;
                  renderColumns();
                }
              },
            },
          });
          addCol.appendChild(
            el(
              "form",
              {
                cls: "prood-inline-form",
                attrs: { "data-board-add-section-form": true },
                on: {
                  submit: (event) => {
                    event.preventDefault();
                    const name = addInput.value.trim();
                    if (!name) return;
                    void runSectionAction(
                      () => createProjectSection(project.id, { name }),
                      (data) => {
                        boardState.addSectionDraft = "";
                        boardState.addSectionOpen = false;
                        view.sections = [...view.sections, data.section].sort(
                          compareSections,
                        );
                      },
                    );
                  },
                },
              },
              addInput,
              el("button", {
                type: "submit",
                cls: "prood-btn-primary prood-btn-compact",
                text: t("sections.create"),
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                text: t("action.cancel"),
                on: {
                  click: () => {
                    boardState.addSectionDraft = "";
                    boardState.addSectionOpen = false;
                    renderColumns();
                  },
                },
              }),
            ),
          );
        }
        next.push(addCol);
      }
    } else {
      for (const status of project.statuses) destinations.set(status.id, status.name);
      destinations.set("none", t("board.column.noStatus"));
      const columns = groupBoardColumns(project, boardTasks);
      const filteredColumns = view.activeShowEmptyGroups
        ? columns
        : columns.filter((col) => col.tasks.length > 0);
      for (const column of filteredColumns) {
        const columnTasks = column.tasks;
        const stage = stages.find(item => item.id === column.statusId);
        const statusName = stage?.label ?? t("board.column.noStatus");
        const cardsWrap = el("div", { cls: "prood-board-cards" });
        const columnKey = `status:${column.statusId ?? "none"}`;
        populateColumnCards(
          cardsWrap,
          columnKey,
          columnTasks,
          null,
          visibleTaskIds,
        );
        const columnEl = el(
          "section",
          {
            cls: "prood-board-column",
            attrs: { "data-board-column": column.statusId ?? "none" },
          },
          el(
            "header",
            { cls: "prood-board-column-head" },
            el("h2", { cls: "prood-view-subtitle", text: statusName, attrs: { "data-choice-color": stage?.color } }),
            el("span", {
              cls: "prood-badge",
              text: formatTaskCount(columnTasks.length),
            }),
          ),
          cardsWrap,
          canWrite ? quickAddForm(columnKey, column.statusId, undefined) : null,
        );
        bindColumnDrop(columnEl, columnTasks, column.statusId, null);
        next.push(columnEl);
      }
    }

    if (!axis && view.grouping.axis === "status" && links.length) {
      const linkedCards = el("div", { cls: "prood-board-cards" });
      populateColumnCards(linkedCards, "links", [], null, visibleTaskIds, links);
      next.push(el("section", { cls: "prood-board-column", attrs: { "data-board-links": true } },
        el("header", { cls: "prood-board-column-head" },
          el("h2", { cls: "prood-view-subtitle", text: t("placement.other") }),
          el("span", { cls: "prood-badge", text: formatTaskCount(links.length) })),
        linkedCards));
    }
    columnsWrap.replaceChildren(...next);
    resolveMemberLabels();
    if (!view.boardEl || boardState.latestBoardElement === view.boardEl) {
      opts.onVisibleTaskIdsChange?.([...new Set(visibleTaskIds)]);
    }
  }

  return renderColumns;
}
