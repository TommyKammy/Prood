import type { CustomFieldDefinitionDto as Field, TaskDto, ProjectMemberDto } from "@prood/contracts";
import type { CustomFieldValue as Value } from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";
import { isImeComposing } from "../ime.js";
import { getTask, loadProjectMembersCached, peekProjectMembersCached, setTaskCustomFieldValues } from "../task-api.js";
import { isListStateCurrent, type ListViewLocalState, type RunListMutation, type TaskListViewOptions } from "./state.js";

export interface CellDraft {
  base: number;
  definition: number;
  original: Value | null;
  value: Value | null;
  saving?: boolean;
  saved?: number;
  error?: string;
  conflict?: boolean;
  latest?: Value | null;
  reviewVersion?: number;
  reviewing?: boolean;
  save?: () => Promise<boolean>;
}

function display(def: Field, value: Value | null, t: I18nInstance["t"]) {
  const wrap = el("span", { cls: "prood-cf-display" });
  if (value === null) {
    wrap.textContent = "—";
    wrap.classList.add("is-empty");
  } else if (def.fieldType === "single_select" || def.fieldType === "multi_select") {
    for (const id of Array.isArray(value) ? value : [value]) {
      const item = def.options.find(o => o.id === id);
      if (item) wrap.append(el("span", { cls: "prood-cf-tag", text: item.label,
        attrs: { "data-cf-color": item.color, title: item.label + (item.archived ? " · " + t("cf.archive") : "") } }));
    }
  } else if (def.fieldType === "boolean") {
    wrap.textContent = (value ? "☑ " : "☐ ") + t(value ? "taskPane.customFields.boolTrue" : "taskPane.customFields.boolFalse");
  } else if (def.fieldType === "user") {
    const render = (members: readonly ProjectMemberDto[]) => {
      wrap.textContent = members.find(m => m.userId === value)?.displayName ?? t("cf.unavailable");
    };
    const cached = peekProjectMembersCached(def.projectId);
    if (cached) render(cached.members);
    if (!cached?.fresh) void loadProjectMembersCached(def.projectId).then(render);
  } else wrap.textContent = String(value);
  return wrap;
}

