import type { ProjectTabLayout } from "@prood/domain";
import type { ProjectViewTabDto } from "@prood/contracts";
import type { ProjectViewTabsOptions as Options } from "./project-view-tabs.js";
import { el } from "./dom.js";
import { bindPointerGesture } from "./pointer-gesture.js";
import { holdRender } from "./render-session.js";

type Row = { key: string; name: string; tab: ProjectViewTabDto | undefined; select: () => void };

export function moveTab(layout: ProjectTabLayout, key: string, target: string, after: boolean) {
  if (key === target || !layout.order.includes(key) || !layout.order.includes(target)) return layout;
  const order = layout.order.filter(k => k !== key);
  order.splice(order.indexOf(target) + Number(after), 0, key);
  return order.every((k, i) => layout.order[i] === k) ? layout : { ...layout, order };
}

export function toggleTab(layout: ProjectTabLayout, key: string) {
  if (layout.hidden.includes(key)) return { ...layout, hidden: layout.hidden.filter(k => k !== key) };
  if (layout.hidden.length + 1 >= layout.order.length) return layout;
  const hidden = [...layout.hidden, key];
  const defaultKey = (layout.defaultKey ?? "list") === key
    ? layout.order.find(k => !hidden.includes(k))! : layout.defaultKey;
  return { ...layout, hidden, defaultKey };
}

// Reordering or toggling another tab must preserve inheritance. Only an
// explicit selection or hiding the effective default creates a new override.
function personalEdit(opts: Options, current: ProjectTabLayout, next: ProjectTabLayout) {
  if (next.defaultKey !== current.defaultKey) return next;
  return { ...next, defaultKey: opts.settings?.personal?.defaultKey ?? null };
}

function popover(bar: HTMLElement, label: string, trigger: HTMLButtonElement) {
  const menu = el("div", { cls: "prood-tab-menu", attrs: { popover: "auto", role: "group", "aria-label": label } });
  trigger.setAttribute("aria-expanded", "false");
  let release: (() => void) | undefined;
  const close = () => {
    if (typeof menu.hidePopover === "function" && menu.matches(":popover-open")) menu.hidePopover();
  };
  const open = () => {
    if (menu.matches(":popover-open")) { close(); return; }
    const rect = trigger.getBoundingClientRect();
    menu.showPopover();
    release = holdRender(bar, "menu");
    menu.style.left = Math.max(8, Math.min(rect.left, innerWidth - menu.offsetWidth - 8)) + "px";
    menu.style.top = Math.max(8, Math.min(rect.bottom + 4, innerHeight - menu.offsetHeight - 8)) + "px";
    trigger.setAttribute("aria-expanded", "true");
    menu.querySelector<HTMLButtonElement>("button:enabled")?.focus({ preventScroll: true });
  };
  // Light dismissal can close the popover before the trigger's click.
  let dismissing = false;
  trigger.onpointerdown = () => { dismissing = menu.matches(":popover-open"); };
  trigger.onclick = e => {
    if (dismissing && e.detail) close();
    else open();
    dismissing = false;
  };
  menu.addEventListener("beforetoggle", event => {
    if ((event as ToggleEvent).newState !== "closed") return;
    release?.();
    trigger.setAttribute("aria-expanded", "false");
  });
  menu.addEventListener("focusout", e => {
    if (e.relatedTarget instanceof Node && !menu.contains(e.relatedTarget)) close();
  });
  menu.onkeydown = e => {
    if (e.isComposing) return;
    const buttons = Array.from(menu.querySelectorAll<HTMLButtonElement>("button:enabled"));
    const i = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (e.key === "Escape") { close(); trigger.focus(); }
    else if (e.key === "ArrowDown") buttons[(i+1) % buttons.length]?.focus();
    else if (e.key === "ArrowUp") buttons.at(i-1)?.focus();
    else if (e.key === "Home") buttons[0]?.focus();
    else if (e.key === "End") buttons.at(-1)?.focus();
    else return;
    e.preventDefault();
    e.stopPropagation();
  };
  const action = (attr: string, key: string, text: string, run: () => void, disabled = false) =>
    el("button", { cls: "prood-popover-item", text, disabled, attrs: { [attr]: key },
      on: { click: () => { close(); run(); } } });
  return { menu, open, action };
}

