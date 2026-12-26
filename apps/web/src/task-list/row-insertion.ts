import type { TaskDto } from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { el } from "../dom.js";
import type { normalizeViewLayout, TaskViewGroup } from "../workspace/task-view-model.js";
import { appendSectionQuickAdd, insertionKey } from "./section-quick-add.js";
import { clearEditModes, type ListInsertion, type ListViewLocalState, type TaskListViewOptions } from "./state.js";
import type { RowScope } from "./row-moves.js";

export function createRowInsertion(options: {
  state: ListViewLocalState;
  opts: TaskListViewOptions;
  layout: ReturnType<typeof normalizeViewLayout>;
  tasksById: ReadonlyMap<TaskPublicId, TaskDto>;
  rerenderContainer: (focusSelector?: string) => void;
  canWrite: boolean;
  sectionsBlocked: boolean;
  allowManualDnd: boolean;
  colSpan: number;
}) {
  const { state, opts, layout, tasksById, rerenderContainer, canWrite, sectionsBlocked, allowManualDnd, colSpan } = options;
  const { t } = opts.i18n;
  const isParentExpanded = (taskId: TaskPublicId): boolean =>
    layout.subtasksExpanded
      ? !state.collapsedParents.has(taskId)
      : state.expandedParents.has(taskId);

  const manualSections = allowManualDnd && layout.groupBy === "section" && (!layout.subGroupBy || layout.subGroupBy === "none");
  function beginInsertion(insertion: Omit<ListInsertion, "draft" | "fields">) {
    const previous = state.insertion;
    if (previous && (previous.draft || previous.fields?.size)) {
      state.insertionDrafts.set(insertionKey(previous), { draft: previous.draft, fields: previous.fields });
    }
    const key = insertionKey(insertion);
    clearEditModes(state);
    state.insertion = { ...insertion, draft: "", ...state.insertionDrafts.get(key) };
    state.insertionDrafts.delete(key);
    state.collapsedGroups.delete(`${layout.groupBy}:${insertion.groupKey}`);
    // An inline composer opened on a search-only row needs its ancestors
    // mounted as well when the list renders again.
    let parentId = insertion.parentId;
    const ancestors = new Set<TaskPublicId>();
    while (parentId && !ancestors.has(parentId)) {
      ancestors.add(parentId);
      state.expandedParents.add(parentId);
      state.collapsedParents.delete(parentId);
      parentId = state.searchOpen ? tasksById.get(parentId)?.parentTaskId ?? null : null;
    }
    rerenderContainer(insertion.originId
      ? `[data-list-insertion="${insertion.originId}"]`
      : insertion.parentId
        ? `[data-subtask-quick-add="${insertion.parentId}"]`
        : `[data-section-quick-add="${insertion.groupKey}"]`);
  }

  function addChild(task: TaskDto, group: TaskViewGroup, children: readonly TaskDto[]) {
    return canWrite && !sectionsBlocked ? () => beginInsertion({
      originId: task.id, groupKey: group.key, parentId: task.id, sectionId: task.sectionId,
      beforeId: !state.searchOpen && manualSections ? children[0]?.id : undefined,
    }) : undefined;
  }

  function insertSibling(task: TaskDto, group: TaskViewGroup, scope: RowScope) {
    if (state.searchOpen || !manualSections) return undefined;
    const siblings = scope.siblings.get(task.parentTaskId);
    const index = scope.positions.get(task.id);
    if (!siblings || index === undefined) return undefined;
    return (before: boolean) => beginInsertion({
      originId: task.id, groupKey: group.key, parentId: task.parentTaskId,
      sectionId: task.sectionId, beforeId: before ? task.id : siblings[index + 1]?.id,
    });
  }

  function openFooter(group: TaskViewGroup) {
    beginInsertion({ originId: null, groupKey: group.key, parentId: null, sectionId: group.sectionId });
  }

  function bindHeader(headerRow: HTMLElement, group: TaskViewGroup) {
    if (canWrite && !sectionsBlocked && layout.groupBy === "section") {
      const add = el("button", {
        type: "button", cls: "prood-section-toggle",
        attrs: { "data-section-add-task": group.key, "aria-label": t("sections.addTask"), title: t("sections.addTask") },
        text: "+",
        on: { click: () => {
          const first = group.tasks.find(task => !task.parentTaskId);
          if (!state.searchOpen && first && manualSections) {
            beginInsertion({ originId: first.id, groupKey: group.key, parentId: null, sectionId: group.sectionId, beforeId: first.id });
          } else {
            openFooter(group);
          }
        } },
      });
      const header = headerRow.querySelector(".prood-section-header-left");
      header?.insertBefore(add, header.querySelector("[data-section-actions]"));
    }
  }

  function appendChildFooter(tbody: HTMLElement, group: TaskViewGroup, task: TaskDto, depth: number,
    childFooters: Map<TaskPublicId, HTMLTableRowElement>) {
    if (!canWrite || sectionsBlocked) return;
    const footer = el("tr", {
      cls: "prood-list-add-row prood-child-footer",
      attrs: { "data-subtask-footer": task.id },
    }, el("td", { attrs: { colspan: colSpan } },
      el("button", {
        cls: "prood-list-add-trigger",
        text: t("taskPane.addSubtask"),
        attrs: {
          "data-subtask-quick-open": task.id,
          "aria-label": t("list.addSubtaskTo", { title: task.title }),
        },
        on: { click: () => beginInsertion({
          originId: null, groupKey: group.key, parentId: task.id, sectionId: task.sectionId,
        }) },
      }),
    ));
    footer.style.setProperty("--prood-child-indent", `${(depth + 1) * 1.25}rem`);
    childFooters.set(task.id, footer);
    tbody.appendChild(footer);
  }

  function appendEditors(tbody: HTMLElement, group: TaskViewGroup, renderedIds: ReadonlySet<TaskPublicId>,
    childFooters: ReadonlyMap<TaskPublicId, HTMLTableRowElement>) {
    if (!canWrite) return;
    const footer = !sectionsBlocked && layout.groupBy === "section"
      ? el("tr", { cls: "prood-list-add-row" },
          el("td", { attrs: { colspan: colSpan } },
            el("button", {
              cls: "prood-list-add-trigger",
              attrs: { "data-section-quick-open": group.key, "aria-label": group.label + " " + t("list.tools.add") },
              text: t("list.tools.add"), on: { click: () => openFooter(group) },
            }),
          ),
        )
      : null;
    if (footer) tbody.append(footer);
    const insertions = new Set([...state.sectionSubmissions].map(item => item.insertion));
    if (state.insertion) insertions.add(state.insertion);
    for (const insertion of insertions) {
      if (insertion.groupKey !== group.key) continue;
      const parent = insertion.parentId ? tasksById.get(insertion.parentId) : undefined;
      if (insertion.originId === insertion.parentId && parent && !isParentExpanded(parent.id)) continue;
      const targetFooter = insertion.parentId ? childFooters.get(insertion.parentId) ?? null : footer;
      if (insertion.originId ? !renderedIds.has(insertion.originId) : !targetFooter) continue;
      appendSectionQuickAdd(tbody, group, colSpan, state, opts, insertion, targetFooter, parent);
    }
  }

  return { isParentExpanded, addChild, insertSibling, bindHeader, appendChildFooter, appendEditors };
}
