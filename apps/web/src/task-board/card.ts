import { columnMove } from "../workspace/board-columns.js";
import { singleSelect } from "../single-select.js";
import type { TaskDto } from "@prood/contracts";
import { formatCustomFieldNumber, type SectionId, type StatusId } from "@prood/domain";
import { createCopyControl } from "../clipboard.js";
import { el } from "../dom.js";
import { appendInlineAssigneeSelectOptions } from "../assignee-options.js";
import type { I18nInstance } from "../i18n/messages.js";
import { completionControl, completionMark } from "../task-completion.js";
import { holdRender } from "../render-session.js";
import { isImeComposing } from "../ime.js";
import { loadProjectMembersCached, peekProjectMembersCached, updateTask } from "../task-api.js";
import { makeSvgIcon, milestoneBadge, renderTaskProgressBar } from "../task-list/state.js";
import { type BoardContext } from "./context.js";
import { type BoardActions } from "./actions.js";
import { type BoardMoves } from "./moves.js";
import { type BoardPopovers } from "./popovers.js";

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

export function createBoardCard(ctx: BoardContext, actions: BoardActions, moves: BoardMoves, popovers: BoardPopovers) {
  const { opts, project, t, todayIso, canWrite, sectionsBlocked, stages, activeCustomFields, view,
    displayAxis, fieldForColumn, children, canMove, boardState, completion, columnsWrap, destinations,
    moveMenus, memberLabels } = ctx;
  const { runMutation, showError } = actions;
  const { moveWithinColumn, moveToStatus, moveToSection, changeColumn, canChangeColumn, valueColumns,
    draggableCard } = moves;
  const { bindBoardPopover } = popovers;

  function card(
    task: TaskDto,
    columnTasks: TaskDto[],
    groupSectionId: SectionId | null,
    columnKey: string,
    rowKey?: string,
  ): HTMLElement {
    const index = columnTasks.findIndex((item) => item.id === task.id);
    const control = completion(task);
    const check = completionControl(task, control, t, "data-board-complete", canWrite ? () => {
      if (task.approvalStatus === "pending") return opts.onSelectTask(task.id);
      if (opts.hasUnsavedTask?.(task.id)) return showError(t("taskPane.unsavedBlocked"));
      void runMutation(control.toggle, true);
    } : undefined);
    const childMatches = children.get(task.id) ?? [];
    // One task can occur in multiple option columns on a multi-select board.
    const cardKey = task.id + "-" + columnKey + (rowKey ? "-" + rowKey : "");
    const copyTarget = "prood-board-id-" + cardKey;
    const isOverdueDue = !control.completed && Boolean(task.dueOn && task.dueOn < todayIso);
    const cardMenuTrigger = el("button", {
      id: "prood-board-menu-" + cardKey,
      type: "button",
      cls: "prood-icon-btn prood-board-card-menu-btn",
      attrs: {
        "data-board-card-menu": task.id,
        "aria-label": `${t("board.card.actionsMenu")} · ${task.title}`,
        title: t("board.card.actionsMenu"),
        "aria-haspopup": "true",
        "aria-expanded": "false",
      },
      text: "⋯",
    });
    const cardMenuPanel = el(
      "div",
      {
        cls: "prood-board-menu",
        attrs: {
          popover: "auto",
          role: "group",
          "data-board-card-menu-panel": task.id,
          "aria-label": t("board.card.actionsMenu"),
        },
      },
      el("span", { id: copyTarget, attrs: { hidden: true }, text: task.id }),
      createCopyControl({
        targetId: copyTarget,
        buttonText: t("action.copyId"),
        screenReaderSuffix: task.title,
        copyKind: "id",
      }),
      canMove && !displayAxis() && view.grouping.axis !== "custom_field"
        ? el(
            "div",
            { cls: "prood-board-menu-actions" },
            el("div", { cls: "prood-board-menu-row" },
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: {
                  "data-board-move-up": task.id,
                  "aria-label": t("board.card.moveUp"),
                },
                disabled: index <= 0 || (view.grouping.axis === "section" && sectionsBlocked),
                text: `↑ ${t("board.card.moveUp")}`,
                on: {
                  click: () => {
                    closeCardMenu();
                    moveWithinColumn(task, "up", groupSectionId, columnTasks);
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: {
                  "data-board-move-down": task.id,
                  "aria-label": t("board.card.moveDown"),
                },
                disabled:
                  index < 0 ||
                  index >= columnTasks.length - 1 ||
                  (view.grouping.axis === "section" && sectionsBlocked),
                text: `↓ ${t("board.card.moveDown")}`,
                on: {
                  click: () => {
                    closeCardMenu();
                    moveWithinColumn(task, "down", groupSectionId, columnTasks);
                  },
                },
              }),
            ),
            !valueColumns() && stages.length > 0 && el(
              "label",
              { cls: "prood-board-menu-field" },
              el("span", { cls: "prood-label", text: t("board.card.moveStatus") }),
              singleSelect(stages, task.statusId, {
                cls: "prood-select prood-select-compact", unset: t("taskPane.statusNone"), emptyValue: "none",
                addStatus: opts.manageStatuses && { label: t("cf.addOption"), open: () => { closeCardMenu(); opts.manageStatuses!("add"); } },
                attrs: {
                  "data-board-move-status": task.id,
                  "aria-label": t("board.card.moveStatus"),
                },
                on: {
                  change: (event) => {
                    const value = (event.target as HTMLSelectElement).value;
                    closeCardMenu();
                    moveToStatus(task, value === "none" ? null : (value as StatusId), null);
                  },
                },
              }),
            ),
            !valueColumns() && view.sections.length > 0
              ? el(
                  "label",
                  { cls: "prood-board-menu-field" },
                  el("span", { cls: "prood-label", text: t("board.card.moveSection") }),
                  el(
                    "select",
                    {
                      cls: "prood-select prood-select-compact",
                      disabled: sectionsBlocked,
                      attrs: {
                        "data-board-move-section": task.id,
                        "aria-label": t("board.card.moveSection"),
                      },
                      on: {
                        change: (event) => {
                          const value = (event.target as HTMLSelectElement).value;
                          closeCardMenu();
                          moveToSection(
                            task,
                            value === "none" ? null : (value as SectionId),
                            null,
                          );
                        },
                      },
                    },
                    el("option", {
                      val: "none",
                      text: opts.unsectioned?.name || t("sections.noSection"),
                      selected: task.sectionId === null,
                    }),
                    ...view.sections.map((sec) =>
                      el("option", {
                        val: sec.id,
                        text: sec.name,
                        selected: task.sectionId === sec.id,
                      }),
                    ),
                  ),
                )
              : null,
          )
        : null,
    );
    const closeCardMenu = bindBoardPopover(cardMenuTrigger, cardMenuPanel);
    if (valueColumns() && canChangeColumn(task)) {
      const source = view.grouping.axis === "section" || view.grouping.axis === "status"
        ? columnKey.slice(columnKey.indexOf(":") + 1) : columnKey;
      const move = el("select", {
        cls: "prood-select prood-select-compact",
        attrs: { "data-board-move-column": task.id, "aria-label": t("board.moveColumn") },
        on: { change: () => {
          const target = move.value;
          const keyboard = move.matches(":focus-visible");
          closeCardMenu();
          changeColumn(task, source, target, keyboard ? cardMenuTrigger : undefined);
        } },
      });
      cardMenuPanel.append(el("label", { cls: "prood-board-menu-field" }, t("board.moveColumn"), move));
      // Build choices on demand, not once per card per member.
      const fillDestinations = () => {
        move.replaceChildren(...Array.from(destinations, ([key, label]) =>
          el("option", { val: key, text: label, selected: key === source,
            disabled: columnMove(task, view.grouping.axis, source, key, fieldForColumn()) === "required" })));
        move.value = source;
      };
      moveMenus.set(cardMenuPanel, fillDestinations);
      cardMenuPanel.addEventListener("beforetoggle", event => {
        if ((event as ToggleEvent).newState === "open") fillDestinations();
      });
    }

    const cardEl = el(
      "article",
      {
        cls:
          opts.selectedTaskId === task.id || childMatches.some((child) => child.id === opts.selectedTaskId)
            ? "prood-board-card is-selected"
            : "prood-board-card",
        attrs: {
          "data-board-card": task.id,
          "data-completed": String(control.completed),
          "data-task-kind": task.taskKind,
          draggable:
            draggableCard(task)
              ? "true"
              : null,
        },
      },
      el(
        "div",
        { cls: "prood-board-card-head" },
        milestoneBadge(task, t),
        task.issueKey
          ? el("code", { cls: "prood-key-badge", text: task.issueKey })
          : null,
      ),
      el(
        "div",
        { cls: "prood-card-title-line" },
        check,
        el("button", {
          cls: "prood-board-card-title",
          text: task.title,
          attrs: { "data-board-open": task.id, "aria-label": t("board.card.open", { title: task.title }) },
          on: { click: () => opts.onSelectTask(task.id) },
        }),
        cardMenuTrigger,
      ),
      !control.completed && task.progress > 0
        ? renderTaskProgressBar(task.progress, "prood-board-progress")
        : null,
      approvalBadge(task, t),
      el(
        "div",
        { cls: "prood-board-card-meta" },
        el("span", {
          text: task.assigneeDisplayName ?? task.assigneeId ?? t("taskPane.unassigned"),
        }),
        task.dueOn
          ? el("span", {
              cls: isOverdueDue
                ? "prood-board-card-due prood-due-overdue"
                : "prood-board-card-due",
              text: task.dueOn,
            })
          : null,
      ),
      childMatches.length > 0
        ? el("div", { cls: "prood-board-matches" },
            el("span", { text: t("board.matchingChildren", { count: childMatches.length }) }),
            ...childMatches.map((child) => el("button", {
              cls: "prood-board-match",
              attrs: {
                "data-board-open": child.id,
                "aria-label": t("board.card.open", { title: child.title }),
                "aria-current": child.id === opts.selectedTaskId ? "true" : null,
              },
              on: { click: () => opts.onSelectTask(child.id) },
            }, completionMark(completion(child).completed, t), child.title)),
          )
        : null,
      cardMenuPanel,
    );

    if (view.activeCardFields.length > 0) {
      const members = peekProjectMembersCached(project.id)?.members;
      const cfList = el("div", {
        cls: "prood-board-card-cf-list",
        attrs: { "data-testid": "board-card-cf-list" },
      });
      for (const fid of view.activeCardFields) {
        const def = activeCustomFields.find((f) => f.id === fid);
        if (!def) continue;
        const raw = task.customFields?.[def.id];
        let display = t("board.cf.unset");
        let isUnset = false;
        if (raw === null || raw === undefined || raw === "" || (Array.isArray(raw) && raw.length === 0)) {
          isUnset = true;
        } else if (def.fieldType === "number" && typeof raw === "number") {
          display = formatCustomFieldNumber(raw, def.unit);
        } else if (def.fieldType === "boolean" && typeof raw === "boolean") {
          display = raw ? t("board.cf.boolTrue") : t("board.cf.boolFalse");
        } else if (def.fieldType === "single_select" && typeof raw === "string") {
          display = def.options.find((o) => o.id === raw)?.label ?? raw;
        } else if (def.fieldType === "multi_select" && Array.isArray(raw)) {
          display = raw
            .map((oid) => def.options.find((o) => o.id === oid)?.label ?? oid)
            .join(", ");
        } else if (def.fieldType === "user" && typeof raw === "string") {
          display = members?.find((m) => m.userId === raw)?.displayName ?? raw;
        } else {
          display = String(raw);
        }
        const badgeText = `${def.name}: ${display}`;
        const badge = el("span", {
          cls: isUnset ? "prood-board-card-cf-badge is-unset" : "prood-board-card-cf-badge",
          attrs: { title: badgeText, "data-board-cf-badge": def.id },
          text: badgeText,
        });
        if (def.fieldType === "user" && typeof raw === "string" && raw) {
          memberLabels.set(badge, { id: raw, prefix: def.name + ": " });
        }
        cfList.append(badge);
      }
      cardEl.append(cfList);
    }

    if (canWrite) {
      const meta = cardEl.querySelector<HTMLElement>(".prood-board-card-meta")!;
      const label = t("board.editMeta");
      const edit = el("button", { cls: "prood-board-edit",
        attrs: { "data-board-edit": task.id, title: label, "aria-label": label + " · " + task.title },
      }, makeSvgIcon("M3 10 11.5 1.5l3 3L6 13l-4 1zM10 3l3 3"));
      meta.prepend(edit);
      edit.onclick = () => {
        if (boardState.busy) return;
        if (opts.hasUnsavedTask?.(task.id)) return showError(t("taskPane.unsavedBlocked"));
        const assignee = el("select", { cls: "prood-select", disabled: true,
          attrs: { "aria-label": t("filter.assignee"), "data-board-assignee": task.id } });
        appendInlineAssigneeSelectOptions(assignee, [], task.assigneeId ?? "", t);
        const due = el("input", { type: "date", cls: "prood-input", val: task.dueOn ?? "",
          attrs: { "aria-label": t("taskPane.dueOn"), "data-board-due": task.id, min: task.startOn } });
        const save = el("button", { type: "submit", cls: "prood-btn-primary prood-btn-compact",
          text: t("action.save"), attrs: { "data-board-save": true } });
        const cancel = el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("action.cancel") });
        const form = el("form", { cls: "prood-board-editor" },
          el("label", {}, t("filter.assignee"), assignee), el("label", {}, t("taskPane.dueOn"), due),
          el("div", { cls: "prood-actions" }, cancel, save));
        const draggable = cardEl.draggable;
        cardEl.draggable = false;
        meta.hidden = true;
        meta.after(form);
        const close = () => {
          form.remove();
          meta.hidden = false;
          cardEl.draggable = draggable;
          edit.focus();
        };
        cancel.onclick = close;
        form.onclick = e => e.stopPropagation();
        form.onkeydown = e => {
          e.stopPropagation();
          if (e.key === "Escape" && !save.disabled && !isImeComposing(e)) { e.preventDefault(); close(); }
        };
        due.focus();
        void loadProjectMembersCached(project.id).then(members => {
          if (!form.isConnected || save.disabled) return;
          appendInlineAssigneeSelectOptions(assignee, members, task.assigneeId ?? "", t);
          assignee.disabled = false;
        });
        form.onsubmit = event => {
          event.preventDefault();
          if (boardState.busy || save.disabled) return;
          if (opts.hasUnsavedTask?.(task.id)) return showError(t("taskPane.unsavedBlocked"));
          const assigneeId = (assignee.value || null) as TaskDto["assigneeId"];
          const dueOn = due.value || null;
          if (dueOn === task.dueOn && assigneeId === task.assigneeId) return close();
          save.disabled = cancel.disabled = due.disabled = assignee.disabled = true;
          void runMutation(() => updateTask(task.id, {
            expectedVersion: task.version,
            ...(dueOn !== task.dueOn && { dueOn }),
            ...(assigneeId !== task.assigneeId && { assigneeId }),
          })).finally(() => { save.disabled = cancel.disabled = due.disabled = assignee.disabled = false; });
        };
      };
    }
    cardEl.addEventListener("click", (event) => {
      const target = event.target as Element | null;
      if (target?.closest("button, select, input, a, [data-board-card-menu-panel]")) return;
      opts.onSelectTask(task.id);
    });
    if (draggableCard(task)) {
      // A late workspace refresh can detach the source even before dragstart.
      // Keep the same board through the native drop or cancellation.
      cardEl.addEventListener("mousedown", event => {
        if (event.button === 0 && cardEl.draggable && view.boardEl) holdRender(view.boardEl, "drag");
      });
      cardEl.addEventListener("dragstart", (event) => {
        if (boardState.busy || opts.hasUnsavedTask?.(task.id)) {
          event.preventDefault();
          if (!boardState.busy) showError(t("taskPane.unsavedBlocked"));
          return;
        }
        const key = cardEl.closest<HTMLElement>("[data-board-column]")?.dataset.boardColumn;
        if (!key) return event.preventDefault();
        if (view.boardEl) holdRender(view.boardEl, "drag");
        view.drag = { task, key, row: cardEl.closest("[data-board-subgroup]"), tasks: columnTasks };
        event.dataTransfer?.setData("text/plain", task.id);
        if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
        cardEl.classList.add("is-dragging");
      });
      cardEl.addEventListener("dragend", () => {
        view.drag = null;
        cardEl.classList.remove("is-dragging");
        columnsWrap.querySelectorAll(".is-drop-target").forEach(col => col.classList.remove("is-drop-target"));
      });
    }
    return cardEl;
  }

  return card;
}

export type BoardCard = ReturnType<typeof createBoardCard>;