export function attachTabControls(opts: Options, layout: ProjectTabLayout, row: Row,
  wrapper: HTMLElement, button: HTMLButtonElement, list: HTMLElement, bar: HTMLElement) {
  const { key, tab, name } = row;
  const { t } = opts.i18n;
  const personal = opts.settings && opts.onSaveLayout;
  const visible = layout.order.filter(k => !layout.hidden.includes(k));
  const index = visible.indexOf(key);
  const busy = (opts.submitting && !opts.savingPersonal) || opts.loading;
  const save = (next: ProjectTabLayout, explicit = false) => {
    if (personal && !busy && next !== layout) personal({
      scope: "personal", layout: explicit ? next : personalEdit(opts, layout, next),
    }, key);
  };
  const step = (delta: -1 | 1) => {
    const target = visible[index + delta];
    if (personal && target) save(moveTab(layout, key, target, delta === 1));
    else if (!personal && tab) opts.onMove(tab, delta);
  };
  const title = name + " · " + t("viewTabs.options");
  const trigger = el("button", { cls: "prood-tab-options", text: "⌄",
    attrs: { "aria-label": title, title, "data-tab-options": key } });
  const { menu, open, action } = popover(bar, title, trigger);
  if (tab && opts.canManage) menu.setAttribute("data-view-tab-actions", tab.id);
  if (personal) menu.append(el("small", { text: t("viewTabs.personal") }));
  if (personal || (tab && opts.canManage)) {
    const mark = opts.canManage ? "data-default-view-tab" : "data-tab-personal-default";
    menu.append(
      action("data-move-view-tab-left", key, t("viewTabs.moveLeft"), () => step(-1), busy || index <= 0),
      action("data-move-view-tab-right", key, t("viewTabs.moveRight"), () => step(1), busy || index < 0 || index === visible.length - 1),
      action(mark, key, t("viewTabs.makeDefault"), () => {
        if (personal) save({ ...layout, defaultKey: key }, true);
        else if (tab) opts.onMakeDefault(tab);
      }, busy || index < 0 || key === (personal ? opts.settings?.personal?.defaultKey : layout.defaultKey)),
    );
  }
  if (personal) {
    menu.append(action("data-tab-hide", key, t(index < 0 ? "viewTabs.show" : "viewTabs.hide"),
      () => save(toggleTab(layout, key)), busy || (visible.length === 1 && index >= 0)));
  }
  if (opts.canManage && tab) {
    menu.append(el("hr"), el("small", { text: t("viewTabs.everyone") }),
      action("data-rename-view-tab", key, t("viewTabs.rename"), () => opts.onStartRename(tab), busy || opts.submitting),
      action("data-delete-view-tab", key, t("viewTabs.delete"), () => opts.onDelete(tab), busy || opts.submitting));
  }
  if (menu.childElementCount) {
    wrapper.append(trigger, menu);
    wrapper.oncontextmenu = e => { e.preventDefault(); open(); };
  }
  button.onkeydown = e => {
    if (e.isComposing) return;
    const tabs = Array.from(list.querySelectorAll<HTMLButtonElement>('[role="tab"]'));
    const i = tabs.indexOf(button);
    const delta = e.key === "ArrowLeft" ? -1 : e.key === "ArrowRight" ? 1 : 0;
    if (delta && e.altKey && personal) step(delta);
    else if (delta) tabs[(i + delta + tabs.length) % tabs.length]?.focus();
    else if (e.key === "Home") tabs[0]?.focus();
    else if (e.key === "End") tabs.at(-1)?.focus();
    else if ((e.key === "ArrowDown" || (e.key === "F10" && e.shiftKey)) && menu.childElementCount) open();
    else return;
    e.preventDefault(); e.stopPropagation();
  };
  if (!personal || busy || index < 0) return;
  button.setAttribute("aria-keyshortcuts", "Alt+ArrowLeft Alt+ArrowRight");
  // Leave swipes on the label to native scrolling. Touch users can drag
  // the adjacent options grip, or use the move actions in its menu.
  const startDrag = () => {
    wrapper.classList.add("is-tab-moving");
    let target: HTMLElement | undefined;
    let after = false;
    let frame = 0;
    function clear() {
      cancelAnimationFrame(frame);
      target?.removeAttribute("data-insert");
      target = undefined;
    }
    function paint(e: PointerEvent, scroll: boolean) {
      clear();
      const r = list.getBoundingClientRect();
      if (e.clientY < r.top || e.clientY > r.bottom || e.clientX < r.left || e.clientX > r.right) return;
      const item = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-tab-key]");
      if (item && item !== wrapper && list.contains(item) && visible.includes(item.dataset.tabKey!)) {
        target = item;
        const rect = item.getBoundingClientRect();
        after = e.clientX >= rect.left + rect.width / 2;
        item.dataset.insert = after ? "after" : "before";
      }
      const old = list.scrollLeft;
      if (scroll) list.scrollLeft += e.clientX > r.right - 22 ? 10 : e.clientX < r.left + 22 ? -10 : 0;
      if (old !== list.scrollLeft) frame = requestAnimationFrame(() => paint(e, true));
    }
    let last: PointerEvent;
    return {
      update(e: PointerEvent) { last = e; paint(e, true); },
      finish(commit: boolean) {
        wrapper.classList.remove("is-tab-moving");
        if (commit) paint(last, false);
        const dest = target?.dataset.tabKey;
        clear();
        if (commit && dest) save(moveTab(layout, key, dest, after));
      },
    };
  };
  bindPointerGesture(button, false, 5, startDrag, "non-touch");
  bindPointerGesture(trigger, false, 10, startDrag, "touch");
  trigger.setAttribute("data-tab-grip", "");
}