export function customCell(opts: TaskListViewOptions, state: ListViewLocalState, task: TaskDto, def: Field,
  width: number, canWrite: boolean, run: RunListMutation) {
  const { t } = opts.i18n;
  const key = task.id + ":" + def.id;
  const drafts = state.customCellDrafts;
  const td = el("td", { cls: "prood-cf-col", attrs: {
    "data-cf-cell": def.id, "data-label": def.name, "data-cf-kind": def.fieldType,
  } });
  td.style.setProperty("--cf-width", width + "px");
  const active = () => isListStateCurrent(state) && td.isConnected;
  const current = () => task.customFields?.[def.id] ?? null;
  const redraw = () => {
    let draft = drafts.get(key);
    if (!canWrite || (draft?.saved && task.version >= draft.saved)) {
      drafts.delete(key);
      draft = undefined;
    }
    if (draft && !draft.saved && !draft.saving) {
      editor(draft);
      return;
    }
    const value = draft ? draft.value : current();
    const content = display(def, value, t);
    if (!canWrite) { td.replaceChildren(content); return; }
    const trigger = el("button", { cls: "prood-cf-value", disabled: draft?.saving,
      attrs: { "data-cf-value": key, "aria-busy": String(!!draft?.saving), title: draft?.saving ? t("cf.saving") : def.name } },
      el("span", { cls: "prood-sr-only", text: def.name + " " }), content);
    trigger.onkeydown = event => {
      if (isImeComposing(event)) return;
      if ((event.ctrlKey || event.metaKey) && !event.shiftKey && event.key.toLowerCase() === "z") {
        const undo = state.fieldToast?.querySelector<HTMLButtonElement>("[data-cf-undo]");
        if (undo) { event.preventDefault(); event.stopPropagation(); undo.click(); }
        return;
      }
      if (event.key !== "Delete" && event.key !== "Backspace") return;
      event.preventDefault();
      event.stopPropagation();
      if (event.repeat || value === null || trigger.disabled) return;
      begin(true);
    };
    trigger.onclick = () => begin(false);
    function begin(clear: boolean) {
      // A previous cell may have saved since this row rendered. Use its version
      // only when the value the user actually saw is still current.
      const saved = state.lastFieldSave.get(task.id);
      let base = draft?.saved ?? task.version;
      if (saved && saved.taskVersion > base &&
          JSON.stringify(saved.customFields[def.id] ?? null) === JSON.stringify(value)) {
        base = saved.taskVersion;
      }
      const entry: CellDraft = { base, definition: def.version, original: value, value };
      drafts.set(key, entry);
      editor(entry, true, clear);
    }
    td.replaceChildren(trigger);
  };

  function offerUndo(previous: Value, version: number) {
    const toast = el("div", { cls: "prood-completion-toast", attrs: { role: "status", "data-cf-toast": true } });
    const message = el("span", { text: t("cf.clearDone", { task: task.title, name: def.name }) });
    const undo = el("button", { text: t("complete.undo"), attrs: { "data-cf-undo": key } });
    const dismiss = () => {
      toast.remove();
      if (state.fieldToast === toast) state.fieldToast = undefined;
    };
    const timer = window.setTimeout(dismiss, 12000);
    undo.onclick = () => {
      if (!isListStateCurrent(state) || state.fieldToast !== toast) return;
      window.clearTimeout(timer);
      undo.disabled = true;
      void run(async () => {
        const result = await setTaskCustomFieldValues(task.id, {
          expectedTaskVersion: version, values: { [def.id]: previous },
        });
        if (!isListStateCurrent(state)) return result;
        if (result.ok) {
          state.lastFieldSave.set(task.id, result.data);
          state.latestTaskVersions.set(task.id, Math.max(state.latestTaskVersions.get(task.id) ?? 0, result.data.taskVersion));
          message.textContent = t("cf.restored", { name: def.name });
        } else {
          message.textContent = t(result.status === 409 ? "cf.undoFailed" : result.messageKey as MessageKey);
        }
        undo.remove();
        window.setTimeout(dismiss, 4000);
        void opts.onRefresh?.();
        return { ok: true };
      }, false);
    };
    toast.append(message, undo);
    state.fieldToast?.remove();
    state.fieldToast = toast;
    state.rerenderLatest?.();
  }

  function editor(draft: CellDraft, focus = false, clear = false) {
    const wrap = el("div", { cls: "prood-cf-inline" });
    td.replaceChildren(wrap);
    const common = { "data-cf-input": key, "aria-label": def.name, "data-cf-editor": def.id };
    const text = String(draft.value ?? "");
    const kind = def.fieldType;
    let control: HTMLInputElement | HTMLSelectElement | HTMLButtonElement;
    const inPlace = () => active() && wrap.isConnected && drafts.get(key) === draft;
    const discard = () => {
      drafts.delete(key);
      redraw();
      if (draft.conflict || draft.definition !== def.version) void opts.onRefresh?.();
      td.querySelector("button")?.focus({ preventScroll: true });
    };
    function navigate(back: boolean) {
      const all = Array.from(td.closest("table")!.querySelectorAll<HTMLElement>("[data-cf-cell]"))
        .filter(cell => cell.getClientRects().length);
      const next = all[all.indexOf(td) + (back ? -1 : 1)];
      const btn = next?.querySelector<HTMLButtonElement>("[data-cf-value]");
      if (btn && !btn.disabled) { btn.focus(); btn.click(); }
      else next?.querySelector<HTMLElement>("[data-cf-input]")?.focus();
    }
    function commit(next?: boolean) {
      if (!inPlace() || draft.saving || draft.conflict || draft.definition !== def.version) return;
      if (!control.reportValidity()) return;
      if (JSON.stringify(draft.value) === JSON.stringify(draft.original)) {
        drafts.delete(key); redraw();
        if (next !== undefined) navigate(next);
        return;
      }
      if (def.required && (draft.value === null || String(draft.value).trim() === "")) {
        draft.error = t("cf.required"); editor(draft, true); return;
      }
      draft.saving = true;
      draft.error = undefined;
      redraw();
      if (next !== undefined) navigate(next);
      return run(async () => {
        const result = await setTaskCustomFieldValues(task.id, {
          values: { [def.id]: draft.value }, expectedTaskVersion: draft.base,
        });
        if (!isListStateCurrent(state)) return result;
        draft.saving = false;
        if (result.ok) {
          const version = result.data.taskVersion;
          state.lastFieldSave.set(task.id, result.data);
          // Advance only drafts opened from our own base. A newer SSE snapshot
          // must never silently authorize a stale editor.
          for (const [id, sibling] of drafts) {
            if (id.startsWith(task.id + ":") && sibling.base === draft.base && sibling !== draft &&
                !sibling.saved && !sibling.conflict) sibling.base = version;
          }
          state.latestTaskVersions.set(task.id, Math.max(version, state.latestTaskVersions.get(task.id) ?? 0));
          draft.saved = version;
          draft.value = result.data.customFields[def.id] ?? null;
        } else if (result.status === 403 || result.status === 404) {
          state.lastFieldSave.delete(task.id);
          drafts.delete(key);
          void opts.onRefresh?.();
          return result;
        } else {
          draft.conflict = result.status === 409;
          draft.error = draft.conflict ? t("cf.conflict") : t(result.messageKey as MessageKey);
        }
        if (result.ok && draft.value === null && draft.original !== null) {
          offerUndo(draft.original, result.data.taskVersion);
        } else if (active()) redraw();
        else state.rerenderLatest?.();
        if (clear && result.ok && document.activeElement === document.body) {
          document.querySelector<HTMLButtonElement>(`[data-cf-value="${key}"]`)?.focus({ preventScroll: true });
        }
        if (result.ok) void opts.onRefresh?.();
        // The recoverable error is shown beside the retained draft.
        return { ok: true };
      }, false);
    }
    draft.save = async () => {
      const accepted = await commit();
      return !!accepted && draft.saved !== undefined;
    };
    if (kind === "multi_select") {
      const chosen = new Set(Array.isArray(draft.value) ? draft.value : []);
      for (const option of def.options.filter(o => !o.archived || chosen.has(o.id))) {
        const check = el("input", { type: "checkbox", checked: chosen.has(option.id),
          attrs: { "data-cf-check": key + ":" + option.id } });
        check.onchange = () => {
          if (check.checked) chosen.add(option.id); else chosen.delete(option.id);
          draft.value = chosen.size ? [...chosen] : null;
        };
        wrap.append(el("label", { cls: "prood-checkbox-row" }, check,
          option.label + (option.archived ? " · " + t("cf.archive") : "")));
      }
      control = el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("action.save"),
        attrs: common, on: { click: () => commit() } });
    } else if (kind === "single_select" || kind === "boolean" || kind === "user") {
      const select = el("select", { cls: "prood-select prood-select-compact", attrs: common },
        el("option", { val: "", text: t("taskPane.customFields.unset") }));
      function choice(id: string, label: string) {
        select.append(el("option", { val: id, text: label, selected: text === id }));
      }
      if (kind === "user") {
        const members = peekProjectMembersCached(def.projectId);
        const fill = (items: ProjectMemberDto[]) => {
          if (text && !items.some(item => item.userId === text)) choice(text, t("cf.unavailable"));
          items.forEach(m => choice(m.userId, m.displayName));
        };
        if (members?.fresh) fill(members.members);
        else {
          select.disabled = true;
          void loadProjectMembersCached(def.projectId).then(items => {
            if (!inPlace()) return;
            fill(items); select.disabled = false;
            if (focus) select.focus();
          });
        }
      } else if (kind === "boolean") {
        choice("true", t("taskPane.customFields.boolTrue"));
        choice("false", t("taskPane.customFields.boolFalse"));
      } else def.options.filter(o => !o.archived || o.id === text).forEach(o => choice(o.id, o.label));
      select.onchange = () => {
        draft.value = select.value === "" ? null : kind === "boolean" ? select.value === "true" : select.value;
        commit();
      };
      control = select;
    } else {
      const input = el("input", { type: kind, cls: "prood-input prood-input-compact", val: text,
        attrs: { ...common, maxlength: 1000, step: kind === "number" ? "any" : undefined } });
      input.oninput = () => {
        draft.value = input.value === "" ? null : kind === "number" ? input.valueAsNumber : input.value;
      };
      control = input;
    }
    wrap.append(control);
    wrap.addEventListener("keydown", event => {
      if (isImeComposing(event)) return;
      if (event.key === "Enter" && control instanceof HTMLSelectElement && event.target === control) return;
      if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); discard(); }
      else if (event.target === control && !draft.conflict && (event.key === "Enter" || event.key === "Tab")) {
        event.preventDefault(); event.stopPropagation();
        commit(event.key === "Tab" ? event.shiftKey : undefined);
      }
    });
    if (kind !== "multi_select") wrap.addEventListener("focusout", () => queueMicrotask(() => {
      if (inPlace() && !wrap.contains(document.activeElement) && !draft.error) commit();
    }));
    if (draft.definition !== def.version) draft.error = t("cf.changed");
    if (draft.error || kind === "multi_select") {
      if (draft.error) wrap.append(el("small", { attrs: { role: "alert" }, text: draft.error }));
      if (draft.definition === def.version && draft.conflict) {
        wrap.append(el("button", { cls: "prood-btn-secondary prood-btn-compact", text: t("cf.review"),
          disabled: draft.reviewing, attrs: { "data-cf-review": true }, on: { click: async () => {
            if (draft.reviewing || !inPlace()) return;
            draft.reviewing = true;
            draft.reviewVersion = undefined;
            editor(draft);
            const res = await getTask(task.id);
            // An SSE refresh can replace the cell while the review is in flight.
            // The draft owns the response until it is discarded or superseded.
            if (!isListStateCurrent(state) || drafts.get(key) !== draft) return;
            draft.reviewing = false;
            if (!res.ok && res.status !== 403 && res.status !== 404) {
              draft.error = t(res.messageKey as MessageKey);
            } else if (!res.ok || res.data.task.effectiveProjectId !== def.projectId) {
              drafts.delete(key); void opts.onRefresh?.(); return;
            } else {
              draft.latest = res.data.task.customFields?.[def.id] ?? null;
              draft.reviewVersion = res.data.task.version;
            }
            if (active()) editor(draft);
            else state.rerenderLatest?.();
          } } }));
        if (draft.reviewVersion) wrap.append(t("cf.latest"), display(def, draft.latest ?? null, t));
      }
      if (draft.error && draft.definition === def.version && (!draft.conflict || draft.reviewVersion)) {
        wrap.append(el("button", { cls: "prood-btn-primary prood-btn-compact", text: t("cf.retry"),
          attrs: { "data-cf-retry": true }, on: { click: () => {
            if (draft.reviewVersion) {
              draft.base = draft.reviewVersion;
              draft.original = draft.latest ?? null;
              draft.conflict = false;
              draft.reviewVersion = undefined;
            }
            commit();
          } } }));
      }
      wrap.append(el("button", { cls: "prood-btn-secondary prood-btn-compact",
        text: t("cf.discard"), on: { click: discard } }));
    }
    if (clear) {
      if (def.required) {
        draft.error = t("cf.required");
        editor(draft, true);
      } else {
        draft.value = null;
        commit();
      }
      return;
    }
    if (focus) {
      const target = kind === "multi_select" ? wrap.querySelector("input") ?? control : control;
      target.focus();
      if (control instanceof HTMLInputElement && kind === "text") control.select();
    }
  }

  redraw();
  return td;
}
