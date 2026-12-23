import type {
  CustomFieldDefinitionDto,
  ProjectDto,
  TaskSearchItemDto,
  WorkspaceCustomFieldDto,
  WorkspaceSearchEntityType,
  WorkspaceSearchItemDto,
  WorkspaceSearchMatchField,
} from "@prood/contracts";
import {
  MAX_CUSTOM_FIELD_SEARCH_CLAUSES,
  TASK_DUE_FILTERS,
  type CustomFieldId,
  type CustomFieldSearchClause,
  type CustomFieldSearchOperator,
  type CustomFieldType,
  type NoteId,
  type ProjectId,
  type TaskPublicId,
  type WorkspaceCustomFieldId,
  type WorkspaceId,
} from "@prood/domain";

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
import {
  listCustomFields,
  listWorkspaceCustomFields,
  loadProjectMembersCached,
} from "./task-api.js";
import { generateAiSearchAssist } from "./ai-api.js";
import { searchTasks, searchWorkspace } from "./api.js";
import { createCopyControl } from "./clipboard.js";
import { el } from "./dom.js";
import { isImeComposing } from "./ime.js";
import { translateApiError, type I18nInstance, type MessageKey } from "./i18n/messages.js";
import {
  extractSuggestedSearchFilters,
  type SuggestedSearchFilterChip,
} from "./search-ai-filters.js";

export interface SearchPaletteCallbacks {
  getContext: () => {
    personal?: Pick<import("./workspace/personal-sync.js").PersonalSync, "read" | "write">;
    workspaceId: WorkspaceId | null;
    activeProjectId: ProjectId | null;
    projects: ProjectDto[];
    userId?: string | null;
    aiSearchAssistEnabled?: boolean;
    i18n: I18nInstance;
  };
  onSelectItem: (item: WorkspaceSearchItemDto) => void;
}

type SearchEntityFilter = "all" | WorkspaceSearchEntityType;

const MATCH_FIELD_RANK: Record<WorkspaceSearchMatchField, number> = {
  exact_id: 0,
  exact_key: 1,
  title_exact: 2,
  title_prefix: 3,
  title_match: 4,
  body_match: 5,
};

/**
 * Sorts search matches so exact ID / exact issue-key hits always appear first
 * while preserving the server's secondary ordering within each tier.
 */
export function sortSearchItems(
  items: readonly WorkspaceSearchItemDto[],
): WorkspaceSearchItemDto[] {
  return [...items].sort((a, b) => {
    const rankDiff =
      (MATCH_FIELD_RANK[a.matchField] ?? 99) -
      (MATCH_FIELD_RANK[b.matchField] ?? 99);
    return rankDiff;
  });
}

/**
 * Native modal cross-entity search palette triggered via button click or
 * Cmd/Ctrl+K. Searches projects, tasks and knowledge notes through
 * `/api/v1/workspaces/:workspaceId/search` while keeping results DOM isolated
 * from parent re-renders so focus stays in the search box.
 */
export class SearchPaletteController {
  readonly element: HTMLDialogElement;
  private titleEl: HTMLHeadingElement;
  private closeBtn: HTMLButtonElement;
  private searchInput: HTMLInputElement;
  private scopeLabel: HTMLSpanElement;
  private scopeCheckbox: HTMLInputElement;
  private filterBar: HTMLDivElement;
  private filterButtons = new Map<SearchEntityFilter, HTMLButtonElement>();
  private statusEl: HTMLParagraphElement;
  private resultsList: HTMLUListElement;
  private items: WorkspaceSearchItemDto[] = [];
  private activeIndex = -1;
  private searchSeq = 0;
  private filter: SearchEntityFilter = "all";
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private callbacks: SearchPaletteCallbacks;

  private project = el("select", { cls: "prood-select", attrs: { "data-search-project": true } });
  private assignee = el("select", { cls: "prood-select", attrs: { "data-search-assignee": true } });
  private completion = el("select", { cls: "prood-select", attrs: { "data-search-completion": true } });
  private due = el("select", { cls: "prood-select", attrs: { "data-search-due": true } });
  private details = el("details", { cls: "prood-search-details" });
  private more = el("button", { cls: "prood-btn-secondary", attrs: { "data-search-more": true, hidden: true } });
  private nextOffset?: number;
  private restoreOpener?: () => void;
  private memberSeq = 0;
  private refreshMembers: ((selected?: string) => void) | null = null;
  private cfLibrary: WorkspaceCustomFieldDto[] = [];
  private cfProjectFields: CustomFieldDefinitionDto[] = [];
  private cfClauses: CustomFieldSearchClause[] = [];
  private cfBuilderEl = el("div", { cls: "prood-search-cf-builder", attrs: { "data-testid": "search-cf-builder" } });
  private cfLoadSeq = 0;
  private aiTriggerBtn: HTMLButtonElement;
  private aiPanelEl: HTMLDivElement;
  private aiSeq = 0;
  private aiLoading = false;
  private aiError = "";
  private aiAnswer = "";
  private aiCitations: Array<{
    entityType: "task" | "note";
    id: string;
    projectId: ProjectId | null;
    title: string;
  }> = [];
  private aiChips: SuggestedSearchFilterChip[] = [];
  private aiNotice = "";
  private aiPanelOpen = false;

