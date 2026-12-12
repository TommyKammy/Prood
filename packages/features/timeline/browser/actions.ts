import type { TaskDto, TaskResponse } from "@prood/contracts";
import type { SectionId, TaskPublicId } from "@prood/domain";
import type { ScheduleViewOptions } from "./index.js";
import type { TimelineGroup } from "./rows.js";

type Result<T = unknown> = { ok: true; data: T } | { ok: false; status: number; messageKey: string };
type Mutation<T = unknown> = () => Promise<Result<T>>;
interface SectionActions {
  rename: (name: string) => Promise<Result>;
  up?: Mutation;
  down?: Mutation;
}
export interface TimelineActions {
  completion?: (task: TaskDto) => { completed: boolean; toggle: Mutation<TaskResponse> };
  copyTaskLink?: (id: TaskPublicId) => Promise<boolean>;
  sectionActions?: (id: SectionId) => SectionActions | undefined;
}

interface Item {
  key: string;
  label: string;
  run?: () => void;
}

function button(cls: string, label: string, text: string) {
  const node = document.createElement("button");
  node.type = "button";
  node.className = cls;
  node.title = label;
  node.setAttribute("aria-label", label);
  node.textContent = text;
  return node;
}

// One transient top-layer menu, outside the clipped rows and SVG hit areas.
function bindMenu(host: HTMLElement, target: HTMLElement, trigger: HTMLButtonElement,
                  title: string, items: () => Item[]) {
  target.setAttribute("aria-keyshortcuts", "Shift+F10");
  trigger.setAttribute("aria-haspopup", "menu");
  trigger.setAttribute("aria-expanded", "false");
  function open(at: HTMLElement, pointer?: MouseEvent) {
    const commands = items();
    if (!commands.length) return;
    host.querySelector(".prood-timeline-menu")?.remove();
    const menu = document.createElement("div");
    menu.popover = "auto";
    menu.className = "prood-timeline-menu";
    menu.setAttribute("role", "menu");
    menu.setAttribute("aria-label", title);
    const caption = document.createElement("div");
    caption.textContent = title;
    menu.append(caption);
    const choices: HTMLButtonElement[] = [];
    for (const item of commands) {
      const action = button("prood-popover-item", item.label, item.label);
      action.dataset.timelineAction = item.key;
      action.setAttribute("role", "menuitem");
      action.disabled = !item.run;
      action.tabIndex = -1;
      if (item.run) choices.push(action);
      action.addEventListener("click", () => {
        menu.hidePopover();
        target.focus({ preventScroll: true });
        item.run?.();
      });
      menu.append(action);
    }
    menu.addEventListener("keydown", ev => {
      ev.stopPropagation();
      if (ev.key === "Escape" || ev.key === "Tab") {
        if (ev.key === "Escape") ev.preventDefault();
        menu.hidePopover();
        at.focus({ preventScroll: true });
        return;
      }
      const i = choices.indexOf(document.activeElement as HTMLButtonElement);
      if (ev.key === "ArrowDown" || ev.key === "ArrowUp" || ev.key === "Home" || ev.key === "End") {
        ev.preventDefault();
        const offset = ev.key === "ArrowDown" ? 1 : -1;
        const next = ev.key === "Home" ? 0 : ev.key === "End" ? choices.length - 1
          : (i + offset + choices.length) % choices.length;
        choices[next]?.focus();
      }
    });
    menu.addEventListener("beforetoggle", ev => {
      if ((ev as ToggleEvent).newState === "closed") {
        trigger.setAttribute("aria-expanded", "false");
        queueMicrotask(() => menu.remove());
      }
    });
    host.append(menu);
    menu.showPopover();
    trigger.setAttribute("aria-expanded", "true");
    const rect = at.getBoundingClientRect();
    const x = pointer?.clientX ?? rect.left;
    const y = pointer?.clientY ?? rect.bottom;
    menu.style.left = Math.max(4, Math.min(x, innerWidth - menu.offsetWidth - 4)) + "px";
    menu.style.top = Math.max(4, y + menu.offsetHeight < innerHeight - 4
      ? y : (pointer?.clientY ?? rect.top) - menu.offsetHeight) + "px";
    choices[0]?.focus({ preventScroll: true });
  }
  trigger.addEventListener("click", () => open(trigger));
  const context = (ev: MouseEvent) => {
    ev.preventDefault();
    if (ev.ctrlKey && ev.button !== 2) return;
    open(target, ev.clientX || ev.clientY ? ev : undefined);
  };
  target.addEventListener("contextmenu", context);
  trigger.addEventListener("contextmenu", context);
  target.addEventListener("keydown", ev => {
    if ((ev.shiftKey && ev.key === "F10") || ev.key === "ContextMenu") {
      ev.preventDefault();
      ev.stopPropagation();
      open(target);
    }
  });
}

