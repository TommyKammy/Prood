import { columnInitial } from "../workspace/board-columns.js";
import type { TaskDto, TaskPlacementDto } from "@prood/contracts";
import { type SectionId, type TaskPublicId } from "@prood/domain";
import { el } from "../dom.js";
import { completionMark } from "../task-completion.js";
import { loadProjectMembersCached, peekProjectMembersCached } from "../task-api.js";
import { groupDisplayItems, subGroupTasksForView } from "../workspace/task-view-model.js";
import { type BoardContext } from "./context.js";
import { type BoardMoves } from "./moves.js";
import { type BoardPopovers } from "./popovers.js";
import { type BoardCard } from "./card.js";
import { type QuickAdd } from "./quick-add.js";

export function createColumnContent(ctx: BoardContext, card: BoardCard, quickAddForm: QuickAdd, moves: BoardMoves, popovers: BoardPopovers) {
  const { opts, project, i18n, t, formatTaskCount, todayIso, canWrite, stages, activeCustomFields,
    groupableCustomFields, view, supportsSubgroups, fieldForColumn, children, completion,
    isCurrentBoardProject, columnsWrap, destinations, moveMenus, memberLabels } = ctx;
  const { bindValueDrop } = moves;
  const { openPopovers } = popovers;

  function populateColumnCards(
    cardsWrap: HTMLElement,
    columnKey: string,
    columnTasks: TaskDto[],
    sectionIdForCards: SectionId | null,
    visibleTaskIds: TaskPublicId[],
    linked: TaskPlacementDto[] = [],
  ): void {
    if (columnTasks.length === 0 && linked.length === 0) {
      cardsWrap.appendChild(
        el("p", { cls: "prood-count", text: t("board.empty") }),
      );
      return;
    }
    // Linked cards share dates, completion and assignees, but cannot inherit
    // a status or custom field from the project displaying the link.
    const sharedRows = view.activeSubGroupBy === "completion" || view.activeSubGroupBy === "assignee" ||
      view.activeSubGroupBy === "due" ? view.activeSubGroupBy : null;
    const subGroups = !supportsSubgroups() || view.missingRow ? null : sharedRows
      ? groupDisplayItems<TaskDto | TaskPlacementDto>(
          [...columnTasks, ...linked], sharedRows, project.name, i18n, false, todayIso,
          task => "taskId" in task ? task.completed : completion(task).completed,
        )
      : subGroupTasksForView(
          columnTasks,
          project,
          {
            groupBy: view.grouping.axis,
            groupByFieldId: view.grouping.fieldId,
            subGroupBy: view.activeSubGroupBy,
            subGroupByFieldId: view.rowFieldId,
            sortBy: "manual",
            sortDir: "asc",
          },
          i18n,
          opts.asOfDate,
          opts.workspaceTimezone,
          { customFields: activeCustomFields, members: peekProjectMembersCached(project.id)?.members },
        );
    if (!subGroups) {
      for (const task of columnTasks) {
        visibleTaskIds.push(task.id, ...(children.get(task.id) ?? []).map((child) => child.id));
        cardsWrap.appendChild(card(task, columnTasks, sectionIdForCards, columnKey));
      }
      cardsWrap.append(...linked.map(linkedCard));
      return;
    }
    for (const sub of subGroups) {
      const subWrap = el(
        "div",
        {
          cls: "prood-board-subgroup",
          attrs: { "data-board-subgroup": `${columnKey}:${sub.key}` },
        },
        el("h3", {
          cls: "prood-board-subgroup-title",
          attrs: { "data-choice-color": view.activeSubGroupBy === "status" ? stages.find(s => s.id === sub.key)?.color : undefined },
          text: `${sub.label} (${formatTaskCount(sub.tasks.length)})`,
        }),
      );
      const rowField = groupableCustomFields.find(field => field.id === view.rowFieldId);
      if (rowField?.fieldType === "user" && sub.key !== "cf:__unset__") {
        memberLabels.set(subWrap.querySelector("h3")!, {
          id: sub.key.slice(3), prefix: "", suffix: " (" + formatTaskCount(sub.tasks.length) + ")",
        });
      }
      const rowTasks = sub.tasks.filter((task): task is TaskDto => !("taskId" in task));
      for (const task of rowTasks) {
        visibleTaskIds.push(task.id, ...(children.get(task.id) ?? []).map((child) => child.id));
        subWrap.appendChild(card(task, rowTasks, sectionIdForCards, columnKey, sub.key));
      }
      for (const item of sub.tasks) if ("taskId" in item) subWrap.append(linkedCard(item));
      cardsWrap.appendChild(subWrap);
    }
    if (!sharedRows) cardsWrap.append(...linked.map(linkedCard));
  }

  let columnsGeneration = 0;
  function resolveMemberLabels(): void {
    const generation = ++columnsGeneration;
    const field = fieldForColumn();
    const people = !view.grouping.unavailable && (view.grouping.axis === "assignee" || field?.fieldType === "user");
    if (!people && !memberLabels.size) return;
    const labels = [...memberLabels];
    void loadProjectMembersCached(project.id).then(members => {
      if (!isCurrentBoardProject() || !view.boardEl?.isConnected || generation !== columnsGeneration) return;
      // Add empty destinations without replacing an active input or its draft.
      if (people && canWrite) {
        for (const member of members) {
          const key = field ? "cf:" + member.userId : member.userId;
          const present = destinations.has(key);
          destinations.set(key, member.displayName);
          if (present || !view.activeShowEmptyGroups) continue;
          const initial = columnInitial(view.grouping.axis, key, field);
          if (!initial) continue;
          const column = el("section", { cls: "prood-board-column", attrs: { "data-board-column": key } },
            el("header", { cls: "prood-board-column-head" },
              el("h2", { cls: "prood-view-subtitle", text: member.displayName }),
              el("span", { cls: "prood-badge", text: formatTaskCount(0) })),
            el("div", { cls: "prood-board-cards" }, el("p", { cls: "prood-count", text: t("board.empty") })),
            quickAddForm((field?.id ?? view.grouping.axis) + ":" + key, undefined, undefined, initial));
          bindValueDrop(column, key);
          columnsWrap.append(column);
        }
        // The menu may already be open when a cold member lookup finishes.
        for (const menu of openPopovers) moveMenus.get(menu)?.();
      }
      const names = new Map<string, string>(members.map(m => [m.userId, m.displayName]));
      for (const [node, { id, prefix, suffix }] of labels) {
        const name = names.get(id);
        if (!name || !node.isConnected) continue;
        node.textContent = prefix + name + (suffix ?? "");
        if (prefix) node.title = node.textContent;
      }
    });
  }
  function linkedCard(item: TaskPlacementDto) {
    return el("button", { type: "button", cls: "prood-board-card prood-linked-card",
      attrs: { "data-placement": item.taskId }, on: { click: () => opts.onSelectTask?.(item.taskId) } },
      el("strong", {}, completionMark(item.completed, t), item.title),
      el("small", { text: [item.sourceProjectName, item.assigneeDisplayName, item.dueOn,
        t(item.completed ? "dashboard.completion.completed" : "dashboard.completion.open")].filter(Boolean).join(" · ") }));
  }

  return { populateColumnCards, resolveMemberLabels, linkedCard };
}

export type ColumnContent = ReturnType<typeof createColumnContent>;
