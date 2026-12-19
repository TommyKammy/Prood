import type { CustomFieldDefinitionDto as Field, ProjectDto } from "@prood/contracts";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { fieldEdits } from "./task-list/state.js";
import { fieldDialog } from "./custom-field-editor.js";
import { deleteCustomField, previewFieldDeletion, restoreCustomField } from "./task-api.js";

type T = I18nInstance["t"];

// The add-Undo path uses the same fresh preview as an explicit removal.
export function removeProjectField(project: ProjectDto, field: Field, t: T,
  done: (removed: Field, clearedFilters: boolean) => void,
  { hide, undoCreation = false }: { hide?: () => void; undoCreation?: boolean } = {}) {
  const box = fieldDialog(t("cf.deletePrompt", { name: field.name }));
  const { dialog, body } = box;
  box.close.setAttribute("aria-label", t("action.cancel"));
  const error = el("div", { attrs: { role: "alert" } });
  const impact = el("strong", { attrs: { "data-cf-impact": true, role: "status" }, text: t("auth.loading") });
  const cancel = el("button", { cls: "prood-btn-secondary", text: t("action.cancel"), on: { click: () => dialog.close() } });
  const hideButton = hide ? el("button", { cls: "prood-btn-secondary", text: t("cf.hide"),
    attrs: { "data-cf-hide-instead": true }, on: { click: () => { dialog.close(); hide(); } } }) : null;
  const buttons = el("div", { cls: "prood-cf-actions" }, cancel);
  body.append(impact, error, buttons);
  // Suppress flicker for fast, unused fields. Show progress on slower connections.
  dialog.dataset.pending = "";
  const reveal = () => {
    delete dialog.dataset.pending;
    if (!dialog.contains(document.activeElement)) cancel.focus();
  };
  const timeout = window.setTimeout(reveal, 350);
  dialog.addEventListener("close", () => window.clearTimeout(timeout));
  const failed = (key: MessageKey) => {
    reveal();
    box.busy(false);
    impact.textContent = "";
    cancel.disabled = false;
    if (hideButton) hideButton.disabled = false;
    error.textContent = t(key);
    cancel.focus();
  };
  const edits = fieldEdits(field);
  let discard = false;
  async function review() {
    const result = await previewFieldDeletion(project.id, field.id);
    if (!dialog.open) return;
    if (!result.ok) return failed(result.messageKey as MessageKey);
    const { usage, removal, fields } = result.data;
    if (!removal || !usage || usage.fieldId !== field.id ||
        !fields.some(f => f.id === field.id && f.version === field.version)) return failed("cf.changed");
    const canUndo = undoCreation && removal.canUndoRequired;
    const blockers = removal.blockers.filter(reason =>
      !(reason === "required" && canUndo) && !(reason === "filter" && removal.canClearFilters));
    const linked = removal.filterViews.length > 0;
    const consent = el("input", { type: "checkbox", attrs: { "data-cf-clear-filters": true } });
    const remove = el("button", { cls: "prood-btn-primary", disabled: linked,
      text: t(linked ? "cf.detachAndClear" : "cf.detach"), attrs: { "data-cf-confirm-delete": field.id } });
    const commit = async () => {
      if (remove.disabled || (linked && !consent.checked)) return;
      box.busy(true);
      remove.disabled = cancel.disabled = consent.disabled = true;
      if (hideButton) hideButton.disabled = true;
      const res = await deleteCustomField(project.id, field.id, field.version, removal.guard,
        { clearViewFilters: linked, undoCreation: canUndo });
      if (!dialog.open) return;
      if (!res.ok) return failed(res.currentVersion ? "cf.changed" : res.messageKey as MessageKey);
      if (discard) edits.discard?.();
      dialog.close();
      done(res.data.field, linked);
    };
    if (!blockers.length && !linked && removal.level === "unused") return commit();
    reveal();
    dialog.dataset.cfReview = blockers.length ? "blocked" : linked ? "shared" : removal.level;
    if (hideButton) buttons.append(hideButton);
    const views = el("ul", { cls: "prood-cf-linked" }, ...removal.filterViews.map(view =>
      el("li", { text: view.name, attrs: { "data-cf-view": view.id } })));
    if (blockers.length) {
      box.heading.textContent = t("cf.blocked", { name: field.name });
      dialog.setAttribute("aria-label", box.heading.textContent);
      const blockerNodes: HTMLElement[] = blockers.map((reason) =>
        el("p", { text: t(`cf.block.${reason}`), attrs: { "data-cf-blocker": reason } }),
      );
      if (blockers.includes("automation") && removal.automationRules && removal.automationRules.length > 0) {
        blockerNodes.push(
          el("strong", { text: t("cf.affectedRules") }),
          el(
            "ul",
            { cls: "prood-cf-linked" },
            ...removal.automationRules.map((item) =>
              el("li", {
                text: `${item.rule} (#${item.revision})`,
                attrs: { "data-cf-automation-rule": item.rule },
              }),
            ),
          ),
        );
      }
      body.replaceChildren(...blockerNodes, buttons);
      if (linked) buttons.before(views);
    } else {
      body.prepend(el("p", { text: t("cf.deleted") }));
      impact.textContent = t("cf.impact", { count: usage.visibleTasks });
      if (removal.level === "shared") {
        impact.before(el("p", { cls: "prood-muted", text: t(removal.sharedColumn ? "cf.sharedColumn" : "cf.sharedImpact") }));
      }
      if (linked) {
        consent.onchange = () => { remove.disabled = !consent.checked; };
        error.before(el("strong", { text: t("cf.affectedViews") }), views,
          el("label", { cls: "prood-checkbox-row" }, consent, t("cf.clearFilters")),
          el("small", { text: t("cf.filtersNotRestored") }));
      }
      remove.onclick = commit;
      buttons.append(remove);
    }
    cancel.focus();
  }
  if (edits.blocked) failed(edits.blocked);
  else if (edits.save) {
    reveal();
    impact.textContent = t("cf.pendingDraft");
    const save = el("button", { cls: "prood-btn-primary", text: t("cf.saveFirst"), attrs: { "data-cf-save-first": true } });
    const drop = el("button", { cls: "prood-btn-secondary", text: t("cf.discardAndContinue"),
      attrs: { "data-cf-discard-first": true } });
    buttons.append(drop, save);
    const saveEdits = edits.save;
    const proceed = async (keep: boolean) => {
      box.busy(true);
      save.disabled = drop.disabled = cancel.disabled = true;
      const ready = !keep || await saveEdits();
      if (!dialog.open) return;
      buttons.replaceChildren(cancel);
      box.busy(false);
      cancel.disabled = false;
      if (!ready) return failed("cf.saveFirstFailed");
      discard = !keep;
      impact.textContent = t("auth.loading");
      await review();
    };
    save.onclick = () => proceed(true);
    drop.onclick = () => proceed(false);
  } else void review();
  return dialog;
}

