import type { TaskDto } from "@prood/contracts";
import { el } from "../dom.js";
import type { PaneFields } from "./state.js";
import type { TaskPaneSectionHost } from "./types.js";

export type QuickKey = "statusId" | "assigneeId" | "dueOn";

export function calendarShortcuts(today: string) {
  const date = new Date(today + "T00:00:00Z");
  const add = (days: number) => new Date(date.getTime() + days * 86400000).toISOString().slice(0, 10);
  return { today, tomorrow: add(1), monday: add(7 - ((date.getUTCDay() + 6) % 7)) };
}

function picker(anchor: HTMLElement, label: string, host: TaskPaneSectionHost) {
  const dialog = el("dialog", {
    cls: "prood-quick-picker", attrs: { "aria-label": label, "data-quick-picker": true },
  });
  const dismiss = () => {
    dialog.close();
    dialog.remove();
    anchor.focus({ preventScroll: true });
  };
  dialog.append(el("div", { cls: "prood-quick-heading" },
    el("strong", { text: label }),
    el("button", { cls: "prood-icon-btn", text: "×", attrs: { "aria-label": host.t("action.close") },
      on: { click: dismiss } }),
  ));
  dialog.addEventListener("cancel", event => { event.preventDefault(); dismiss(); });
  dialog.addEventListener("click", event => {
    if (event.target !== dialog) return;
    const rect = dialog.getBoundingClientRect();
    if (event.clientX < rect.left || event.clientX > rect.right ||
        event.clientY < rect.top || event.clientY > rect.bottom) dismiss();
  });
  return { dialog, dismiss, show: () => {
    host.element.append(dialog);
    const rect = anchor.getBoundingClientRect();
    dialog.style.setProperty("--anchor-x", rect.left + "px");
    dialog.style.setProperty("--anchor-y", (rect.bottom + 5) + "px");
    dialog.showModal();
  } };
}

function searchPicker(host: TaskPaneSectionHost, select: HTMLSelectElement, label: string, people: boolean) {
  const { t } = host;
  const { dialog, show, dismiss } = picker(select, label, host);
  const search = el("input", { type: "search", cls: "prood-input", placeholder: t("taskPane.quick.search"),
    attrs: { autofocus: true, "aria-label": t("taskPane.quick.search"), "data-quick-search": true } });
  const results = el("div", { cls: "prood-quick-results" });
  const currentUser = people && host.opts.currentUserId;
  let active = 0;
  const highlight = (index: number) => {
    const options = [...results.querySelectorAll("button")];
    if (!options.length) return;
    active = (index + options.length) % options.length;
    options.forEach((node, i) => node.classList.toggle("is-active", i === active));
    const item = options[active]!;
    search.setAttribute("aria-activedescendant", item.id);
    item.scrollIntoView({ block: "nearest" });
  };
  const render = () => {
    const query = search.value.trim().toLowerCase();
    const options = [...select.options].filter(option => !option.disabled).map(option => ({
      value: option.value,
      name: (currentUser && option.value === currentUser ? t("taskPane.quick.me") + " · " : "") + option.text +
        (option.dataset.email ? " (" + option.dataset.email + ")" : ""),
    })).filter(o => o.name.toLowerCase().includes(query));
    if (currentUser) options.sort((a,b) => Number(b.value === currentUser) - Number(a.value === currentUser));
    results.replaceChildren(...options.map(({ value, name }, i) => el("button", {
      id: "quick-choice-" + i, text: name, attrs: {
        "data-quick-choice": value, "aria-pressed": String(select.value === value),
      },
      on: { click: () => {
        dismiss();
        if (select.disabled || select.value === value || !select.isConnected) return;
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      } },
    })));
    search.removeAttribute("aria-activedescendant");
    if (!options.length) results.append(el("p", { cls: "prood-count", text: t("taskPane.quick.empty") }));
    else highlight(0);
  };
  search.addEventListener("input", render);
  search.addEventListener("keydown", event => {
    if (event.isComposing) return;
    if (event.key === "Enter") {
      event.preventDefault();
      results.querySelector<HTMLButtonElement>(".is-active")?.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      highlight(active + (event.key === "ArrowDown" ? 1 : -1));
    }
  });
  dialog.append(search, results);
  show();
  render();
  // Member options may arrive while the picker is standing open.
  const observer = new MutationObserver(render);
  observer.observe(select, { childList: true });
  dialog.addEventListener("close", () => observer.disconnect(), { once: true });
}

