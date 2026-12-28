import { businessToday } from "../business-clock.js";
import { MAX_CUSTOM_FIELD_OPTIONS } from "@prood/domain";
import type { TaskDto } from "@prood/contracts";
import { el } from "../dom.js";
import { isImeComposing } from "../ime.js";
import { setTaskDates } from "./task-dates.js";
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
    (anchor.closest("[data-task-pane-custom-fields]") ?? host.element).append(dialog);
    const rect = anchor.getBoundingClientRect();
    dialog.style.setProperty("--anchor-x", rect.left + "px");
    dialog.style.setProperty("--anchor-y", (rect.bottom + 5) + "px");
    dialog.showModal();
  } };
}

export function searchPicker(host: TaskPaneSectionHost, select: HTMLSelectElement, label: string, people: boolean, anchor: HTMLElement = select) {
  const { t } = host;
  const { dialog, show, dismiss } = picker(anchor, label, host);
  const results = el("div", { id: "quick-results", cls: "prood-quick-results",
    attrs: { role: "listbox", "aria-label": label } });
  const search = el("input", { type: "search", cls: "prood-input", placeholder: t("taskPane.quick.search"),
    attrs: { autofocus: true, "aria-label": t("taskPane.quick.search"), "data-quick-search": true,
      role: "combobox", "aria-controls": results.id, "aria-expanded": "true", "aria-autocomplete": "list" } });
  const currentUser = people && host.opts.currentUserId;
  let active = -1;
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
      value: option.value, color: option.dataset.choiceColor,
      name: (currentUser && option.value === currentUser ? t("taskPane.quick.me") + " · " : "") + option.text +
        (option.dataset.email ? " (" + option.dataset.email + ")" : ""),
    })).filter(o => o.name.toLowerCase().includes(query));
    if (currentUser) options.sort((a,b) => Number(b.value === currentUser) - Number(a.value === currentUser));
    results.replaceChildren(...options.map(({ value, name, color }, i) => el("button", {
      id: "quick-choice-" + i, text: name, attrs: {
        role: "option", tabindex: -1, "aria-selected": String(select.value === value),
        "data-choice-color": color, "data-quick-choice": value,
      },
      on: { click: () => {
        dismiss();
        if (select.disabled || select.value === value || !select.isConnected ||
            !Array.from(select.options).some(o => !o.disabled && o.value === value)) return;
        select.value = value;
        select.dispatchEvent(new Event("change", { bubbles: true }));
      } },
    })));
    active = -1;
    search.removeAttribute("aria-activedescendant");
    if (!options.length) results.append(el("p", { cls: "prood-count", text: t("taskPane.quick.empty") }));
    else {
      const selected = options.findIndex(o => o.value === select.value);
      // A retired value is deliberately absent. Enter alone must not clear it.
      if (people || query) highlight(0);
      else if (selected >= 0) highlight(selected);
    }
  };
  search.addEventListener("input", render);
  search.addEventListener("keydown", event => {
    if (isImeComposing(event)) return;
    if (event.key === "Escape") {
      // Native search inputs consume the first Escape when the query is nonempty.
      event.preventDefault();
      event.stopPropagation();
      dismiss();
    } else if (event.key === "Enter") {
      event.preventDefault();
      results.querySelector<HTMLButtonElement>(".is-active")?.click();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      if (event.key === "ArrowDown") highlight(active + 1);
      else highlight(active < 0 ? -1 : active - 1);
    }
  });
  dialog.append(search, results);
  const manage = select.hasAttribute("data-task-pane-status") && host.opts.statusManagerFor?.(host.getProject());
  if (manage) {
    const action = (mode: "add" | "manage", text: string) => el("button", {
      text, attrs: { "data-status-action": mode },
      on: { click: () => { dismiss(); manage(mode, mode === "add" ? search.value.trim() : ""); } },
    });
    if (host.getProject().statuses.length < MAX_CUSTOM_FIELD_OPTIONS) {
      dialog.append(action("add", "＋ " + t("cf.addOption")));
    }
    dialog.append(action("manage", t("cf.edit")));
  }
  show();
  render();
  if (!people) return;
  // Member options may arrive while the picker is standing open.
  const observer = new MutationObserver(render);
  observer.observe(select, { childList: true });
  dialog.addEventListener("close", () => observer.disconnect(), { once: true });
}

