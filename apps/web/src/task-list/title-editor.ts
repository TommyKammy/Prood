import { el } from "../dom.js";
import { isImeComposing } from "../ime.js";
import type { EditContext } from "./inline-edit.js";
import { holdRender } from "../render-session.js";
import { updateTask } from "../task-api.js";
import { clearEditModes, isListStateCurrent } from "./state.js";

// Browser hit testing follows the rendered glyphs, including mixed-width text and emoji.
function titleCaret(event: MouseEvent): number | undefined {
  if (!event.detail) return undefined; // Keyboard activation selects the whole title.
  const button = event.currentTarget as HTMLButtonElement;
  const { clientX: x, clientY: y } = event;
  const pos = document.caretPositionFromPoint?.(x, y);
  if (pos && pos.offsetNode === button.firstChild) return pos.offset;
  const range = document.caretRangeFromPoint?.(x, y);
  if (range && range.startContainer === button.firstChild) return range.startOffset;
  return x < button.getBoundingClientRect().left + button.offsetWidth / 2 ? 0 : button.textContent?.length;
}

export function renderTitleEditor(context: EditContext) {
  const { opts, task, state, canWrite, effectivelyCompleted, t, runMutation, resolveTaskVersion, cancelCellEdit } = context;
  let currentTitle = state.pendingTitles.get(task.id)?.title ?? task.title;
  const titleText = el("span", {
    cls: effectivelyCompleted
      ? "prood-task-title is-completed prood-row-title-completed"
      : "prood-task-title",
  });
  function showTitle() {
    titleText.title = currentTitle;
    const openOrEditLabel = opts.onSelectTask
      ? t("aria.taskRow", { title: currentTitle })
      : currentTitle;
    const cancelPendingOpen = () => {
      if (state.pendingOpenTimer !== null) {
        clearTimeout(state.pendingOpenTimer);
        state.pendingOpenTimer = null;
      }
    };
    const startEdit = (caret?: number) => {
      state.lastTitleClick = null;
      cancelPendingOpen();
      if (!canWrite) return;
      clearEditModes(state);
      state.editingTitleTaskId = task.id;
      editTitle(caret);
    };
    titleText.replaceChildren(
      canWrite || opts.onSelectTask
        ? el("button", {
            type: "button",
            cls: "prood-list-edit-value",
            text: currentTitle,
            attrs: {
              "data-inline-edit-title": task.id,
              "aria-label": openOrEditLabel,
              title: currentTitle,
            },
            on: {
              pointerdown: (event) => {
                const pointer = event as PointerEvent;
                if (!pointer.isPrimary || pointer.button !== 0) return;
                const viewport = titleText.closest<HTMLElement>("[data-list-scroll]");
                if (viewport) holdRender(viewport, "press");
              },
              click: (event) => {
                const mouse = event as MouseEvent;
                if (!opts.onSelectTask) return;
                if (!canWrite || mouse.detail === 0) {
                  state.lastTitleClick = null;
                  cancelPendingOpen();
                  opts.onSelectTask(task.id);
                  return;
                }
                if (mouse.detail >= 2) {
                  state.lastTitleClick = null;
                  cancelPendingOpen();
                  return;
                }
                const now = Date.now();
                if (
                  state.lastTitleClick &&
                  state.lastTitleClick.taskId === task.id &&
                  now - state.lastTitleClick.at <= 500
                ) {
                  startEdit(titleCaret(mouse));
                  return;
                }
                cancelPendingOpen();
                state.lastTitleClick = { taskId: task.id, at: now };
                state.pendingOpenTimer = setTimeout(() => {
                  state.pendingOpenTimer = null;
                  state.openLatestTitle?.(task.id, opts);
                }, 220);
              },
              dblclick: (event) => {
                if (!canWrite) return;
                event.stopPropagation();
                if (state.editingTitleTaskId === task.id) return;
                const caret = titleCaret(event as MouseEvent);
                startEdit(caret);
              },
              "prood-edit-title": () => startEdit(),
            },
          })
        : currentTitle,
    );
  }
  function editTitle(caret?: number) {
    const input = el("input", {
      type: "text",
      cls: "prood-input prood-inline-title-input",
      val: state.titleDrafts.get(task.id) ?? currentTitle,
      attrs: { "data-inline-title-input": task.id, "aria-label": t("list.editTitle") },
      on: {
        input: () => state.titleDrafts.set(task.id, input.value),
        blur: (event) => {
          // A shell refresh can detach the focused input. Its replacement owns the draft.
          if ((event as FocusEvent).relatedTarget) finish(false);
          else queueMicrotask(() => { if (input.isConnected) finish(false); });
        },
        keydown: (raw) => {
          const event = raw as KeyboardEvent;
          if (isImeComposing(event)) return;
          if (event.key === "Escape") cancelCellEdit(event, "title");
          if (event.key === "Enter") {
            event.preventDefault();
            if (input.value.trim()) finish(true);
          }
        },
      },
    });
    function finish(restoreFocus: boolean) {
      if (state.editingTitleTaskId !== task.id || !isListStateCurrent(state)) return;
      const title = input.value.trim() || currentTitle;
      clearEditModes(state);
      // Keep the neighboring cell mounted between pointer-down and click.
      const changed = title !== currentTitle;
      currentTitle = title;
      showTitle();
      if (restoreFocus) titleText.querySelector("button")?.focus();
      if (!changed) return;
      const submission = { title };
      state.pendingTitles.set(task.id, submission);
      void runMutation(async () => {
        const result = await updateTask(task.id, { title, expectedVersion: resolveTaskVersion(task) });
        if (!isListStateCurrent(state)) return result;
        if (state.pendingTitles.get(task.id) === submission) {
          state.pendingTitles.delete(task.id);
          if (!result.ok && !state.titleDrafts.has(task.id)) {
            state.titleDrafts.set(task.id, title);
            if (restoreFocus && document.activeElement?.getAttribute("data-inline-edit-title") === task.id) {
              state.editingTitleTaskId = task.id;
            }
          }
        }
        if (result.ok) {
          if (opts.onListTaskSaved) opts.onListTaskSaved(result.data.task);
          else opts.onRefresh?.();
        }
        return result;
      }, false);
    }
    const selectTitle = !state.titleDrafts.has(task.id);
    queueMicrotask(() => {
      if (!input.isConnected) return;
      input.focus({ preventScroll: true });
      if (caret !== undefined) input.setSelectionRange(caret, caret);
      else if (selectTitle) input.select();
    });
    titleText.replaceChildren(input);
  }
  if (canWrite && state.editingTitleTaskId === task.id) editTitle();
  else showTitle();
  return titleText;
}