  private getActiveCfFilters(): CustomFieldSearchClause[] {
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

  private get hasActiveFilter(): boolean {
    const projectId = this.scopeCheckbox.checked
      ? this.callbacks.getContext().activeProjectId
      : this.project.value;
    return this.taskOnly || Boolean(projectId) || this.filter !== "all";
  }

  private get taskOnly() {
    return !!(this.due.value || this.completion.value || this.assignee.value || this.cfClauses.length > 0);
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

  private loadSearchFields() {
    const seq = ++this.cfLoadSeq;
    const { workspaceId } = this.callbacks.getContext();
    const projectId = this.project.value;
    if (!workspaceId) return;
    void Promise.all([
      listWorkspaceCustomFields(workspaceId),
      projectId ? listCustomFields(projectId as ProjectId) : Promise.resolve(null),
    ]).then(([libRes, prjRes]) => {
      if (seq !== this.cfLoadSeq) return;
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
          this.filter = "task";
          this.syncLabels();
          this.renderCfBuilder();
          void this.executeSearch();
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
        void this.executeSearch();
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
        void this.executeSearch();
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
            void this.executeSearch();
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
            void this.executeSearch();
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
              void this.executeSearch();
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
            void this.executeSearch();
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
    this.cfBuilderEl.replaceChildren(...rows, addBtn);
  }

  // The palette can open before workspace projects arrive. Preserve the scoped
  // ID until the API authorizes it, never broaden a saved search to all projects.
  private syncProjects(selected = this.project.value) {
    const { projects, i18n: { t } } = this.callbacks.getContext();
    this.project.replaceChildren(el("option", { val: "", text: t("search.projects") }),
      ...projects.map(p => el("option", { val: p.id, text: p.name })));
    if (selected && !projects.some(p => p.id === selected)) {
      this.project.append(el("option", { val: selected, text: t("quick.project") }));
    }
    this.project.value = selected;
  }

  private renderSaved?: () => void;
  refreshSaved() {
    if (!this.element.open) return;
    const wasEmpty = !this.details.querySelector("[data-search-saved]");
    this.renderSaved?.();
    if (wasEmpty && this.details.querySelector("[data-search-saved]")) this.details.open = true;
  }

  private setupDetails() {
    const { personal, userId, workspaceId, i18n: { t } } = this.callbacks.getContext();
    const key = "prood:search:" + userId + ":" + workspaceId;
    const option = (val: string, text: string) => el("option", { val, text });
    const choose = (input: HTMLSelectElement, label: MessageKey, ...items: HTMLOptionElement[]) => {
      input.setAttribute("aria-label", t(label));
      input.replaceChildren(...items);
      input.onchange = () => {
        if (input === this.project) {
          this.scopeCheckbox.checked = false;
          this.resetAiAssist();
          members(commonAssignee());
          this.loadSearchFields();
        }
        if (this.taskOnly) this.filter = "task";
        this.syncLabels();
        void this.executeSearch();
      };
      return el("label", {}, t(label), input);
    };
    const commonAssignee = () => ["me", "none"].includes(this.assignee.value) ? this.assignee.value : "";
    const members = (selected = "") => {
      const seq = ++this.memberSeq;
      const id = this.project.value;
      this.assignee.replaceChildren(option("", t("filter.assigneeAll")), option("me", t("filter.assigneeMe")),
        option("none", t("filter.assigneeUnassigned")));
      const pending = selected && !["me", "none"].includes(selected) ? option(selected, selected) : null;
      if (pending) this.assignee.append(pending);
      this.assignee.value = selected;
      if (id) void loadProjectMembersCached(id as ProjectId).then(rows => {
        if (seq !== this.memberSeq) return;
        for (const row of rows) {
          if (row.userId === selected && pending) pending.textContent = row.displayName;
          else if (row.userId !== userId) this.assignee.append(option(row.userId, row.displayName));
        }
      }).catch(() => {});
    };
    this.refreshMembers = members;
    const fields = el("div", { cls: "prood-search-fields" },
      choose(this.project, "quick.project"),
      choose(this.assignee, "filter.assignee"),
      choose(this.due, "filter.dueBucket", option("", t("filter.dueAll")),
        ...TASK_DUE_FILTERS.map(d => option(d, t(`filter.due.${d}`)))),
      choose(this.completion, "filter.completion", option("", t("filter.completionAll")),
        option("incomplete", t("filter.completionIncomplete")), option("completed", t("filter.completionCompleted"))));
    this.syncProjects("");
    members();
    this.loadSearchFields();
    this.scopeCheckbox.onchange = () => {
      this.project.value = this.scopeCheckbox.checked ? this.callbacks.getContext().activeProjectId ?? "" : "";
      this.resetAiAssist();
      members(commonAssignee());
      this.loadSearchFields();
      void this.executeSearch();
    };
    const snapshot = () => {
      const cfFilters = this.getActiveCfFilters();
      return {
        query: this.searchInput.value.trim(), filter: this.filter, project: this.project.value,
        assignee: this.assignee.value, due: this.due.value, completion: this.completion.value,
        ...(cfFilters.length > 0 ? { cfFilters } : {}),
      };
    };
    const name = el("input", { cls: "prood-input", placeholder: t("search.saveName"),
      attrs: { "data-search-name": true, maxlength: 60, "aria-label": t("search.saveName") } });
    const saved = el("div", { cls: "prood-saved-tabs", attrs: { "aria-label": t("search.saved") } });
    const read = (): Array<{name: string} & ReturnType<typeof snapshot>> => {
      try {
        const items = personal ? personal.read("search") : JSON.parse(localStorage.getItem(key) ?? "[]");
        return Array.isArray(items) ? items.filter(x => x && typeof x.name === "string" &&
          this.filterButtons.has(x.filter) && ["query", "project", "assignee", "due", "completion"]
            .every(field => typeof x[field] === "string")) : [];
      } catch { return []; }
    };
    const write = (items: ReturnType<typeof read>) => {
      try {
        if (personal) personal.write("search", items);
        else localStorage.setItem(key, JSON.stringify(items));
        renderSaved();
      }
      catch { this.statusEl.textContent = t("personal.failed"); }
    };
    const renderSaved = () => {
      saved.replaceChildren(...read().map(s => el("span", {},
        el("button", { text: s.name, attrs: { "data-search-saved": true }, on: { click: () => {
          this.resetAiAssist();
          this.searchInput.value = s.query;
          this.filter = s.filter;
          this.scopeCheckbox.checked = false;
          this.syncProjects(s.project);
          members(s.assignee);
          this.due.value = s.due;
          this.completion.value = s.completion;
          this.cfClauses = Array.isArray(s.cfFilters) ? s.cfFilters.map((c) => ({ ...c })) : [];
          this.loadSearchFields();
          this.renderCfBuilder();
          this.details.open = true;
          this.syncLabels();
          void this.executeSearch();
          this.searchInput.focus();
        } } }),
        el("button", { text: "×", attrs: { "aria-label": t("personal.remove") + " " + s.name },
          on: { click: () => write(read().filter(x => x.name !== s.name)) } }))));
    };
    this.renderSaved = renderSaved;
    renderSaved();
    const save = () => {
      const label = name.value.trim();
      if (!label) return name.focus();
      write([...read().filter(x => x.name !== label), { name: label, ...snapshot() }]);
      name.value = "";
    };
    name.onkeydown = event => {
      if (event.key === "Enter" && !isImeComposing(event)) { event.preventDefault(); save(); }
    };
    this.details.replaceChildren(el("summary", { text: t("search.details") }), fields,
      this.cfBuilderEl,
      el("div", { cls: "prood-save-line" }, name, el("button", { cls: "prood-btn-secondary",
        text: t("action.save"), attrs: { title: t("personal.save"), "data-save-search": true }, on: { click: save } })),
      saved);
    this.details.open = saved.childElementCount > 0;
    this.more.onclick = () => void this.executeSearch(this.nextOffset);
  }


  constructor(callbacks: SearchPaletteCallbacks) {
    this.callbacks = callbacks;
    this.titleEl = el("h1", {
      id: "prood-search-dialog-title",
      cls: "prood-view-subtitle",
    });
    this.closeBtn = el("button", {
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-search-close": true },
      on: { click: () => this.close() },
    });
    this.aiTriggerBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-search-ai-trigger": true, hidden: true },
      on: { click: () => void this.runAiAssist() },
    });
    this.aiPanelEl = el("div", {
      cls: "prood-ai-panel",
      attrs: { "data-search-ai-panel": true, hidden: true },
    });

    this.searchInput = el("input", {
      type: "search",
      cls: "prood-input",
      attrs: { autofocus: true, "data-search-input": true },
      on: {
        input: () => this.scheduleSearch(),
        keydown: (raw) => {
          const event = raw as KeyboardEvent;
          // Never react to Enter/Escape/arrow keys while an IME composition is
          // active: the first keypress confirms the conversion instead.
          if (isImeComposing(event)) return;
          if (event.key === "Escape") {
            event.preventDefault();
            this.close();
          } else if (event.key === "ArrowDown" && this.items.length > 0) {
            event.preventDefault();
            this.activeIndex = (this.activeIndex + 1) % this.items.length;
            this.renderResults();
          } else if (event.key === "ArrowUp" && this.items.length > 0) {
            event.preventDefault();
            this.activeIndex =
              this.activeIndex <= 0
                ? this.items.length - 1
                : this.activeIndex - 1;
            this.renderResults();
          } else if (
            event.key === "Enter" &&
            this.items.length > 0 &&
            this.activeIndex >= 0
          ) {
            event.preventDefault();
            const chosen = this.items[this.activeIndex];
            if (chosen) this.selectItem(chosen);
          }
        },
      },
    });

    this.scopeCheckbox = el("input", {
      type: "checkbox",
      attrs: { "data-search-scope-project": true },
    });
    this.scopeLabel = el("span");

    this.filterBar = el("div", {
      cls: "prood-search-filters",
      attrs: {
        role: "group",
        "data-search-filters": true,
      },
    });
    const filterChoices: Array<{ value: SearchEntityFilter; labelKey: string }> = [
      { value: "all", labelKey: "search.filter.all" },
      { value: "task", labelKey: "search.filter.task" },
      { value: "project", labelKey: "search.filter.project" },
      { value: "note", labelKey: "search.filter.note" },
    ];
    for (const choice of filterChoices) {
      const button = el("button", {
        type: "button",
        cls: "prood-search-filter-btn",
        text: "",
        attrs: {
          "data-search-type-filter": true,
          "data-search-type": choice.value,
        },
        on: {
          click: () => {
            if (this.filter === choice.value) return;
            this.filter = choice.value;
            if (choice.value !== "task") {
              this.assignee.value = this.due.value = this.completion.value = "";
              if (this.cfClauses.length > 0) {
                this.cfClauses = [];
                this.renderCfBuilder();
              }
            }
            this.syncLabels();
            void this.executeSearch();
          },
        },
      });
      button.dataset.labelKey = choice.labelKey;
      this.filterButtons.set(choice.value, button);
      this.filterBar.appendChild(button);
    }

    this.statusEl = el("p", { cls: "prood-count", attrs: { role: "status" } });
    this.resultsList = el("ul", {
      cls: "prood-search-results",
      attrs: { "data-search-results": true },
    });

    const dialog = el(
      "dialog",
      {
        cls: "prood-search-dialog",
        attrs: {
          closedby: "any",
          "aria-labelledby": "prood-search-dialog-title",
          "data-search-dialog": true,
        },
        on: {
          close: () => {
            dialog.returnValue = "";
            if (dialog.open) return;
            this.restoreFocusAfterClose();
            this.clearDebounce();
            this.searchSeq += 1;
            this.resetAiAssist();
          },
        },
      },
      el("div", { cls: "prood-dialog-head" }, this.titleEl, this.closeBtn),
      el(
        "form",
        {
          cls: "prood-search-controls",
          on: {
            submit: (e) => {
              e.preventDefault();
              const chosen =
                this.activeIndex >= 0 ? this.items[this.activeIndex] : undefined;
              if (chosen) {
                this.selectItem(chosen);
              } else {
                void this.executeSearch();
              }
            },
          },
        },
        this.searchInput,
        this.filterBar,
        el("div", { cls: "prood-search-ai-bar" }, this.aiTriggerBtn),
        this.details,
        el("label", { cls: "prood-checkbox-row" }, this.scopeCheckbox, this.scopeLabel),
      ),
      this.aiPanelEl,
      this.statusEl,
      this.resultsList,
      this.more,
    );

    if (
      typeof HTMLDialogElement !== "undefined" &&
      !("closedBy" in HTMLDialogElement.prototype)
    ) {
      let pressedOutside = false;
      const isOutside = (e: MouseEvent) => {
        const r = dialog.getBoundingClientRect();
        return (
          r.width > 0 &&
          (e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom)
        );
      };
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e)) this.close();
        pressedOutside = false;
      });
    }

    this.element = dialog;
    this.syncLabels();
  }

  private resetAiAssist(): void {
    this.aiSeq += 1;
    this.aiLoading = false;
    this.aiError = "";
    this.aiAnswer = "";
    this.aiCitations = [];
    this.aiChips = [];
    this.aiNotice = "";
    this.aiPanelOpen = false;
    this.aiTriggerBtn.disabled = false;
    this.aiPanelEl.hidden = true;
    this.aiPanelEl.replaceChildren();
  }

  private formatChipLabel(chip: SuggestedSearchFilterChip): string {
    const { t } = this.callbacks.getContext().i18n;
    if (chip.kind === "completion") {
      return t(
        chip.value === "completed"
          ? "ai.search.chipCompletionCompleted"
          : "ai.search.chipCompletionIncomplete",
      );
    }
    if (chip.kind === "due") {
      const map = {
        overdue: "ai.search.chipDueOverdue",
        today: "ai.search.chipDueToday",
        this_week: "ai.search.chipDueThisWeek",
        none: "ai.search.chipDueNoDue",
      } as const;
      return t(map[chip.value]);
    }
    if (chip.kind === "entityType") {
      const map = {
        task: "ai.search.chipEntityTask",
        note: "ai.search.chipEntityNote",
        project: "ai.search.chipEntityProject",
      } as const;
      return t(map[chip.value]);
    }
    if (chip.kind === "projectId") {
      return t("ai.search.chipProject", { name: chip.label });
    }
    return t("ai.search.chipKeyword", { value: chip.value });
  }

  private applySuggestedChips(): void {
    const chips = this.aiChips;
    if (chips.length === 0) return;
    let openedDetails = false;
    let keywordChip: Extract<SuggestedSearchFilterChip, { kind: "keyword" }> | undefined;
    let entityChip: Extract<SuggestedSearchFilterChip, { kind: "entityType" }> | undefined;
    let projectChip: Extract<SuggestedSearchFilterChip, { kind: "projectId" }> | undefined;
    let hasDue = false;
    let hasCompletion = false;
    for (const chip of chips) {
      if (chip.kind === "completion") {
        this.completion.value = chip.value;
        hasCompletion = true;
        openedDetails = true;
      } else if (chip.kind === "due") {
        this.due.value = chip.value;
        hasDue = true;
        openedDetails = true;
      } else if (chip.kind === "entityType") {
        entityChip = chip;
        this.filter = chip.value;
      } else if (chip.kind === "projectId") {
        projectChip = chip;
        this.scopeCheckbox.checked = false;
        this.syncProjects(chip.value);
        openedDetails = true;
      } else if (chip.kind === "keyword") {
        keywordChip = chip;
      }
    }
    if (entityChip && entityChip.value !== "task" && !hasDue && !hasCompletion) {
      this.due.value = "";
      this.completion.value = "";
      this.assignee.value = "";
      this.cfClauses = [];
      this.renderCfBuilder();
    }
    if (this.taskOnly) {
      this.filter = "task";
    }
    if (projectChip) {
      const commonAssignee =
        this.assignee.value === "me" || this.assignee.value === "none"
          ? this.assignee.value
          : "";
      this.refreshMembers?.(commonAssignee);
      this.loadSearchFields();
    }
    // Replace raw natural-language text with extracted keyword (or clear when pure filters remain).
    this.searchInput.value = keywordChip ? keywordChip.value : "";
    if (openedDetails) this.details.open = true;
    this.aiNotice = this.callbacks.getContext().i18n.t("ai.search.appliedNotice");
    this.syncLabels();
    this.renderAiPanel();
    void this.executeSearch();
  }

  private renderAiPanel(): void {
    const { i18n } = this.callbacks.getContext();
    const { t } = i18n;
    if (!this.aiPanelOpen) {
      this.aiPanelEl.hidden = true;
      this.aiPanelEl.replaceChildren();
      return;
    }
    this.aiPanelEl.hidden = false;
    const nodes: HTMLElement[] = [
      el(
        "div",
        { cls: "prood-ai-header" },
        el("h2", { cls: "prood-ai-title", text: t("ai.search.title") }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("action.close"),
          on: { click: () => this.resetAiAssist() },
        }),
      ),
    ];
    if (this.aiNotice) {
      nodes.push(
        el("p", {
          cls: "prood-notice",
          attrs: { role: "status", "data-search-ai-notice": true },
          text: this.aiNotice,
        }),
      );
    }
    if (this.aiChips.length > 0) {
      nodes.push(
        el("span", { cls: "prood-ai-meta", text: t("ai.search.chipsTitle") }),
        el(
          "div",
          { cls: "prood-ai-chips", attrs: { "data-search-ai-chips": true } },
          ...this.aiChips.map((chip) => {
            const label = this.formatChipLabel(chip);
            return el(
              "span",
              { cls: "prood-ai-chip", attrs: { "data-search-ai-chip": chip.kind } },
              el("span", { text: label }),
              el("button", {
                type: "button",
                cls: "prood-ai-chip-remove",
                attrs: {
                  "aria-label": t("ai.search.removeChip", { label }),
                  "data-search-ai-chip-remove": chip.id,
                },
                text: "×",
                on: {
                  click: () => {
                    this.aiChips = this.aiChips.filter((c) => c.id !== chip.id);
                    this.renderAiPanel();
                  },
                },
              }),
            );
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-primary prood-btn-compact",
            attrs: { "data-search-ai-apply-filters": true },
            text: t("ai.search.applyFilters"),
            on: { click: () => this.applySuggestedChips() },
          }),
        ),
      );
    }
    if (this.aiLoading) {
      nodes.push(el("p", { cls: "prood-count", text: t("ai.search.running") }));
    } else if (this.aiError) {
      nodes.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-search-ai-error": true },
          text: this.aiError,
        }),
      );
    } else if (this.aiAnswer) {
      nodes.push(
        el("span", { cls: "prood-ai-meta", text: t("ai.search.answerTitle") }),
        el("div", {
          cls: "prood-ai-preview",
          attrs: { "data-search-ai-answer": true },
          text: this.aiAnswer,
        }),
      );
      if (this.aiCitations.length > 0) {
        nodes.push(
          el("span", { cls: "prood-ai-meta", text: t("ai.search.citationsTitle") }),
          el(
            "div",
            { cls: "prood-ai-citations", attrs: { "data-search-ai-citations": true } },
            ...this.aiCitations.map((citation) =>
              el("button", {
                type: "button",
                cls: "prood-ai-citation-btn",
                attrs: {
                  "data-search-ai-citation": citation.id,
                  "data-search-ai-citation-type": citation.entityType,
                },
                text: `${citation.entityType === "note" ? "📄" : "☑"} ${citation.title}`,
                on: {
                  click: () => {
                    this.selectItem({
                      entityType: citation.entityType,
                      id: citation.id as TaskPublicId | NoteId,
                      projectId: citation.projectId,
                      title: citation.title,
                      snippet: "",
                      matchField: "title_match",
                      issueKey: null,
                      updatedAt: "",
                    });
                  },
                },
              }),
            ),
          ),
        );
      }
    }
    this.aiPanelEl.replaceChildren(...nodes);
  }

  private async runAiAssist(): Promise<void> {
    const { workspaceId, activeProjectId, projects, aiSearchAssistEnabled, i18n } =
      this.callbacks.getContext();
    const query = this.searchInput.value.trim();
    if (!workspaceId || !aiSearchAssistEnabled || !query || this.aiLoading) return;

    const startWorkspaceId = workspaceId;
    const seq = ++this.aiSeq;
    this.aiPanelOpen = true;
    this.aiLoading = true;
    this.aiTriggerBtn.disabled = true;
    this.aiError = "";
    this.aiAnswer = "";
    this.aiCitations = [];
    this.aiNotice = "";
    this.aiChips = extractSuggestedSearchFilters(query, projects);
    this.renderAiPanel();

    const scopedProjectId = this.scopeCheckbox.checked
      ? activeProjectId
      : ((this.project.value || null) as ProjectId | null);
    const res = await generateAiSearchAssist(workspaceId, {
      query,
      ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
    });
    const latestCtx = this.callbacks.getContext();
    const latestProjectId = this.scopeCheckbox.checked
      ? latestCtx.activeProjectId
      : ((this.project.value || null) as ProjectId | null);
    if (seq !== this.aiSeq) return;
    if (
      !this.element.open ||
      latestCtx.workspaceId !== startWorkspaceId ||
      this.searchInput.value.trim() !== query ||
      latestProjectId !== scopedProjectId
    ) {
      this.resetAiAssist();
      return;
    }
    this.aiLoading = false;
    this.aiTriggerBtn.disabled = false;
    if (!res.ok) {
      this.aiError = translateApiError(i18n, res.messageKey);
      this.renderAiPanel();
      return;
    }

    const content = res.data.proposal.content;
    this.aiAnswer =
      typeof content.answer === "string" && content.answer.trim()
        ? content.answer
        : i18n.t("ai.search.noAnswer");
    const rawCitations = Array.isArray(content.citations) ? content.citations : [];
    this.aiCitations = rawCitations.flatMap((entry) => {
      if (!entry || typeof entry !== "object") return [];
      const rec = entry as Record<string, unknown>;
      if (
        (rec.entityType === "task" || rec.entityType === "note") &&
        typeof rec.id === "string" &&
        typeof rec.title === "string"
      ) {
        return [
          {
            entityType: rec.entityType,
            id: rec.id,
            projectId:
              typeof rec.projectId === "string" ? (rec.projectId as ProjectId) : null,
            title: rec.title,
          },
        ];
      }
      return [];
    });
    this.renderAiPanel();
  }

  private clearDebounce(): void {
    if (this.debounceTimer !== null) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
  }

  syncLabels(): void {
    const { activeProjectId, workspaceId, aiSearchAssistEnabled, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    this.titleEl.textContent = t("search.title");
    this.closeBtn.textContent = t("action.close");
    this.aiTriggerBtn.textContent = t("ai.search.button");
    this.aiTriggerBtn.hidden = !(aiSearchAssistEnabled && workspaceId);
    this.aiTriggerBtn.disabled = this.aiLoading;
    if (!aiSearchAssistEnabled) {
      this.resetAiAssist();
    } else if (this.aiPanelOpen) {
      this.renderAiPanel();
    }
    this.searchInput.placeholder = t("search.placeholder");
    this.searchInput.setAttribute("aria-label", t("aria.searchTasks"));
    this.scopeLabel.textContent = t("search.scopeCurrentProject");
    if (this.element.open) this.syncProjects();
    this.scopeCheckbox.disabled = !activeProjectId;
    if (!activeProjectId) this.scopeCheckbox.checked = false;
    this.filterBar.setAttribute("aria-label", t("search.filterLabel"));
    for (const [value, button] of this.filterButtons.entries()) {
      const labelKey = button.dataset.labelKey ?? "";
      button.textContent = t(labelKey as MessageKey);
      const active = value === this.filter;
      button.classList.toggle("is-active", active);
      button.setAttribute("aria-pressed", active ? "true" : "false");
    }
    this.resultsList.setAttribute("aria-label", t("aria.searchResults"));
    if (!this.element.open && this.items.length === 0) {
      this.statusEl.textContent = t("search.emptyPrompt");
    }
  }

  open(restoreOpener?: () => void, savedName?: string): void {
    if (!this.element.open) this.restoreOpener = restoreOpener;
    this.filter = "all";
    this.scopeCheckbox.checked = false;
    this.more.hidden = true;
    this.setupDetails();
    this.syncLabels();
    if (!this.element.open) {
      if (typeof this.element.showModal === "function") {
        this.element.showModal();
      } else {
        this.element.setAttribute("open", "");
      }
    }
    this.searchInput.focus();
    if (savedName) {
      const button = Array.from(this.details.querySelectorAll<HTMLButtonElement>("[data-search-saved]"))
        .find(node => node.textContent === savedName);
      if (button) { button.click(); return; }
    }
    if (this.searchInput.value.trim()) {
      this.items = [];
      this.activeIndex = -1;
      this.renderResults();
      void this.executeSearch();
    } else {
      this.searchSeq += 1;
      this.items = [];
      this.activeIndex = -1;
      this.statusEl.textContent =
        this.callbacks.getContext().i18n.t("search.emptyPrompt");
      this.renderResults();
    }
  }

  close(): void {
    this.clearDebounce();
    this.searchSeq += 1;
    this.resetAiAssist();
    if (typeof this.element.close === "function") {
      this.element.close();
    } else {
      this.element.removeAttribute("open");
      this.element.returnValue = "";
    }
  }

  reset(): void {
    this.restoreOpener = undefined;
    this.clearDebounce();
    this.searchSeq += 1;
    this.details.replaceChildren();
    this.memberSeq++;
    this.searchInput.value = "";
    this.scopeCheckbox.checked = false;
    this.filter = "all";
    this.items = [];
    this.activeIndex = -1;
    this.resultsList.replaceChildren();
    this.statusEl.textContent = "";
    this.cfClauses = [];
    this.cfLibrary = [];
    this.cfProjectFields = [];
    this.resetAiAssist();
    this.syncLabels();
    if (this.element.open) {
      this.close();
    }
  }

  destroy(): void {
    this.reset();
    this.element.remove();
  }

  private scheduleSearch(): void {
    this.more.hidden = true;
    this.clearDebounce();
    this.searchSeq += 1;
    this.items = [];
    this.activeIndex = -1;
    this.renderResults();
    this.resetAiAssist();
    if (!this.searchInput.value.trim()) {
      void this.executeSearch();
      return;
    }
    this.statusEl.textContent = this.callbacks.getContext().i18n.t("search.loading");
    this.debounceTimer = setTimeout(() => {
      void this.executeSearch();
    }, 150);
  }

  private fallbackMatchField(item: TaskSearchItemDto): WorkspaceSearchMatchField {
    if (item.matchKind === "exact_id") return "exact_id";
    if (item.matchKind === "exact_key") return "exact_key";
    return "title_match";
  }

  private toCrossItem(item: TaskSearchItemDto): WorkspaceSearchItemDto {
    return {
      entityType: "task",
      id: item.task.id,
      projectId: item.task.effectiveProjectId,
      title: item.task.title,
      snippet: item.task.description,
      matchField: this.fallbackMatchField(item),
      issueKey: item.task.issueKey ?? null,
      updatedAt: item.task.updatedAt,
    };
  }

  async executeSearch(offset = 0): Promise<void> {
    this.clearDebounce();
    const seq = ++this.searchSeq;
    const { workspaceId, activeProjectId, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const query = this.searchInput.value.trim();
    this.more.hidden = true;
    if (!offset) {
      this.items = [];
      this.activeIndex = -1;
      this.renderResults();
    }
    if (!workspaceId || (!query && !this.hasActiveFilter)) {
      this.statusEl.textContent = t("search.emptyPrompt");
      return;
    }
    this.statusEl.textContent = t("search.loading");
    const types: WorkspaceSearchEntityType[] = this.filter === "all" ? ["task", "note", "project"] : [this.filter];
    const scoped = this.scopeCheckbox.checked;
    const projectId = ((scoped ? activeProjectId : this.project.value) || undefined) as ProjectId | undefined;
    const activeCfFilters = this.getActiveCfFilters();
    const res = await searchWorkspace(workspaceId, {
      query, types, projectId: projectId || undefined,
      limit: offset ? 100 : 20, offset,
      assignee: this.assignee.value, due: this.due.value, completion: this.completion.value,
      ...(activeCfFilters.length > 0 ? { cfFilters: activeCfFilters } : {}),
    });
    const latestCtx = this.callbacks.getContext();
    if (
      seq !== this.searchSeq ||
      latestCtx.workspaceId !== workspaceId ||
      (scoped && latestCtx.activeProjectId !== projectId)
    ) {
      return;
    }
    if (res.ok) {
      const seen = new Set(this.items.map(item => item.id));
      const start = this.items.length;
      this.items.push(...sortSearchItems(res.data.items).filter(item => !seen.has(item.id)));
      this.nextOffset = res.data.nextOffset;
      this.more.hidden = this.nextOffset === undefined;
      this.more.textContent = t(offset ? "search.next" : "search.more");
      this.activeIndex = Math.min(start, this.items.length - 1);
      if (offset) this.searchInput.focus();
      this.statusEl.textContent =
        this.items.length === 0 ? t("search.noResults") : "";
      this.renderResults();
      return;
    }

    // Compatibility fallback for older servers (and legacy shell mocks) that
    // only expose `/tasks/search`. Real deployments always hit the cross-search
    // endpoint above.
    if (
      (res.status === 0 || res.status === 404 || res.status === 405) &&
      this.filter !== "note" && this.filter !== "project" && !this.taskOnly && !offset && !projectId
    ) {
      const legacy = await searchTasks(workspaceId, {
        query,
        ...(projectId ? { projectId } : {}),
        limit: 20,
      });
      const latestLegacyCtx = this.callbacks.getContext();
      if (
        seq !== this.searchSeq ||
        latestLegacyCtx.workspaceId !== workspaceId ||
        (projectId !== undefined &&
          latestLegacyCtx.activeProjectId !== projectId)
      ) {
        return;
      }
      if (legacy.ok) {
        this.items = sortSearchItems(
          legacy.data.items.map((item) => this.toCrossItem(item)),
        );
        this.activeIndex = this.items.length > 0 ? 0 : -1;
        this.statusEl.textContent =
          this.items.length === 0 ? t("search.noResults") : "";
        this.renderResults();
        return;
      }
    }

    this.items = [];
    this.activeIndex = -1;
    this.statusEl.textContent = res.status === 404 && projectId
      ? t("search.unavailable") : translateApiError(i18n, res.messageKey);
    this.renderResults();
  }

  private selectItem(item: WorkspaceSearchItemDto): void {
    this.close();
    // Result navigation records the source focus before the native close event.
    this.restoreFocusAfterClose();
    this.callbacks.onSelectItem(item);
  }

  private restoreFocusAfterClose(): void {
    const restore = this.restoreOpener;
    this.restoreOpener = undefined;
    const document = this.element.ownerDocument;
    const active = document.activeElement;
    if (active === document.body || this.element.contains(active)) restore?.();
  }

  private renderResults(): void {
    const { projects, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const projectNameById = new Map(projects.map((p) => [p.id, p.name]));

    this.resultsList.replaceChildren();
    this.items.forEach((entry, index) => {
      const projectName = entry.projectId
        ? projectNameById.get(entry.projectId)
        : undefined;
      const idCode = el("code", {
        id: `search-id-${entry.id}`,
        cls: "prood-mono",
        text: entry.id,
      });

      this.resultsList.appendChild(
        el(
          "li",
          {
            cls:
              index === this.activeIndex
                ? "prood-search-item is-active"
                : "prood-search-item",
            attrs: {
              "data-search-result-id": entry.id,
              "data-match-kind": entry.matchField,
              "data-detail-match": entry.detailMatch?.kind,
              "data-entity-type": entry.entityType,
            },
          },
          el(
            "div",
            { cls: "prood-search-item-main" },
            el("span", {
              cls: "prood-count prood-search-entity",
              text: entry.detailMatch ? t(`search.hit.${entry.detailMatch.kind}`) : t(`search.entity.${entry.entityType}`),
            }),
            entry.entityType === "task" && entry.issueKey
              ? el("code", {
                  id: `search-key-${entry.id}`,
                  cls: "prood-key-badge",
                  text: entry.issueKey,
                })
              : null,
            el("button", {
              cls: "prood-search-select-btn",
              attrs: { "data-search-select": entry.id },
              text: entry.title,
              on: { click: () => this.selectItem(entry) },
            }),
            entry.snippet && entry.snippet.trim() !== entry.title.trim()
              ? el("span", {
                  cls: "prood-count prood-search-snippet",
                  text: entry.snippet,
                })
              : null,
            projectName && entry.entityType !== "project"
              ? el("span", { cls: "prood-count", text: projectName })
              : null,
          ),
          el(
            "details",
            { cls: "prood-search-item-meta" },
            el("summary", { text: "•••", attrs: { "aria-label": t("search.actions"), title: t("search.actions") } }),
            entry.entityType === "task" && entry.issueKey
              ? createCopyControl({
                  targetId: `search-key-${entry.id}`,
                  buttonText: t("action.copyKey"),
                  screenReaderSuffix: entry.issueKey,
                  copyKind: "key",
                })
              : null,
            idCode,
            createCopyControl({
              targetId: idCode.id,
              buttonText: t("action.copyId"),
              screenReaderSuffix: entry.id,
              copyKind: "id",
            }),
          ),
        ),
      );
    });
    this.resultsList.children[this.activeIndex]?.scrollIntoView?.({ block: "nearest" });
  }
}