export function timelineActions(host: HTMLElement, options: () => ScheduleViewOptions,
                                notice: (text: string) => void) {
  const pending = new Set<string>();
  let draft: { id: SectionId; value: string; original: string; rename: SectionActions["rename"] } | undefined;
  let generation = 0;

  async function save<T>(id: string, run: Mutation<T>, apply?: (data: T) => void | Promise<void>) {
    if (pending.has(id) || !options().canWrite) return;
    const started = generation;
    pending.add(id);
    notice("");
    try {
      const result = await run();
      if (started !== generation) return;
      if (result.ok && apply) await apply(result.data);
      else {
        await options().onConflictReload?.();
        if (!result.ok && started === generation) {
          notice(options().t(result.status === 409 ? "timeline.actionConflict"
            : result.status === 403 ? "error.forbidden" : result.messageKey));
        }
      }
    } catch {
      if (started === generation) notice(options().t("auth.networkError"));
    } finally {
      if (started === generation) pending.delete(id);
    }
  }

  function bindBar(task: TaskDto, bar: HTMLElement, lane: HTMLElement, left: number, width: number) {
    const { t, completion, copyTaskLink, canWrite } = options();
    const state = completion?.(task);
    if (state) bar.classList.toggle("is-completed", state.completed);
    const label = t(state?.completed ? "list.markIncomplete" : "list.markComplete");
    const change = canWrite && state ? () => {
      bar.focus({ preventScroll: true });
      const bars = Array.from(host.querySelectorAll<HTMLElement>("[data-timeline-bar]"));
      const index = bars.indexOf(bar);
      const started = generation;
      void save(task.id, state.toggle, data => options().onTaskUpdated(data.task)).then(() => {
        // A completion filter can remove the focused bar. Do not steal focus
        // from someone who has already moved to a different control.
        if (started !== generation || !host.isConnected || document.activeElement !== document.body) return;
        const remaining = host.querySelectorAll<HTMLElement>("[data-timeline-bar]");
        const target = host.querySelector<HTMLElement>("#" + bar.id)
          ?? remaining[Math.min(index, remaining.length - 1)]
          ?? host.parentElement?.querySelector<HTMLElement>("[data-timeline-tool=filter]");
        target?.focus({ preventScroll: true });
      });
    } : undefined;
    const controls = document.createElement("div");
    controls.className = "prood-timeline-actions";
    const outside = bar.classList.contains("is-short");
    controls.style.left = (outside ? left + width : left) + "px";
    if (outside) {
      controls.classList.add("is-outside");
      controls.style.setProperty("--tl-bar-width", width + "px");
    } else controls.style.width = width + "px";
    if (change) {
      const check = button("prood-timeline-check", label, "✓");
      check.dataset.timelineComplete = task.id;
      check.tabIndex = -1;
      check.setAttribute("aria-label", label + " · " + task.title);
      check.addEventListener("click", change);
      check.addEventListener("contextmenu", ev => {
        ev.preventDefault();
        more.click();
      });
      controls.append(check);
    }
    const more = button("prood-timeline-more", t("timeline.taskActions", { name: task.title }), "…");
    more.dataset.timelineMore = task.id;
    more.tabIndex = -1;
    controls.append(more);
    lane.append(controls);
    bindMenu(host, bar, more, task.title, () => {
      const items: Item[] = [{ key: "details", label: t("timeline.details"), run: () => options().onSelectTask(task.id) }];
      if (change) items.push({ key: "complete", label, run: pending.has(task.id) ? undefined : change });
      if (copyTaskLink) items.push({ key: "copy", label: t("timeline.copyLink"), run: async () => {
        const started = generation;
        const copied = await copyTaskLink(task.id);
        if (started !== generation) return;
        if (!copied) {
          notice(t("copy.failed"));
          return;
        }
        // Copy feedback should not shift the timeline under the pointer.
        host.querySelector(".prood-timeline-copied")?.remove();
        const feedback = document.createElement("div");
        feedback.className = "prood-timeline-copied";
        feedback.setAttribute("role", "status");
        host.append(feedback);
        feedback.textContent = t("copy.copied");
        setTimeout(() => feedback.remove(), 2000);
      } });
      return items;
    });
    return controls;
  }

  function section(group: TimelineGroup, header: HTMLButtonElement) {
    const { sectionActions, canWrite, t } = options();
    const id = group.sectionId;
    if (!canWrite || !id || !sectionActions) return header;
    const wrapper = document.createElement("div");
    wrapper.className = "prood-timeline-section-tools";
    const more = button("prood-timeline-more", t("sections.actions", { name: group.label }), "…");
    more.dataset.timelineSectionMore = id;
    wrapper.append(header, more);
    function edit(current: NonNullable<typeof draft>, select: boolean) {
      const input = document.createElement("input");
      input.type = "text";
      input.className = "prood-input";
      input.maxLength = 80;
      input.dataset.timelineRename = current.id;
      input.setAttribute("aria-label", t("sections.namePlaceholder"));
      input.value = current.value;
      function finish(commit: boolean, restore = true) {
        if (draft !== current || !wrapper.isConnected) return;
        draft = undefined;
        wrapper.replaceChildren(header, more);
        if (restore) header.focus({ preventScroll: true });
        const name = current.value.trim();
        if (commit && name && name !== current.original) {
          void save(current.id, () => current.rename(name));
        }
      }
      input.addEventListener("input", () => { current.value = input.value; });
      input.addEventListener("keydown", ev => {
        ev.stopPropagation();
        if (ev.isComposing || ev.keyCode === 229) return;
        if (ev.key === "Enter" || ev.key === "Escape") {
          ev.preventDefault();
          finish(ev.key === "Enter");
        }
      });
      input.addEventListener("blur", () => queueMicrotask(() => finish(true, false)));
      wrapper.replaceChildren(input);
      if (select) input.select();
    }
    bindMenu(host, header, more, group.label, () => {
      const actions = sectionActions(id);
      if (!actions || pending.has(id)) return [];
      const { rename, up, down } = actions;
      return [
        { key: "rename", label: t("sections.rename"), run: () => {
          draft = { id, value: group.label, original: group.label, rename };
          edit(draft, true);
        } },
        { key: "up", label: t("board.card.moveUp"), run: up && (() => void save(id, up)) },
        { key: "down", label: t("board.card.moveDown"), run: down && (() => void save(id, down)) },
      ];
    });
    if (draft?.id === id) edit(draft, false);
    return wrapper;
  }

  return { bindBar, section, reset() { generation++; draft = undefined; pending.clear(); } };
}
