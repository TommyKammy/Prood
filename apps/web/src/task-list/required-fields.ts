import type { CustomFieldDefinitionDto } from "@prood/contracts";
import type { CustomFieldValue } from "@prood/domain";
import { el, fieldGroup } from "../dom.js";
import { loadProjectMembersCached, peekProjectMembersCached } from "../task-api.js";
import type { TaskListViewOptions } from "./state.js";

/** The full create form and the active inline row use identical field types and validation. */
export function buildRequiredTaskFields(
  opts: TaskListViewOptions,
  drafts: Map<string, CustomFieldValue>,
  prefix: string,
) {
  const { project, i18n: { t } } = opts;
  const requiredDefs = (opts.customFields ?? []).filter(
    (f) => f.deletedAt === null && f.required,
  );
  const activeReqIds = new Set(requiredDefs.map((d) => d.id));
  for (const draftKey of Array.from(drafts.keys())) {
    if (!activeReqIds.has(draftKey as CustomFieldDefinitionDto["id"])) {
      drafts.delete(draftKey);
    }
  }
  const requiredFieldGetters: Array<() => [string, CustomFieldValue | null]> =
    [];
  const requiredFieldNodes: HTMLElement[] = [];
  for (const def of requiredDefs) {
    const controlId = `${prefix}-cf-${def.id}`;
    const existingDraft = drafts.get(def.id);
    let getValue: () => CustomFieldValue | null = () => null;
    let control: HTMLElement;
    switch (def.fieldType) {
      case "text": {
        const inp = el("input", {
          id: controlId,
          type: "text",
          cls: "prood-input prood-input-compact",
          val: typeof existingDraft === "string" ? existingDraft : "",
          required: true,
          attrs: { "data-create-cf-input": def.id },
          on: {
            input: () => {
              if (inp.value === "") drafts.delete(def.id);
              else drafts.set(def.id, inp.value);
            },
          },
        });
        getValue = () => (inp.value === "" ? null : inp.value);
        control = inp;
        break;
      }
      case "number": {
        const inp = el("input", {
          id: controlId,
          type: "number",
          cls: "prood-input prood-input-compact",
          val: typeof existingDraft === "number" ? String(existingDraft) : "",
          required: true,
          attrs: { step: "any", "data-create-cf-input": def.id },
          on: {
            input: () => {
              if (inp.value.trim() === "") {
                drafts.delete(def.id);
              } else {
                const n = Number(inp.value);
                if (Number.isFinite(n)) drafts.set(def.id, n);
                else drafts.delete(def.id);
              }
            },
          },
        });
        getValue = () => {
          if (inp.value.trim() === "") return null;
          const n = Number(inp.value);
          return Number.isFinite(n) ? n : null;
        };
        control = inp;
        break;
      }
      case "date": {
        const inp = el("input", {
          id: controlId,
          type: "date",
          cls: "prood-input prood-input-compact",
          val: typeof existingDraft === "string" ? existingDraft : "",
          required: true,
          attrs: { "data-create-cf-input": def.id },
          on: {
            change: () => {
              if (inp.value === "") drafts.delete(def.id);
              else drafts.set(def.id, inp.value);
            },
          },
        });
        getValue = () => (inp.value === "" ? null : inp.value);
        control = inp;
        break;
      }
      case "boolean": {
        const initBool =
          existingDraft === true
            ? "true"
            : existingDraft === false
              ? "false"
              : "";
        const sel = el(
          "select",
          {
            id: controlId,
            cls: "prood-select",
            required: true,
            attrs: { "data-create-cf-input": def.id },
            on: {
              change: () => {
                if (sel.value === "true") drafts.set(def.id, true);
                else if (sel.value === "false") drafts.set(def.id, false);
                else drafts.delete(def.id);
              },
            },
          },
          el("option", { val: "", text: t("taskPane.customFields.unset"), selected: initBool === "" }),
          el("option", { val: "true", text: t("taskPane.customFields.boolTrue"), selected: initBool === "true" }),
          el("option", { val: "false", text: t("taskPane.customFields.boolFalse"), selected: initBool === "false" }),
        );
        sel.value = initBool;
        getValue = () =>
          sel.value === "true" ? true : sel.value === "false" ? false : null;
        control = sel;
        break;
      }
      case "single_select": {
        const activeOpts = def.options.filter((o) => !o.archived);
        const initOpt = typeof existingDraft === "string" ? existingDraft : "";
        const validInitOpt = activeOpts.some((o) => o.id === initOpt) ? initOpt : "";
        if (typeof existingDraft === "string" && !validInitOpt) {
          drafts.delete(def.id);
        }
        const sel = el(
          "select",
          {
            id: controlId,
            cls: "prood-select",
            required: true,
            attrs: { "data-create-cf-input": def.id },
            on: {
              change: () => {
                if (sel.value === "") drafts.delete(def.id);
                else drafts.set(def.id, sel.value);
              },
            },
          },
          el("option", { val: "", text: t("taskPane.customFields.unset"), selected: validInitOpt === "" }),
          ...activeOpts.map((opt) =>
            el("option", { val: opt.id, text: opt.label, selected: validInitOpt === opt.id }),
          ),
        );
        sel.value = validInitOpt;
        getValue = () => (sel.value === "" ? null : sel.value);
        control = sel;
        break;
      }
      case "multi_select": {
        const activeOpts = def.options.filter((o) => !o.archived);
        const activeOptIds = new Set<string>(activeOpts.map((o) => o.id));
        const selected = new Set<string>(
          (Array.isArray(existingDraft) ? existingDraft : []).filter((id) =>
            activeOptIds.has(id),
          ),
        );
        if (Array.isArray(existingDraft)) {
          if (selected.size > 0) {
            drafts.set(def.id, Array.from(selected));
          } else {
            drafts.delete(def.id);
          }
        }
        // Native validation needs one focusable checkbox until any option is chosen.
        let firstOption: HTMLInputElement | undefined;
        const row = el(
          "div",
          {
            id: controlId,
            cls: "prood-row prood-row-wrap prood-row-gap-xs",
            attrs: { "data-create-cf-input": def.id },
          },
          ...activeOpts.map((opt) => {
            const cb = el("input", {
              type: "checkbox",
              val: opt.id,
              checked: selected.has(opt.id),
              on: {
                change: () => {
                  if (cb.checked) selected.add(opt.id);
                  else selected.delete(opt.id);
                  if (firstOption) firstOption.required = selected.size === 0;
                  if (selected.size > 0) {
                    drafts.set(def.id, Array.from(selected));
                  } else {
                    drafts.delete(def.id);
                  }
                },
              },
            });
            firstOption ??= cb;
            return el(
              "label",
              { cls: "prood-checkbox-row" },
              cb,
              el("span", { text: opt.label }),
            );
          }),
        );
        if (firstOption) firstOption.required = selected.size === 0;
        getValue = () =>
          selected.size > 0 ? Array.from(selected) : null;
        control = row;
        break;
      }
      case "user": {
        const members = peekProjectMembersCached(project.id)?.members ?? [];
        const initUser = typeof existingDraft === "string" ? existingDraft : "";
        const sel = el(
          "select",
          {
            id: controlId,
            cls: "prood-select",
            required: true,
            attrs: { "data-create-cf-input": def.id },
            on: {
              change: () => {
                if (sel.value === "") drafts.delete(def.id);
                else drafts.set(def.id, sel.value);
              },
            },
          },
          el("option", { val: "", text: t("taskPane.customFields.unset"), selected: initUser === "" }),
          ...members.map((m) =>
            el("option", { val: m.userId, text: m.displayName, selected: initUser === m.userId }),
          ),
        );
        if (members.some((m) => m.userId === initUser)) {
          sel.value = initUser;
        }
        if (members.length === 0) {
          void loadProjectMembersCached(project.id).then((loaded) => {
            if (!sel.isConnected) return;
            for (const m of loaded) {
              if (!Array.from(sel.options).some((o) => o.value === m.userId)) {
                sel.appendChild(
                  el("option", {
                    val: m.userId,
                    text: m.displayName,
                    selected: m.userId === drafts.get(def.id),
                  }),
                );
              }
            }
            const restored = drafts.get(def.id);
            if (typeof restored === "string" && loaded.some((m) => m.userId === restored)) {
              sel.value = restored;
            }
          });
        }
        getValue = () => (sel.value === "" ? null : sel.value);
        control = sel;
        break;
      }
    }
    requiredFieldGetters.push(() => [def.id, getValue()]);
    requiredFieldNodes.push(
      fieldGroup(
        controlId,
        `${def.name} *`,
        control,
        "prood-field",
      ),
    );
  }
  return {
    nodes: requiredFieldNodes,
    values() {
      const values: Record<string, CustomFieldValue> = {};
      for (const getter of requiredFieldGetters) {
        const [id, value] = getter();
        if (value !== null) values[id] = value;
      }
      return values;
    },
  };
}