export function fieldUndoToast(field: Field, t: T, actions: {
  clearedFilters?: boolean;
  remove: (field: Field) => void;
  restored: (field: Field) => void;
  dismiss: (toast: HTMLElement) => void;
}) {
  const message = el("span", { text: t(field.deletedAt ? "cf.detached" : "cf.added", { name: field.name }) });
  const undo = el("button", { text: t(actions.clearedFilters ? "cf.restoreOnly" : "complete.undo"), attrs: { "data-cf-field-undo": field.id } });
  const toast = el("div", { cls: "prood-completion-toast", attrs: { role: "status", "data-cf-field-toast": field.id } },
    message, undo);
  const dismiss = () => { toast.remove(); actions.dismiss(toast); };
  const timer = window.setTimeout(dismiss, 12000);
  undo.onclick = async () => {
    if (!toast.isConnected || undo.disabled) return;
    undo.disabled = true;
    window.clearTimeout(timer);
    if (!field.deletedAt) {
      dismiss();
      actions.remove(field);
      return;
    }
    const res = await restoreCustomField(field.projectId, field.id, field.version);
    if (res.ok) {
      dismiss();
      actions.restored(res.data.field);
    } else {
      message.textContent = t(res.messageKey as MessageKey);
      undo.remove();
      window.setTimeout(dismiss, 6000);
    }
  };
  return toast;
}