export function enableChoiceSearch(host: TaskPaneSectionHost, select: HTMLSelectElement, label: string, people = false) {
  select.setAttribute("aria-haspopup", "dialog");
  const open = () => searchPicker(host, select, label, people);
  select.addEventListener("mousedown", event => {
    if (event.button || select.disabled) return;
    event.preventDefault();
    select.focus({ preventScroll: true });
    open();
  });
  select.addEventListener("keydown", event => {
    if (isImeComposing(event) || !["Enter", " ", "ArrowDown", "ArrowUp"].includes(event.key)) return;
    event.preventDefault();
    open();
  });
}

export function calendar(host: TaskPaneSectionHost, anchor: HTMLElement, input: HTMLInputElement,
  start?: HTMLInputElement) {
  const { t, opts } = host;
  const { dialog, show, dismiss } = picker(anchor, t(start ? "taskPane.chooseDates" : "taskPane.dueOn"), host);
  const dates = calendarShortcuts(opts.today?.() ?? businessToday());
  // Keep the first click local to the picker. Escape and backdrop dismiss
  // without sending a partial range. Subtasks remain single-date pickers.
  let from = start?.value ?? "";
  const due = input.value;
  let selectingStart = !!(from && due);
  const finish = (begin: string, end: string) => {
    dismiss();
    setTaskDates(input, end, start, begin);
  };
  const choose = (value: string) => {
    if (selectingStart) {
      from = value;
      selectEndpoint(false, value);
      return;
    }
    if (from && value < from) finish(value, from);
    else finish(from, value);
  };
  const endpoints = el("div", { cls: "prood-date-endpoints" });
  function selectEndpoint(first: boolean, date: string) {
    selectingStart = first;
    if (date.length === 10) month.setTime(Date.parse(date.slice(0, 7) + "-01T00:00:00Z"));
    render();
    endpoints.querySelector<HTMLButtonElement>("[aria-pressed=true]")?.focus({ preventScroll: true });
  }
  function endpoint(first: boolean, value: string) {
    const active = selectingStart === first;
    const label = t(first ? "taskPane.startOn" : "taskPane.dueOn");
    const clearLabel = t(first ? "taskPane.clearStart" : "taskPane.clearDue");
    return el("div", { cls: "prood-date-endpoint" },
      el("button", {
        type: "button",
        attrs: { "data-date-endpoint": first ? "start" : "due", "aria-pressed": String(active),
          "aria-label": label + " " + (value || t("taskPane.dateUnset")) },
        on: { click: () => selectEndpoint(first, value) },
      }, el("small", { text: label }), el("span", { text: value || t("taskPane.dateUnset") })),
      value ? el("button", {
        type: "button", text: "×", attrs: { "aria-label": clearLabel, title: clearLabel,
          "data-date-remove": first ? "start" : "due" },
        on: { click: () => first ? finish("", due) : finish(from, "") },
      }) : null);
  }
  const shortcuts = el("div", { cls: "prood-quick-dates" });
  for (const key of ["today", "tomorrow", "monday"] as const) {
    shortcuts.append(el("button", { text: t(key === "today" ? "filter.due.today" : `taskPane.quick.${key}`),
      attrs: { "data-quick-date": key }, on: { click: () => choose(dates[key]) } }));
  }
  const grid = el("div", { cls: "prood-quick-month" });
  const initial = (selectingStart ? from : due) || from || dates.today;
  const month = new Date((initial.length === 10 ? initial : dates.today).slice(0, 7) + "-01T00:00:00Z");
  const title = el("strong", { attrs: { "aria-live": "polite" } });
  const locale = opts.i18n.getLocale();
  const weekdays = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
  function render() {
    title.textContent = month.toLocaleDateString(locale, { month: "long", year: "numeric", timeZone: "UTC" });
    // A new start can pass the saved due date. Don't present an inverted
    // range while the user is choosing the second endpoint.
    const visibleDue = due < from ? "" : due;
    if (start) endpoints.replaceChildren(endpoint(true, from), endpoint(false, visibleDue));
    grid.replaceChildren();
    for (let i = 0; i < 7; i++) {
      grid.append(el("small", { text: weekdays.format(Date.UTC(2024, 0, i + 1)) }));
    }
    const day = new Date(month);
    for (let i = 0; i < (day.getUTCDay() + 6) % 7; i++) grid.append(el("span"));
    while (day.getUTCMonth() === month.getUTCMonth()) {
      const iso = day.toISOString().slice(0, 10);
      grid.append(el("button", { text: String(day.getUTCDate()),
        attrs: { "data-quick-day": iso, "aria-label": iso, "aria-pressed": String(visibleDue === iso || from === iso),
          "data-in-range": !!from && from < iso && iso < visibleDue,
          "aria-current": iso === dates.today ? "date" : undefined },
        on: { click: () => choose(iso) } }));
      day.setUTCDate(day.getUTCDate() + 1);
    }
  }
  const step = (delta: number) => el("button", {
    text: delta < 0 ? "‹" : "›", attrs: { "aria-label": t(delta < 0 ? "taskPane.quick.previous" : "taskPane.quick.next") },
    on: { click: () => { month.setUTCMonth(month.getUTCMonth() + delta); render(); } },
  });
  if (start) dialog.append(endpoints);
  dialog.append(shortcuts, el("div", { cls: "prood-quick-heading" }, step(-1), title, step(1)), grid,
    el("button", { text: t(start ? "taskPane.clearDates" : "taskPane.clearDue"),
      attrs: { "data-date-clear": true }, on: { click: () => finish("", "") } }));
  render();
  show();
  endpoints.querySelector<HTMLButtonElement>("[aria-pressed=true]")?.focus({ preventScroll: true });
}

