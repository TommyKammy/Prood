import { sourceOptions } from "./source-filters.js";
import type { WorkspaceSearchEntityType } from "@prood/contracts";
import { TASK_DUE_FILTERS, type ProjectId } from "@prood/domain";
import { el } from "./dom.js";
import type { MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import type { SuggestedSearchFilters } from "./search-ai-assist.js";
import { SearchCustomFields } from "./search-custom-fields.js";
import type { SearchContext } from "./search-context.js";
import { loadProjectMembersCached } from "./task-api.js";

export type SearchEntityFilter = "all" | WorkspaceSearchEntityType;

interface FilterCallbacks {
  getContext(): SearchContext;
  searchInput: HTMLInputElement;
  hasFilter(filter: SearchEntityFilter): boolean;
  resetAi(): void;
  syncLabels(): void;
  executeSearch(): void;
  showError(message: string): void;
}

export class SearchDetails {
  filter: SearchEntityFilter = "all";
  readonly scopeCheckbox = el("input", {
    type: "checkbox",
    attrs: { "data-search-scope-project": true },
  });
  private project = el("select", { cls: "prood-select", attrs: { "data-search-project": true } });
  private assignee = el("select", { cls: "prood-select", attrs: { "data-search-assignee": true } });
  readonly group = el("select", { cls: "prood-select", attrs: {"data-search-group": true} });
  private source = el("select", { cls: "prood-select", attrs: { "data-search-source": true } });

  showSources(items: readonly unknown[], value = this.source.value) {
    this.source.replaceChildren(...sourceOptions(items, value, this.callbacks.getContext().i18n.t));
    this.source.value = value;
  }

  private completion = el("select", { cls: "prood-select", attrs: { "data-search-completion": true } });
  private due = el("select", { cls: "prood-select", attrs: { "data-search-due": true } });
  readonly element = el("details", { cls: "prood-search-details" });
  private memberSeq = 0;
  private refreshMembers: ((selected?: string) => void) | null = null;
  private readonly fields: SearchCustomFields;

  constructor(private readonly callbacks: FilterCallbacks) {
    this.fields = new SearchCustomFields({
      getContext: callbacks.getContext,
      onAdd: () => {
        this.filter = "task";
        callbacks.syncLabels();
      },
      executeSearch: callbacks.executeSearch,
    });
  }

  get projectId(): ProjectId | null {
    return this.scopeCheckbox.checked
      ? this.callbacks.getContext().activeProjectId
      : (this.project.value || null) as ProjectId | null;
  }

  taskFilters() {
    const cfFilters = this.fields.activeFilters();
    return {
      ...(this.source.value && {source: this.source.value}),
      assignee: this.assignee.value, due: this.due.value, completion: this.completion.value,
      ...(cfFilters.length ? { cfFilters } : {}),
    };
  }

  clearTaskFilters(): void {
    this.assignee.value = this.group.value = this.source.value = this.due.value = this.completion.value = "";
    if (this.fields.hasClauses) this.fields.restore();
  }

  reset(): void {
    this.memberSeq++;
    this.refreshMembers = null;
    this.renderSaved = undefined;
    this.scopeCheckbox.onchange = null;
    this.scopeCheckbox.checked = false;
    this.filter = "all";
    this.fields.reset();
    this.element.replaceChildren();
  }

  syncScope(open: boolean): void {
    const { activeProjectId } = this.callbacks.getContext();
    if (open) this.syncProjects();
    this.scopeCheckbox.disabled = !activeProjectId;
    if (!activeProjectId) this.scopeCheckbox.checked = false;
  }

  get hasActiveFilter(): boolean {
    return this.taskOnly || Boolean(this.projectId) || this.filter !== "all";
  }

  get taskOnly() {
    return !!(this.group.value || this.source.value || this.due.value || this.completion.value || this.assignee.value || this.fields.hasClauses);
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
    const wasEmpty = !this.element.querySelector("[data-search-saved]");
    this.renderSaved?.();
    if (wasEmpty && this.element.querySelector("[data-search-saved]")) this.element.open = true;
  }

  setup() {
    this.filter = "all";
    this.scopeCheckbox.checked = false;
    this.fields.reset();
    const { personal, userId, workspaceId, i18n: { t } } = this.callbacks.getContext();
    const key = "prood:search:" + userId + ":" + workspaceId;
    const option = (val: string, text: string) => el("option", { val, text });
    const choose = (input: HTMLSelectElement, label: MessageKey, ...items: HTMLOptionElement[]) => {
      input.setAttribute("aria-label", t(label));
      input.replaceChildren(...items);
      input.onchange = () => {
        if (input === this.project) {
          this.scopeCheckbox.checked = false;
          this.callbacks.resetAi();
          members(commonAssignee());
          this.fields.load(this.project.value);
        }
        if (this.taskOnly) this.filter = "task";
        this.callbacks.syncLabels();
        this.callbacks.executeSearch();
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
        const current = this.callbacks.getContext();
        if (seq !== this.memberSeq || current.workspaceId !== workspaceId || current.userId !== userId) return;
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
      choose(this.group, "origin.group", option("", t("origin.none")),
        ...(["sourceApp", "sourceType", "sourcePurpose"] as const).map(key => option(key, t(`list.groupBy.${key}`)))),
      choose(this.source, "origin.filter", ...sourceOptions([], "", t)),
      choose(this.completion, "filter.completion", option("", t("filter.completionAll")),
        option("incomplete", t("filter.completionIncomplete")), option("completed", t("filter.completionCompleted"))));
    this.syncProjects("");
    members();
    this.fields.load(this.project.value);
    this.scopeCheckbox.onchange = () => {
      this.project.value = this.scopeCheckbox.checked ? this.callbacks.getContext().activeProjectId ?? "" : "";
      this.callbacks.resetAi();
      members(commonAssignee());
      this.fields.load(this.project.value);
      this.callbacks.executeSearch();
    };
    const snapshot = () => ({
      query: this.callbacks.searchInput.value.trim(), filter: this.filter,
      project: this.project.value, group: this.group.value, ...this.taskFilters(),
    });
    const name = el("input", { cls: "prood-input", placeholder: t("search.saveName"),
      attrs: { "data-search-name": true, maxlength: 60, "aria-label": t("search.saveName") } });
    const saved = el("div", { cls: "prood-saved-tabs", attrs: { "aria-label": t("search.saved") } });
    const read = (): Array<{name: string} & ReturnType<typeof snapshot>> => {
      try {
        const items = personal ? personal.read("search") : JSON.parse(localStorage.getItem(key) ?? "[]");
        return Array.isArray(items) ? items.filter(x => x && typeof x.name === "string" &&
          this.callbacks.hasFilter(x.filter) && ["query", "project", "assignee", "due", "completion"]
            .every(field => typeof x[field] === "string")) : [];
      } catch { return []; }
    };
    const write = (items: ReturnType<typeof read>) => {
      try {
        if (personal) personal.write("search", items);
        else localStorage.setItem(key, JSON.stringify(items));
        renderSaved();
      }
      catch { this.callbacks.showError(t("personal.failed")); }
    };
    const renderSaved = () => {
      saved.replaceChildren(...read().map(s => el("span", {},
        el("button", { text: s.name, attrs: { "data-search-saved": true }, on: { click: () => {
          this.callbacks.resetAi();
          this.callbacks.searchInput.value = s.query;
          this.filter = s.filter;
          this.scopeCheckbox.checked = false;
          this.syncProjects(s.project);
          members(s.assignee);
          this.due.value = s.due;
          this.group.value = s.group ?? "";
          this.showSources([], typeof s.source === "string" ? s.source : "");
          this.completion.value = s.completion;
          this.fields.restore(Array.isArray(s.cfFilters) ? s.cfFilters : []);
          this.fields.load(this.project.value);
          this.element.open = true;
          this.callbacks.syncLabels();
          this.callbacks.executeSearch();
          this.callbacks.searchInput.focus();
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
    this.element.replaceChildren(el("summary", { text: t("search.details") }), fields,
      this.fields.element,
      el("div", { cls: "prood-save-line" }, name, el("button", { cls: "prood-btn-secondary",
        text: t("action.save"), attrs: { title: t("personal.save"), "data-save-search": true }, on: { click: save } })),
      saved);
    this.element.open = saved.childElementCount > 0;
  }

  applySuggestedFilters(filters: SuggestedSearchFilters): void {
    const { completion, due, entityType, projectId, keyword } = filters;
    if (completion) this.completion.value = completion;
    if (due) this.due.value = due;
    if (entityType) this.filter = entityType;
    if (projectId) {
      this.scopeCheckbox.checked = false;
      this.syncProjects(projectId);
    }
    if (entityType && entityType !== "task" && !due && !completion) {
      this.clearTaskFilters();
    }
    if (this.taskOnly) this.filter = "task";
    if (projectId) {
      const assignee = this.assignee.value;
      this.refreshMembers?.(assignee === "me" || assignee === "none" ? assignee : "");
      this.fields.load(this.project.value);
    }
    this.callbacks.searchInput.value = keyword ?? "";
    if (due || completion || projectId) this.element.open = true;
    this.callbacks.syncLabels();
    this.callbacks.executeSearch();
  }
}
