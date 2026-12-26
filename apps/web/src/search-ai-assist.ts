import type { ProjectDto, WorkspaceSearchItemDto } from "@prood/contracts";
import type { NoteId, ProjectId, TaskPublicId, WorkspaceId } from "@prood/domain";
import { generateAiSearchAssist } from "./ai-api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { translateApiError } from "./i18n/api-error.js";
import { extractSuggestedSearchFilters, type SuggestedSearchFilterChip } from "./search-ai-filters.js";

export type SuggestedSearchFilters = {
  [Chip in SuggestedSearchFilterChip as Chip["kind"]]?: Chip["value"];
};

interface AssistCallbacks {
  getContext(): {
    workspaceId: WorkspaceId | null;
    userId?: string | null;
    projects: ProjectDto[];
    aiSearchAssistEnabled?: boolean;
    i18n: I18nInstance;
  };
  getQuery(): string;
  getProjectId(): ProjectId | null;
  isOpen(): boolean;
  applyFilters(filters: SuggestedSearchFilters): void;
  selectItem(item: WorkspaceSearchItemDto): void;
}

export class SearchAiAssist {
  private owner?: { workspaceId: WorkspaceId; userId?: string | null };
  readonly trigger: HTMLButtonElement;
  readonly panel: HTMLDivElement;
  private requestId = 0;
  private loading = false;
  private error = "";
  private answer = "";
  private citations: Array<{
    entityType: "task" | "note";
    id: string;
    projectId: ProjectId | null;
    title: string;
  }> = [];
  private chips: SuggestedSearchFilterChip[] = [];
  private notice = "";

  constructor(private readonly callbacks: AssistCallbacks) {
    this.trigger = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-search-ai-trigger": true, hidden: true },
      on: { click: () => void this.run() },
    });
    this.panel = el("div", {
      cls: "prood-ai-panel",
      attrs: { "data-search-ai-panel": true, hidden: true },
    });
  }

  private isCurrent(): boolean {
    const ctx = this.callbacks.getContext();
    return !!this.owner && !!ctx.aiSearchAssistEnabled &&
      this.owner.workspaceId === ctx.workspaceId && this.owner.userId === ctx.userId;
  }

  syncLabels(): void {
    const { i18n, aiSearchAssistEnabled, workspaceId } = this.callbacks.getContext();
    this.trigger.textContent = i18n.t("ai.search.button");
    this.trigger.hidden = !(aiSearchAssistEnabled && workspaceId);
    if (!this.owner) return;
    if (!this.isCurrent()) this.reset();
    else this.renderPanel();
  }

  reset(): void {
    this.requestId += 1;
    this.loading = false;
    this.error = "";
    this.answer = "";
    this.citations = [];
    this.chips = [];
    this.notice = "";
    this.owner = undefined;
    this.trigger.disabled = false;
    this.panel.hidden = true;
    this.panel.replaceChildren();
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
    if (!this.isCurrent()) return this.reset();
    if (!this.chips.length) return;
    // Suggestions are local and can be applied before the answer arrives.
    // Invalidate that request before changing the query or project.
    this.requestId++;
    this.loading = false;
    this.trigger.disabled = false;
    this.notice = this.callbacks.getContext().i18n.t("ai.search.appliedNotice");
    this.callbacks.applyFilters(Object.fromEntries(
      this.chips.map(chip => [chip.kind, chip.value]),
    ));
  }

  private renderPanel(): void {
    const { i18n } = this.callbacks.getContext();
    const { t } = i18n;
    if (!this.owner) {
      this.panel.hidden = true;
      this.panel.replaceChildren();
      return;
    }
    this.panel.hidden = false;
    const nodes: HTMLElement[] = [
      el(
        "div",
        { cls: "prood-ai-header" },
        el("h2", { cls: "prood-ai-title", text: t("ai.search.title") }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("action.close"),
          on: { click: () => this.reset() },
        }),
      ),
    ];
    if (this.notice) {
      nodes.push(
        el("p", {
          cls: "prood-notice",
          attrs: { role: "status", "data-search-ai-notice": true },
          text: this.notice,
        }),
      );
    }
    if (this.chips.length > 0) {
      nodes.push(
        el("span", { cls: "prood-ai-meta", text: t("ai.search.chipsTitle") }),
        el(
          "div",
          { cls: "prood-ai-chips", attrs: { "data-search-ai-chips": true } },
          ...this.chips.map((chip) => {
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
                    this.chips = this.chips.filter((c) => c.id !== chip.id);
                    this.renderPanel();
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
    if (this.loading) {
      nodes.push(el("p", { cls: "prood-count", text: t("ai.search.running") }));
    } else if (this.error) {
      nodes.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-search-ai-error": true },
          text: this.error,
        }),
      );
    } else if (this.answer) {
      nodes.push(
        el("span", { cls: "prood-ai-meta", text: t("ai.search.answerTitle") }),
        el("div", {
          cls: "prood-ai-preview",
          attrs: { "data-search-ai-answer": true },
          text: this.answer,
        }),
      );
      if (this.citations.length > 0) {
        nodes.push(
          el("span", { cls: "prood-ai-meta", text: t("ai.search.citationsTitle") }),
          el(
            "div",
            { cls: "prood-ai-citations", attrs: { "data-search-ai-citations": true } },
            ...this.citations.map((citation) =>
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
                    if (!this.isCurrent()) return this.reset();
                    this.callbacks.selectItem({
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
    this.panel.replaceChildren(...nodes);
  }

  private async run(): Promise<void> {
    const { workspaceId, userId, projects, aiSearchAssistEnabled } =
      this.callbacks.getContext();
    const query = this.callbacks.getQuery();
    if (!workspaceId || !aiSearchAssistEnabled || !query || this.loading) return;

    const seq = ++this.requestId;
    this.owner = { workspaceId, userId };
    this.loading = true;
    this.trigger.disabled = true;
    this.error = "";
    this.answer = "";
    this.citations = [];
    this.notice = "";
    this.chips = extractSuggestedSearchFilters(query, projects);
    this.renderPanel();

    const scopedProjectId = this.callbacks.getProjectId();
    const res = await generateAiSearchAssist(workspaceId, {
      query,
      ...(scopedProjectId ? { projectId: scopedProjectId } : {}),
    });
    if (seq !== this.requestId) return;
    if (!this.callbacks.isOpen() || !this.isCurrent() ||
        this.callbacks.getQuery() !== query || this.callbacks.getProjectId() !== scopedProjectId) {
      this.reset();
      return;
    }
    const { i18n } = this.callbacks.getContext();
    this.loading = false;
    this.trigger.disabled = false;
    if (!res.ok) {
      this.error = translateApiError(i18n, res.messageKey);
      this.renderPanel();
      return;
    }

    const content = res.data.proposal.content;
    this.answer =
      typeof content.answer === "string" && content.answer.trim()
        ? content.answer
        : i18n.t("ai.search.noAnswer");
    const rawCitations = Array.isArray(content.citations) ? content.citations : [];
    this.citations = rawCitations.flatMap((entry) => {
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
    this.renderPanel();
  }
}
