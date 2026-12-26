import { type BoardInitial } from "../workspace/board-columns.js";
import { type SectionId, type StatusId } from "@prood/domain";
import { createTask } from "../api.js";
import { el } from "../dom.js";
import { type BoardContext } from "./context.js";
import { type BoardActions } from "./actions.js";

export function createQuickAdd(ctx: BoardContext, actions: BoardActions) {
  const { opts, project, t, boardState, isCurrentBoardProject, quickDrafts, viewKey } = ctx;
  const { runMutation } = actions;

  function quickAddForm(
    columnKey: string,
    statusId: StatusId | null | undefined,
    sectionId: SectionId | null | undefined,
    initial?: BoardInitial,
  ): HTMLElement {
    const draftKey = JSON.stringify([viewKey, columnKey]);
    const input = el("input", {
      type: "text",
      val: quickDrafts.get(draftKey)?.value ?? "",
      cls: "prood-input prood-input-compact",
      attrs: {
        placeholder: t("sections.quickAddPlaceholder"),
        "aria-label": t("sections.quickAddPlaceholder"),
        "data-board-quick-add-input": columnKey,
      },
      on: {
        input: () => quickDrafts.set(draftKey, { value: input.value }),
      },
    });
    return el(
      "form",
      {
        cls: "prood-board-quick-add",
        attrs: { "data-board-quick-add": columnKey },
        on: {
          submit: (event) => {
            event.preventDefault();
            const title = input.value.trim();
            if (!title || boardState.busy) return;
            // Identity distinguishes a fresh draft even when its text is identical.
            const submitted = { value: input.value };
            quickDrafts.set(draftKey, submitted);
            const clearSubmitted = () => {
              if (!isCurrentBoardProject() || quickDrafts.get(draftKey) !== submitted) return;
              quickDrafts.delete(draftKey);
              const live = boardState.latestBoardElement;
              if (live?.dataset.boardView !== viewKey) return;
              for (const mounted of live.querySelectorAll<HTMLInputElement>("[data-board-quick-add-input]")) {
                if (mounted.dataset.boardQuickAddInput === columnKey) mounted.value = "";
              }
            };
            if (opts.onQuickAddTask) {
              boardState.busy = true;
              void Promise.resolve(opts.onQuickAddTask(title, statusId, sectionId, initial))
                .then((created) => {
                  if (created !== false) clearSubmitted();
                })
                .finally(() => {
                  if (isCurrentBoardProject()) {
                    boardState.busy = false;
                  }
                });
              return;
            }
            void runMutation(
              async () => {
                const res = await createTask(project.id, {
                  title,
                  ...initial,
                  ...(statusId !== undefined ? { statusId } : {}),
                  ...(sectionId !== undefined ? { sectionId } : {}),
                });
                if (res.ok) clearSubmitted();
                return res;
              },
            );
          },
        },
      },
      input,
      el("button", {
        type: "submit",
        cls: "prood-btn-secondary prood-btn-compact",
        text: t("sections.quickAddSubmit"),
      }),
    );
  }

  return quickAddForm;
}

export type QuickAdd = ReturnType<typeof createQuickAdd>;
