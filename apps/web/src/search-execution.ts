import type {
  TaskSearchItemDto, WorkspaceSearchEntityType, WorkspaceSearchItemDto, WorkspaceSearchMatchField,
} from "@prood/contracts";
import { searchTasks, searchWorkspace } from "./api.js";
import { translateApiError } from "./i18n/api-error.js";
import type { SearchContext } from "./search-context.js";
import type { SearchDetails } from "./search-details.js";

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

interface SearchExecutionCallbacks {
  getContext(): SearchContext;
  getQuery(): string;
  details: Partial<Pick<SearchDetails, "showSources">> & Pick<SearchDetails, "filter" | "taskOnly" | "hasActiveFilter" | "projectId" | "taskFilters">;
  setStatus(text: string, moreLabel?: string): void;
  showResults(items: WorkspaceSearchItemDto[], activeIndex: number, appended: boolean): void;
}

export class SearchExecution {
  private generation = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private page?: { key: string; offset: number; items: WorkspaceSearchItemDto[] };

  constructor(private readonly callbacks: SearchExecutionCallbacks) {}

  cancel(): void {
    this.generation++;
    if (this.timer !== undefined) clearTimeout(this.timer);
    this.timer = undefined;
    this.page = undefined;
  }

  private criteria() {
    const { workspaceId, userId } = this.callbacks.getContext();
    const { details } = this.callbacks;
    const types: WorkspaceSearchEntityType[] = details.filter === "all"
      ? ["task", "note", "project"] : [details.filter];
    const request = {
      query: this.callbacks.getQuery(), types, projectId: details.projectId ?? undefined,
      ...details.taskFilters(),
    };
    // The same workspace can be reopened by a different user. A page belongs
    // to both the identity and the exact filters that produced it.
    return { workspaceId, request, key: JSON.stringify([workspaceId, userId, request]) };
  }

  schedule(): void {
    if (!this.callbacks.getQuery()) {
      void this.execute();
      return;
    }
    this.cancel();
    this.callbacks.showResults([], -1, false);
    this.callbacks.setStatus(this.callbacks.getContext().i18n.t("search.loading"));
    const { key } = this.criteria();
    this.timer = setTimeout(() => {
      this.timer = undefined;
      if (this.criteria().key === key) void this.execute();
    }, 150);
  }

  async loadMore(): Promise<void> {
    if (this.page) await this.execute(this.page.offset);
  }

  async execute(offset = 0): Promise<void> {
    const { workspaceId, request, key } = this.criteria();
    const previous = this.page;
    if (offset && (!previous || previous.key !== key || previous.offset !== offset)) offset = 0;
    this.cancel();
    const generation = this.generation;
    const current = () => generation === this.generation && this.criteria().key === key;
    const { details, setStatus, showResults } = this.callbacks;
    const { t } = this.callbacks.getContext().i18n;
    if (!offset) showResults([], -1, false);
    if (!workspaceId || (!request.query && !details.hasActiveFilter)) {
      setStatus(t("search.emptyPrompt"));
      return;
    }
    setStatus(t("search.loading"));
    const res = await searchWorkspace(workspaceId, {
      ...request, limit: offset ? 100 : 20, offset,
    });
    if (!current()) return;
    const i18n = this.callbacks.getContext().i18n;
    if (res.ok) {
      const items = offset && previous ? [...previous.items] : [];
      const start = items.length;
      const seen = new Set(items.map(item => item.id));
      for (const item of sortSearchItems(res.data.items)) {
        if (seen.has(item.id)) continue;
        seen.add(item.id);
        items.push(item);
      }
      const next = res.data.nextOffset;
      if (next !== undefined && next > offset) this.page = { key, offset: next, items };
      setStatus(items.length ? "" : i18n.t("search.noResults"),
        this.page ? i18n.t(offset ? "search.next" : "search.more") : undefined);
      details.showSources?.(items);
      showResults(items, Math.min(start, items.length - 1), offset > 0);
      return;
    }

    // Older servers only support unscoped task searches. Never drop filters
    // or substitute a task query for a note, project, or subsequent page.
    if ([0, 404, 405].includes(res.status) && !offset && !request.projectId &&
        !details.taskOnly && (details.filter === "all" || details.filter === "task")) {
      const legacy = await searchTasks(workspaceId, { query: request.query, limit: 20 });
      if (!current()) return;
      if (legacy.ok) {
        const items = sortSearchItems(legacy.data.items.map(item => this.toCrossItem(item)));
        setStatus(items.length ? "" : this.callbacks.getContext().i18n.t("search.noResults"));
        showResults(items, items.length ? 0 : -1, false);
        return;
      }
    }

    const message = res.status === 404 && request.projectId
      ? i18n.t("search.unavailable") : translateApiError(i18n, res.messageKey);
    if (offset && previous && (res.status === 0 || res.status === 429 || res.status >= 500)) {
      this.page = previous;
      setStatus(message, i18n.t("search.next"));
      return;
    }
    setStatus(message);
    showResults([], -1, false);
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
}
