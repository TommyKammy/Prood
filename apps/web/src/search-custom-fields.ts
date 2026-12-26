import type { CustomFieldDefinitionDto, WorkspaceCustomFieldDto } from "@prood/contracts";
import {
  MAX_CUSTOM_FIELD_SEARCH_CLAUSES,
  type CustomFieldId, type CustomFieldSearchClause, type CustomFieldSearchOperator,
  type CustomFieldType, type ProjectId, type WorkspaceCustomFieldId,
} from "@prood/domain";
import { el } from "./dom.js";
import type { SearchContext } from "./search-context.js";
import type { MessageKey } from "./i18n/messages.js";
import { listCustomFields, listWorkspaceCustomFields } from "./task-api.js";

const OPERATORS_BY_FIELD_TYPE: Record<
  CustomFieldType,
  readonly CustomFieldSearchOperator[]
> = {
  number: ["eq", "neq", "gt", "gte", "lt", "lte", "between", "is_empty", "is_not_empty"],
  date: ["eq", "before", "after", "between", "is_empty", "is_not_empty"],
  text: ["contains", "eq", "neq", "is_empty", "is_not_empty"],
  single_select: ["eq", "neq", "is_empty", "is_not_empty"],
  multi_select: ["contains_any", "contains_all", "is_empty", "is_not_empty"],
  boolean: ["is_true", "is_false", "is_empty", "is_not_empty"],
  user: ["eq", "neq", "is_empty", "is_not_empty"],
};
interface FieldCallbacks {
  getContext(): Pick<SearchContext, "workspaceId" | "userId" | "i18n">;
  onAdd(): void;
  executeSearch(): void;
}

export class SearchCustomFields {
  private cfLibrary: WorkspaceCustomFieldDto[] = [];
  private cfProjectFields: CustomFieldDefinitionDto[] = [];
  private cfClauses: CustomFieldSearchClause[] = [];
  readonly element = el("div", { cls: "prood-search-cf-builder", attrs: { "data-testid": "search-cf-builder" } });
  private cfLoadSeq = 0;
  constructor(private readonly callbacks: FieldCallbacks) {}

  get hasClauses(): boolean { return this.cfClauses.length > 0; }

  restore(clauses: CustomFieldSearchClause[] = []): void {
    this.cfClauses = clauses.map(clause => ({ ...clause }));
    this.renderCfBuilder();
  }

  reset(): void {
    this.cfLoadSeq++;
    this.cfLibrary = [];
    this.cfProjectFields = [];
    this.cfClauses = [];
    this.element.replaceChildren();
  }

  activeFilters(): CustomFieldSearchClause[] {
    return this.cfClauses
      .filter((c) => {
        if (
          c.operator === "is_empty" ||
          c.operator === "is_not_empty" ||
          c.operator === "is_true" ||
          c.operator === "is_false"
        ) {
          return true;
        }
        if (c.operator === "between") {
          return c.min !== undefined || c.max !== undefined;
        }
        if (
          c.operator === "in" ||
          c.operator === "not_in" ||
          c.operator === "contains_any" ||
          c.operator === "contains_all"
        ) {
          return Array.isArray(c.values) && c.values.length > 0;
        }
        return c.value !== undefined && c.value !== "";
      })
      .map((c) => ({ ...c }));
  }

  private get availableSearchFields(): Array<{
    key: string;
    label: string;
    fieldType: CustomFieldType;
    libraryFieldId?: WorkspaceCustomFieldId;
    fieldId?: CustomFieldId;
    options: Array<{ id: string; label: string }>;
  }> {
    const items: Array<{
      key: string;
      label: string;
      fieldType: CustomFieldType;
      libraryFieldId?: WorkspaceCustomFieldId;
      fieldId?: CustomFieldId;
      options: Array<{ id: string; label: string }>;
    }> = [];
    for (const lf of this.cfLibrary) {
      if (lf.deletedAt) continue;
      items.push({
        key: `lib:${lf.id}`,
        label: lf.name,
        fieldType: lf.fieldType,
        libraryFieldId: lf.id,
        options: lf.options.filter((o) => !o.archived).map((o) => ({ id: o.id, label: o.label })),
      });
    }
    for (const pf of this.cfProjectFields) {
      if (pf.deletedAt) continue;
      items.push({
        key: `prj:${pf.id}`,
        label: pf.name,
        fieldType: pf.fieldType,
        fieldId: pf.id,
        options: pf.options.filter((o) => !o.archived).map((o) => ({ id: o.id, label: o.label })),
      });
    }
    return items;
  }