export interface TabOverflowHandle {
  trigger: HTMLButtonElement;
  setOverflow(clippedKeys: readonly string[]): void;
}

export function tabOverflow(
  opts: Options,
  layout: ProjectTabLayout,
  rows: Row[],
  bar: HTMLElement,
): TabOverflowHandle {
  const { t } = opts.i18n;
  const title = t("viewTabs.manage");
  const fullLabel = el("span", { cls: "prood-tab-more-full", text: "•••" });
  const compactLabel = el("span", { cls: "prood-tab-more-compact", text: "•••" });
  const trigger = el(
    "button",
    {
      type: "button",
      cls: "prood-tab-tool",
      attrs: { "data-views-more": true, "aria-label": title, title },
    },
    fullLabel,
    compactLabel,
  );
  const { menu, action } = popover(bar, title, trigger);
  menu.classList.add("prood-tab-overflow");
  const { settings, onSaveLayout: save } = opts;
  const busy = opts.loading || opts.submitting;
  const header = el("small", { text: title });
  menu.append(header);
  const choiceEls = new Map<string, HTMLElement>();
  for (const { key, name, select } of rows) {
    const hidden = layout.hidden.includes(key);
    const item = el("div", {
      cls: "prood-tab-choice",
      attrs: { "data-tab-choice-key": key },
    });
    const link = action("data-tab-open", key, name, select);
    link.title = name;
    if (hidden) link.classList.add("is-hidden-tab");
    if (key === (opts.activeCustomTabId ?? opts.activeView)) link.setAttribute("aria-current", "true");
    item.append(link);
    if (save && settings) {
      const cannotHide = !hidden && layout.hidden.length + 1 === rows.length;
      const toggle = action("data-tab-toggle", key, hidden ? "○" : "✓",
        () => save({ scope: "personal", layout: personalEdit(opts, layout, toggleTab(layout, key)) }),
        opts.loading || (opts.submitting && !opts.savingPersonal) || cannotHide);
      toggle.title = t(hidden ? "viewTabs.show" : "viewTabs.hide") + " · " + name;
      toggle.setAttribute("aria-label", toggle.title);
      toggle.setAttribute("aria-pressed", String(!hidden));
      item.append(toggle);
    }
    choiceEls.set(key, item);
    menu.append(item);
  }
  if (save && settings) {
    menu.append(el("hr"), el("small", { text: t("viewTabs.personal") }));
    if (settings.personal?.defaultKey) {
      menu.append(action("data-tab-inherit", "", t("viewTabs.inheritDefault"),
        () => save({ scope: "personal", layout: { ...layout, defaultKey: null } }), busy));
    }
    if (opts.undo && !opts.undoShared) menu.append(action("data-tab-undo", "", t("viewTabs.undo"), opts.undo, busy));
    menu.append(action("data-tab-reset", "", t("viewTabs.reset"), () => save({ scope: "personal", layout: null }), busy || !settings.personal));
    if (opts.canManage) {
      menu.append(el("hr"), el("small", { text: t("viewTabs.everyone") }));
      if (opts.undo && opts.undoShared) menu.append(action("data-tab-undo", "", t("viewTabs.undoShared"), () => {
        if (window.confirm(t("viewTabs.undoSharedConfirm"))) opts.undo?.();
      }, busy));
      menu.append(action("data-tab-publish", "", t("viewTabs.publish"), () => {
          if (window.confirm(t("viewTabs.publishConfirm"))) save({ scope: "shared", layout });
        }, busy || !settings.personal),
        action("data-tab-reset-shared", "", t("viewTabs.resetShared"), () => {
          if (window.confirm(t("viewTabs.resetConfirm"))) save({ scope: "shared", layout: null });
        }, busy || !settings.shared));
    }
  }
  bar.append(menu);
  const setOverflow = (clippedKeys: readonly string[]) => {
    const count = clippedKeys.length;
    const clippedSet = new Set(clippedKeys);
    if (count > 0) {
      const fullText = `${t("viewTabs.moreCount", { count })} ▾`;
      const compactText = `${t("viewTabs.moreCountCompact", { count })} ▾`;
      trigger.classList.add("is-has-overflow");
      trigger.setAttribute("data-overflow-count", String(count));
      trigger.setAttribute("aria-label", `${t("viewTabs.moreCount", { count })} · ${title}`);
      fullLabel.textContent = fullText;
      compactLabel.textContent = compactText;
      header.textContent = `${t("viewTabs.offscreen")} (${count})`;
    } else {
      trigger.classList.remove("is-has-overflow");
      trigger.removeAttribute("data-overflow-count");
      trigger.setAttribute("aria-label", title);
      fullLabel.textContent = "•••";
      compactLabel.textContent = "•••";
      header.textContent = title;
    }
    for (const [key, item] of choiceEls) {
      item.classList.toggle("is-offscreen-tab", clippedSet.has(key));
    }
  };
  return { trigger, setOverflow };
}