function enableSearch(host: TaskPaneSectionHost, select: HTMLSelectElement, people: boolean) {
  const open = () => searchPicker(host, select, host.t(people ? "taskPane.assignee" : "taskPane.status"), people);
  select.addEventListener("mousedown", event => {
    if (event.button || select.disabled) return;
    event.preventDefault();
    select.focus({ preventScroll: true });
    open();
  });
  select.addEventListener("keydown", event => {
    if (event.isComposing || !["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    open();
  });
}

function calendar(host: TaskPaneSectionHost, anchor: HTMLElement, input: HTMLInputElement) {
  const { t, opts } = host;
  const { dialog, show, dismiss } = picker(anchor, t("taskPane.dueOn"), host);
  const dates = calendarShortcuts(opts.today?.() ?? new Date().toISOString().slice(0, 10));
  const choose = (value: string) => {
    dismiss();
    if (!input.isConnected || input.disabled || value === input.value) return;
    input.value = value;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  };
  const shortcuts = el("div", { cls: "prood-quick-dates" });
  for (const key of ["today", "tomorrow", "monday"] as const) {
    shortcuts.append(el("button", { text: t(key === "today" ? "filter.due.today" : `taskPane.quick.${key}`),
      attrs: { "data-quick-date": key }, on: { click: () => choose(dates[key]) } }));
  }
  const grid = el("div", { cls: "prood-quick-month" });
  const month = new Date((input.value || dates.today).slice(0,7) + "-01T00:00:00Z");
  const title = el("strong", { attrs: { "aria-live": "polite" } });
  const locale = opts.i18n.getLocale();
  const weekdays = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  function render() {
    title.textContent = month.toLocaleDateString(locale, { month: "long", year: "numeric", timeZone: "UTC" });
    grid.replaceChildren();
    for (let i = 0; i < 7; i++) {
      grid.append(el("small", { text: weekdays.format(Date.UTC(2024, 0, i + 1)) }));
    }
    const day = new Date(month);
    for (let i = 0; i < (day.getUTCDay() + 6) % 7; i++) grid.append(el("span"));
    while (day.getUTCMonth() === month.getUTCMonth()) {
      const iso = day.toISOString().slice(0, 10);
      grid.append(el("button", { text: String(day.getUTCDate()),
        attrs: { "data-quick-day": iso, "aria-label": iso, "aria-pressed": String(input.value === iso),
          "aria-current": iso === dates.today ? "date" : undefined },
        on: { click: () => choose(iso) } }));
      day.setUTCDate(day.getUTCDate() + 1);
    }
  }
  const step = (delta: number) => el("button", {
    text: delta < 0 ? "‹" : "›", attrs: { "aria-label": t(delta < 0 ? "taskPane.quick.previous" : "taskPane.quick.next") },
    on: { click: () => { month.setUTCMonth(month.getUTCMonth() + delta); render(); } },
  });
  dialog.append(shortcuts, el("div", { cls: "prood-quick-heading" }, step(-1), title, step(1)), grid,
    el("button", { text: t("taskPane.clearDue"), on: { click: () => choose("") } }));
  render();
  show();
}

export function enhanceFields(host: TaskPaneSectionHost, fields: PaneFields, task: TaskDto) {
  const { status, assignee, due } = fields;
  const statuses = [...host.getProject().statuses].sort((a, b) => a.position - b.position);
  const open = statuses.filter(s => s.category !== "done");
  if (open.length > 0 && open.length <= 3 && open.every(s => [...s.name].length <= 12)) {
    const group = el("div", { cls: "prood-quick-states", attrs: { role: "group", "aria-label": host.t("taskPane.status") } });
    for (const s of open) {
      const button = el("button", {
        text: s.name, disabled: status.disabled,
        attrs: { "data-quick-status": s.id, "data-category": s.category, "aria-pressed": String(status.value === s.id) },
        on: { click: () => {
          if (status.disabled || status.value === s.id) return;
          status.value = s.id;
          status.dispatchEvent(new Event("change", { bubbles: true }));
        } },
      });
      status.addEventListener("change", () => button.setAttribute("aria-pressed", String(status.value === s.id)));
      group.append(button);
    }
    status.before(group);
    const sync = () => status.classList.toggle("is-compact", open.some(s => s.id === status.value));
    status.addEventListener("change", sync);
    sync();
  }
  enableSearch(host, status, false);
  enableSearch(host, assignee, true);
  const avatar = el("button", { cls: "prood-quick-avatar", disabled: assignee.disabled,
    attrs: { "data-quick-person": true, "aria-label": host.t("taskPane.assignee") },
    on: { click: () => searchPicker(host, assignee, host.t("taskPane.assignee"), true) } });
  const syncAvatar = () => {
    avatar.textContent = assignee.value ? [...(assignee.selectedOptions[0]?.text ?? task.assigneeDisplayName ?? "")][0] ?? "?" : "＋";
  };
  syncAvatar();
  assignee.addEventListener("change", syncAvatar);
  assignee.addEventListener("optionsready", syncAvatar);
  assignee.before(avatar);
  const date = el("button", { cls: "prood-quick-calendar", disabled: due.disabled,
    attrs: { "data-quick-calendar": true, "aria-label": host.t("taskPane.quick.calendar") },
    on: { click: () => calendar(host, date, due) } });
  due.before(date);
}