export function enhanceFields(host: TaskPaneSectionHost, fields: PaneFields, task: TaskDto) {
  const { status, assignee, due } = fields;
  const statuses = Array.from(status.options).filter(option => option.value);
  if (statuses.length > 0 && statuses.length <= 3 && statuses.every(s => [...s.text].length <= 12)) {
    const group = el("div", { cls: "prood-quick-states", attrs: { role: "group", "aria-label": host.t("taskPane.status") } });
    for (const s of statuses) {
      const button = el("button", {
        text: s.text, disabled: status.disabled,
        attrs: { "data-quick-status": s.value, "data-choice-color": s.dataset.choiceColor, "aria-pressed": String(status.value === s.value) },
        on: { click: () => {
          if (status.disabled || status.value === s.value) return;
          status.value = s.value;
          status.dispatchEvent(new Event("change", { bubbles: true }));
        } },
      });
      status.addEventListener("change", () => button.setAttribute("aria-pressed", String(status.value === s.value)));
      group.append(button);
    }
    status.before(group);
    const sync = () => status.classList.toggle("is-compact", statuses.some(s => s.value === status.value));
    status.addEventListener("change", sync);
    sync();
  }
  enableChoiceSearch(host, status, host.t("taskPane.status"));
  enableChoiceSearch(host, assignee, host.t("taskPane.assignee"), true);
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
    attrs: { "data-quick-calendar": true, "aria-label": host.t("taskPane.quick.calendar"), "aria-haspopup": "dialog" },
  });
  due.before(date);
  const field = due.closest<HTMLElement>(".prood-pane-date");
  if (!field) return;
  // Pointer users open the same picker from the entire field. Keep native
  // date segments available to keyboard users and leave the clear button alone.
  field.addEventListener("mousedown", e => {
    if (e.target === due && e.button === 0) e.preventDefault();
  });
  field.addEventListener("click", e => {
    if (due.disabled || (e.target instanceof Element && e.target.closest("[data-task-pane-clear-due]"))) return;
    e.preventDefault();
    calendar(host, date, due, fields.start);
  });
}