  load(projectId: string) {
    const seq = ++this.cfLoadSeq;
    const { workspaceId, userId } = this.callbacks.getContext();
    // Retain saved clauses, but never offer choices from the previous scope.
    this.cfLibrary = [];
    this.cfProjectFields = [];
    this.renderCfBuilder();
    if (!workspaceId) return;
    void Promise.all([
      listWorkspaceCustomFields(workspaceId),
      projectId ? listCustomFields(projectId as ProjectId) : Promise.resolve(null),
    ]).then(([libRes, prjRes]) => {
      const current = this.callbacks.getContext();
      if (seq !== this.cfLoadSeq || current.workspaceId !== workspaceId || current.userId !== userId) return;
      this.cfLibrary =
        libRes.ok && Array.isArray(libRes.data?.fields) ? libRes.data.fields : [];
      this.cfProjectFields =
        prjRes && prjRes.ok && Array.isArray(prjRes.data?.fields) ? prjRes.data.fields : [];
      this.renderCfBuilder();
    }).catch(() => {});
  }

  private renderCfBuilder() {
    const { t } = this.callbacks.getContext().i18n;
    const available = this.availableSearchFields;
    const atLimit = this.cfClauses.length >= MAX_CUSTOM_FIELD_SEARCH_CLAUSES;
    const addBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      text: t("search.cf.addFilter"),
      attrs: { "data-testid": "search-cf-add" },
      disabled: available.length === 0 || atLimit,
      on: {
        click: () => {
          if (this.cfClauses.length >= MAX_CUSTOM_FIELD_SEARCH_CLAUSES) return;
          const first = available[0];
          if (!first) return;
          const ops = OPERATORS_BY_FIELD_TYPE[first.fieldType];
          this.cfClauses.push({
            ...(first.libraryFieldId ? { libraryFieldId: first.libraryFieldId } : { fieldId: first.fieldId }),
            operator: ops[0]!,
          });
          this.callbacks.onAdd();
          this.renderCfBuilder();
          this.callbacks.executeSearch();
        },
      },
    });
    const rows = this.cfClauses.map((clause, idx) => {
      const selectedKey = clause.libraryFieldId ? `lib:${clause.libraryFieldId}` : `prj:${clause.fieldId ?? ""}`;
      const fieldMeta = available.find((f) => f.key === selectedKey);
      const isUnavailable = !fieldMeta;
      const fieldType: CustomFieldType = fieldMeta?.fieldType ?? "text";
      const ops = isUnavailable ? [clause.operator] : OPERATORS_BY_FIELD_TYPE[fieldType];
      const fieldOptions = available.map((f) =>
        el("option", {
          val: f.key,
          selected: f.key === selectedKey,
          text: `${f.label} (${f.libraryFieldId ? t("cf.scope.library") : t("cf.scope.project")})`,
        }),
      );
      if (isUnavailable) {
        fieldOptions.unshift(
          el("option", {
            val: selectedKey,
            selected: true,
            text: `${t("search.cf.unavailable")} (${clause.libraryFieldId ? t("cf.scope.library") : t("cf.scope.project")})`,
          }),
        );
      }
      const fieldSel = el(
        "select",
        {
          cls: "prood-select prood-select-compact",
          attrs: { "aria-label": t("search.cf.field"), "data-search-cf-field": idx },
        },
        ...fieldOptions,
      );
      fieldSel.onchange = () => {
        const nextMeta = available.find((f) => f.key === fieldSel.value);
        if (!nextMeta) return;
        const nextOps = OPERATORS_BY_FIELD_TYPE[nextMeta.fieldType];
        this.cfClauses[idx] = {
          ...(nextMeta.libraryFieldId ? { libraryFieldId: nextMeta.libraryFieldId } : { fieldId: nextMeta.fieldId }),
          operator: nextOps[0]!,
        };
        this.renderCfBuilder();
        this.callbacks.executeSearch();
      };
      const opSel = el(
        "select",
        {
          cls: "prood-select prood-select-compact",
          disabled: isUnavailable,
          attrs: { "aria-label": t("search.cf.operator"), "data-search-cf-op": idx },
        },
        ...ops.map((op) =>
          el("option", {
            val: op,
            selected: op === clause.operator,
            text: t(`search.cf.op.${op}` as MessageKey),
          }),
        ),
      );
      opSel.onchange = () => {
        clause.operator = opSel.value as CustomFieldSearchOperator;
        this.renderCfBuilder();
        this.callbacks.executeSearch();
      };
      const noValueOp =
        clause.operator === "is_empty" ||
        clause.operator === "is_not_empty" ||
        clause.operator === "is_true" ||
        clause.operator === "is_false";
      const inputs: HTMLElement[] = [];
      if (!noValueOp && !isUnavailable) {
        const isArrayOp =
          clause.operator === "in" ||
          clause.operator === "not_in" ||
          clause.operator === "contains_any" ||
          clause.operator === "contains_all";
        if (fieldType === "single_select" || fieldType === "multi_select") {
          const curOpt = isArrayOp
            ? (clause.values?.[0] ?? "")
            : (clause.value !== undefined ? String(clause.value) : "");
          const optSel = el(
            "select",
            {
              cls: "prood-select prood-select-compact",
              attrs: { "aria-label": t("search.cf.value"), "data-search-cf-val": idx },
            },
            el("option", { val: "", text: "—" }),
            ...(fieldMeta?.options ?? []).map((o) =>
              el("option", { val: o.id, selected: curOpt === o.id, text: o.label }),
            ),
          );
          optSel.onchange = () => {
            if (isArrayOp) {
              clause.values = optSel.value ? [optSel.value] : undefined;
              delete clause.value;
            } else {
              clause.value = optSel.value || undefined;
              delete clause.values;
            }
            this.callbacks.executeSearch();
          };
          inputs.push(optSel);
        } else {
          const inputType = fieldType === "number" ? "number" : fieldType === "date" ? "date" : "text";
          const isBetween = clause.operator === "between";
          const firstVal = isBetween ? clause.min : clause.value;
          const valInput = el("input", {
            type: inputType,
            cls: "prood-input prood-input-compact",
            val: firstVal !== undefined ? String(firstVal) : "",
            placeholder: isBetween ? t("search.cf.min") : t("search.cf.value"),
            attrs: { "aria-label": isBetween ? t("search.cf.min") : t("search.cf.value"), "data-search-cf-val": idx },
          });
          valInput.onchange = () => {
            const parsed =
              valInput.value === ""
                ? undefined
                : fieldType === "number"
                  ? Number(valInput.value)
                  : valInput.value;
            if (isBetween) {
              clause.min = parsed;
              delete clause.value;
            } else {
              clause.value = parsed;
              delete clause.min;
              delete clause.max;
            }
            this.callbacks.executeSearch();
          };
          inputs.push(valInput);
          if (isBetween) {
            const val2Input = el("input", {
              type: inputType,
              cls: "prood-input prood-input-compact",
              val: clause.max !== undefined ? String(clause.max) : "",
              placeholder: t("search.cf.max"),
              attrs: { "aria-label": t("search.cf.max"), "data-search-cf-val-to": idx },
            });
            val2Input.onchange = () => {
              clause.max =
                val2Input.value === ""
                  ? undefined
                  : fieldType === "number"
                    ? Number(val2Input.value)
                    : val2Input.value;
              this.callbacks.executeSearch();
            };
            inputs.push(val2Input);
          }
        }
      }
      const removeBtn = el("button", {
        type: "button",
        cls: "prood-icon-btn",
        text: "×",
        attrs: { "aria-label": t("search.cf.remove"), "data-search-cf-remove": idx },
        on: {
          click: () => {
            this.cfClauses.splice(idx, 1);
            this.renderCfBuilder();
            this.callbacks.executeSearch();
          },
        },
      });
      return el(
        "div",
        { cls: "prood-search-cf-row", attrs: { "data-testid": "search-cf-row" } },
        fieldSel,
        opSel,
        ...inputs,
        removeBtn,
      );
    });
    this.element.replaceChildren(...rows, addBtn);
  }
}
