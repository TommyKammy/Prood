import type {
  AuditEventDto,
  AuditEventsSearchResponse,
  AuditViewerScopeResponse,
} from "@prood/contracts";
import type { ProjectId, WorkspaceId } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";

type AuditExportFormat = "json" | "csv";
type AuditScopeSelection = "workspace" | ProjectId;

interface AuditFilters {
  q: string;
  action: string;
  channel: string;
  outcome: string;
}

export interface AuditViewerContext {
  workspaceId: WorkspaceId;
  activeProjectId: ProjectId | null;
}

export interface AuditViewerOptions extends AuditViewerContext {
  i18n: I18nInstance;
  /** Injectable fetch for tests; defaults to the browser global. */
  fetcher?: typeof fetch;
}

const EMPTY_FILTERS: AuditFilters = {
  q: "",
  action: "",
  channel: "",
  outcome: "",
};

const AUDIT_CHANNELS = ["web", "mcp", "automation", "system"] as const;
const AUDIT_OUTCOMES = ["succeeded", "denied"] as const;

function isAuditChannel(value: string | null): value is (typeof AUDIT_CHANNELS)[number] {
  return value !== null && (AUDIT_CHANNELS as readonly string[]).includes(value);
}

function isAbortError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { name?: unknown }).name === "AbortError"
  );
}

function safeChannelClass(channel: string | null): string {
  return isAuditChannel(channel) ? channel : "other";
}

/**
 * CSP-safe, lazily loaded audit viewer.
 *
 * The DOM is built exclusively with `el()` and CSS classes: no `innerHTML`,
 * inline `style` attributes, inline event-handler attributes, or external URL
 * requests. Every network call is same-origin and guarded by both a sequence
 * number and an AbortController so a late response for a previous workspace or
 * filter cannot overwrite the current view.
 */
export class AuditViewerController {
  readonly element: HTMLElement;

  private i18n: I18nInstance;
  private locale: string;
  private fetcher: typeof fetch | null;
  private workspaceId: WorkspaceId;
  private activeProjectId: ProjectId | null;

  private scope: AuditViewerScopeResponse | null = null;
  private scopeLoading = true;
  private scopeError = "";
  private selectedScope: AuditScopeSelection | null = null;
  private filters: AuditFilters = { ...EMPTY_FILTERS };

  private events: AuditEventDto[] = [];
  private eventsLoading = false;
  private eventsError = "";
  private hasMore = false;
  private nextCursor: string | null = null;

  private scopeSeq = 0;
  private eventsSeq = 0;
  private scopeAbort: AbortController | null = null;
  private eventsAbort: AbortController | null = null;
  private destroyed = false;

  constructor(options: AuditViewerOptions) {
    this.i18n = options.i18n;
    this.locale = options.i18n.getLocale();
    this.fetcher =
      options.fetcher ??
      (typeof fetch !== "undefined" ? fetch.bind(globalThis) : null);
    this.workspaceId = options.workspaceId;
    this.activeProjectId = options.activeProjectId;
    this.element = el("section", {
      cls: "prood-audit-viewer",
      attrs: { "data-audit-viewer": true },
    });
    this.render();
    void this.loadScope();
  }

  setContext(context: AuditViewerContext): void {
    const workspaceChanged = context.workspaceId !== this.workspaceId;
    this.activeProjectId = context.activeProjectId;
    if (!workspaceChanged || this.destroyed) {
      return;
    }
    this.workspaceId = context.workspaceId;
    this.resetForWorkspace();
    this.render();
    void this.loadScope();
  }

  setI18n(i18n: I18nInstance): void {
    const locale = i18n.getLocale();
    if (this.i18n === i18n && this.locale === locale) return;
    this.i18n = i18n;
    this.locale = locale;
    this.render();
  }

  refresh(): void {
    if (this.destroyed) return;
    this.resetForWorkspace();
    this.render();
    void this.loadScope();
  }

  destroy(): void {
    this.destroyed = true;
    this.scopeSeq += 1;
    this.eventsSeq += 1;
    this.scopeAbort?.abort();
    this.eventsAbort?.abort();
    this.scopeAbort = null;
    this.eventsAbort = null;
    this.element.replaceChildren();
  }

  private resetForWorkspace(): void {
    this.scopeSeq += 1;
    this.eventsSeq += 1;
    this.scopeAbort?.abort();
    this.eventsAbort?.abort();
    this.scopeAbort = null;
    this.eventsAbort = null;
    this.scope = null;
    this.scopeLoading = true;
    this.scopeError = "";
    this.selectedScope = null;
    this.filters = { ...EMPTY_FILTERS };
    this.events = [];
    this.eventsLoading = false;
    this.eventsError = "";
    this.hasMore = false;
    this.nextCursor = null;
  }

  private async loadScope(): Promise<void> {
    if (this.destroyed) return;
    const seq = ++this.scopeSeq;
    this.scopeAbort?.abort();
    const controller = new AbortController();
    this.scopeAbort = controller;
    this.eventsAbort?.abort();
    this.eventsAbort = null;
    this.eventsSeq += 1;

    this.scope = null;
    this.scopeLoading = true;
    this.scopeError = "";
    this.events = [];
    this.eventsError = "";
    this.hasMore = false;
    this.nextCursor = null;
    this.render();

    const url = `/api/v1/workspaces/${encodeURIComponent(this.workspaceId)}/audit/scope`;
    try {
      const response = await this.requestJson<AuditViewerScopeResponse>(
        url,
        controller.signal,
      );
      if (this.destroyed || seq !== this.scopeSeq) return;

      if (response.status === 403 || response.status === 404) {
        this.scopeLoading = false;
        this.scopeError = this.i18n.t("error.auditForbidden");
        this.render();
        return;
      }
      if (response.status === 401) {
        this.scopeLoading = false;
        this.scopeError = this.i18n.t("error.unauthorized");
        this.render();
        return;
      }
      if (response.status !== 200 || !response.data) {
        this.scopeLoading = false;
        this.scopeError = this.i18n.t("error.auditUnavailable");
        this.render();
        return;
      }

      this.scope = response.data;
      this.scopeLoading = false;
      if (!response.data.retracedConfigured) {
        this.selectedScope = null;
        this.render();
        return;
      }

      this.selectedScope = this.resolveInitialScope(response.data);
      this.render();
      if (this.selectedScope === null) {
        return;
      }
      await this.loadEvents("reset");
    } catch (error) {
      if (this.destroyed || seq !== this.scopeSeq || isAbortError(error)) return;
      this.scopeLoading = false;
      this.scopeError = this.i18n.t("error.auditUnavailable");
      this.render();
    }
  }

  private resolveInitialScope(
    scope: AuditViewerScopeResponse,
  ): AuditScopeSelection | null {
    if (scope.canViewWorkspaceEvents) {
      return "workspace";
    }
    if (
      this.activeProjectId &&
      scope.allowedProjects.some((project) => project.id === this.activeProjectId)
    ) {
      return this.activeProjectId;
    }
    return scope.allowedProjects[0]?.id ?? null;
  }

  private async loadEvents(mode: "reset" | "append"): Promise<void> {
    if (
      this.destroyed ||
      !this.scope ||
      !this.scope.retracedConfigured ||
      this.selectedScope === null
    ) {
      return;
    }
    const seq = ++this.eventsSeq;
    this.eventsAbort?.abort();
    const controller = new AbortController();
    this.eventsAbort = controller;

    if (mode === "reset") {
      this.events = [];
      this.hasMore = false;
      this.nextCursor = null;
    }
    this.eventsLoading = true;
    this.eventsError = "";
    this.render();

    const params = new URLSearchParams();
    const projectId = this.selectedProjectId();
    if (projectId) params.set("projectId", projectId);
    this.appendFilterParams(params);
    if (mode === "append" && this.nextCursor) {
      params.set("cursor", this.nextCursor);
    }
    const query = params.toString();
    const url = `/api/v1/workspaces/${encodeURIComponent(this.workspaceId)}/audit/events${
      query ? `?${query}` : ""
    }`;

    try {
      const response = await this.requestJson<AuditEventsSearchResponse>(
        url,
        controller.signal,
      );
      if (this.destroyed || seq !== this.eventsSeq) return;

      if (response.status === 403 || response.status === 404) {
        this.eventsLoading = false;
        this.eventsError = this.i18n.t("error.auditForbidden");
        this.render();
        return;
      }
      if (response.status !== 200 || !response.data) {
        this.eventsLoading = false;
        this.eventsError = this.i18n.t("error.auditUnavailable");
        this.render();
        return;
      }

      const page = response.data;
      this.events =
        mode === "append" ? [...this.events, ...page.events] : page.events;
      this.hasMore =
        page.hasMore === true &&
        typeof page.nextCursor === "string" &&
        page.nextCursor.length > 0;
      this.nextCursor = this.hasMore ? page.nextCursor : null;
      this.eventsLoading = false;
      this.render();
    } catch (error) {
      if (this.destroyed || seq !== this.eventsSeq || isAbortError(error)) return;
      this.eventsLoading = false;
      this.eventsError = this.i18n.t("error.auditUnavailable");
      this.render();
    }
  }

  private async requestJson<T>(
    url: string,
    signal: AbortSignal,
  ): Promise<{ status: number; data: T | null }> {
    if (!this.fetcher) {
      throw new Error("fetch is not available");
    }
    const response = await this.fetcher(url, {
      method: "GET",
      credentials: "same-origin",
      headers: { Accept: "application/json" },
      signal,
    });
    let data: T | null = null;
    try {
      data = (await response.json()) as T;
    } catch {
      data = null;
    }
    return { status: response.status, data };
  }

  private selectedProjectId(): ProjectId | null {
    return this.selectedScope === null || this.selectedScope === "workspace"
      ? null
      : this.selectedScope;
  }

  private appendFilterParams(params: URLSearchParams): void {
    if (this.filters.q) params.set("q", this.filters.q);
    if (this.filters.action) params.set("action", this.filters.action);
    if (this.filters.channel) params.set("channel", this.filters.channel);
    if (this.filters.outcome) params.set("outcome", this.filters.outcome);
  }

  private exportUrl(format: AuditExportFormat): string {
    const params = new URLSearchParams({ format });
    const projectId = this.selectedProjectId();
    if (projectId) params.set("projectId", projectId);
    this.appendFilterParams(params);
    return `/api/v1/workspaces/${encodeURIComponent(this.workspaceId)}/audit/export?${params.toString()}`;
  }

  private handleScopeChange(value: string): void {
    if (value === "workspace" && this.scope?.canViewWorkspaceEvents) {
      this.selectedScope = "workspace";
    } else if (
      this.scope?.allowedProjects.some((project) => project.id === value)
    ) {
      this.selectedScope = value as ProjectId;
    } else {
      return;
    }
    void this.loadEvents("reset");
  }

  private applyFilters(input: {
    q: string;
    action: string;
    channel: string;
    outcome: string;
  }): void {
    this.filters = {
      q: input.q.trim(),
      action: input.action.trim(),
      channel: input.channel === "" ? "" : input.channel,
      outcome: input.outcome === "" ? "" : input.outcome,
    };
    void this.loadEvents("reset");
  }

  private resetFilters(): void {
    this.filters = { ...EMPTY_FILTERS };
    void this.loadEvents("reset");
  }

  private channelLabel(channel: string | null): string {
    if (!isAuditChannel(channel)) {
      return "—";
    }
    return this.i18n.t(`audit.channel.${channel}` as MessageKey);
  }

  private outcomeLabel(outcome: AuditEventDto["outcome"]): string {
    return this.i18n.t(
      `audit.outcome.${outcome}` as MessageKey,
    );
  }

  private formatTimestamp(value: string | null): string {
    if (!value) return "—";
    try {
      return this.i18n.formatDate(value, {
        dateStyle: "medium",
        timeStyle: "medium",
      });
    } catch {
      return value;
    }
  }

  private actorText(event: AuditEventDto): string {
    if (event.actorId) return event.actorId;
    if (event.isAnonymous) return this.i18n.t("audit.anonymous");
    return event.actorName ?? "—";
  }

  private targetNode(event: AuditEventDto): HTMLElement {
    if (!event.targetType && !event.targetId) {
      return el("span", { text: "—" });
    }
    return el(
      "span",
      { cls: "prood-audit-target" },
      event.targetType
        ? el("span", { cls: "prood-badge", text: event.targetType })
        : null,
      event.targetId
        ? el("code", { cls: "prood-audit-mono", text: event.targetId })
        : null,
    );
  }

  private render(): void {
    if (this.destroyed) return;
    this.element.replaceChildren(...this.buildContent());
  }

  private buildContent(): HTMLElement[] {
    const { t } = this.i18n;
    const nodes: HTMLElement[] = [
      el(
        "div",
        { cls: "prood-view-header" },
        el("h1", { cls: "prood-view-title", text: t("audit.title") }),
      ),
      el("p", { cls: "prood-count", text: t("audit.description") }),
    ];

    if (this.scopeError) {
      nodes.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-audit-error": true },
          text: this.scopeError,
        }),
      );
      return nodes;
    }

    if (this.scopeLoading || !this.scope) {
      nodes.push(
        el("p", {
          cls: "prood-count",
          attrs: { "data-audit-loading": true },
          text: t("audit.loading"),
        }),
      );
      return nodes;
    }

    if (!this.scope.retracedConfigured) {
      nodes.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-audit-not-configured": true },
          text: t("error.auditNotConfigured"),
        }),
      );
      return nodes;
    }

    nodes.push(this.buildScopeSection(), this.buildFilterForm(), this.buildExportBar());
    if (this.eventsError) {
      nodes.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-audit-events-error": true },
          text: this.eventsError,
        }),
      );
    }
    nodes.push(this.buildTable());
    if (this.eventsLoading) {
      nodes.push(
        el("p", {
          cls: "prood-count",
          attrs: { "data-audit-events-loading": true },
          text: t("audit.loadingMore"),
        }),
      );
    }
    if (!this.eventsLoading && this.hasMore && this.nextCursor) {
      nodes.push(
        el("button", {
          type: "button",
          cls: "prood-btn-secondary",
          attrs: { "data-audit-load-more": true },
          text: t("audit.loadMore"),
          on: { click: () => void this.loadEvents("append") },
        }),
      );
    }
    return nodes;
  }

  private buildScopeSection(): HTMLElement {
    const { t } = this.i18n;
    const scope = this.scope!;
    const select = el("select", {
      cls: "prood-select",
      id: "prood-audit-scope",
      attrs: {
        "data-audit-scope-select": true,
        "aria-label": t("audit.scopeLabel"),
      },
      on: {
        change: (event) =>
          this.handleScopeChange((event.target as HTMLSelectElement).value),
      },
    });

    if (scope.canViewWorkspaceEvents) {
      select.append(
        el("option", {
          val: "workspace",
          selected: this.selectedScope === "workspace",
          text: t("audit.scope.workspace"),
        }),
      );
    }
    for (const project of scope.allowedProjects) {
      select.append(
        el("option", {
          val: project.id,
          selected: this.selectedScope === project.id,
          text: t("audit.scope.project", { name: project.name }),
        }),
      );
    }

    return el(
      "section",
      { cls: "prood-panel prood-audit-scope" },
      el("h2", { cls: "prood-view-subtitle", text: t("audit.scopeHeading") }),
      el(
        "label",
        {
          cls: "prood-field",
          attrs: { for: "prood-audit-scope" },
        },
        el("span", { cls: "prood-label", text: t("audit.scopeLabel") }),
        select,
      ),
      el("p", {
        cls: "prood-count prood-audit-ttl",
        attrs: { "data-audit-ttl": true },
        text: t("audit.viewerTokenTtl", {
          seconds: scope.viewerTokenTtlSeconds,
        }),
      }),
      el("p", {
        cls: "prood-count",
        attrs: { "data-audit-proxy-note": true },
        text: t("audit.proxyNote"),
      }),
    );
  }

  private buildFilterForm(): HTMLElement {
    const { t } = this.i18n;
    const qInput = el("input", {
      type: "search",
      cls: "prood-input prood-grow",
      val: this.filters.q,
      placeholder: t("audit.filter.qPlaceholder"),
      attrs: {
        "data-audit-q": true,
        "aria-label": t("audit.filter.qLabel"),
      },
    });
    const actionInput = el("input", {
      type: "text",
      cls: "prood-input prood-grow",
      val: this.filters.action,
      placeholder: t("audit.filter.actionPlaceholder"),
      attrs: {
        "data-audit-action": true,
        "aria-label": t("audit.filter.actionLabel"),
      },
    });
    const channelSelect = el(
      "select",
      {
        cls: "prood-select",
        attrs: {
          "data-audit-channel-filter": true,
          "aria-label": t("audit.filter.channelLabel"),
        },
      },
      el("option", {
        val: "",
        selected: this.filters.channel === "",
        text: t("audit.filter.allChannels"),
      }),
      ...AUDIT_CHANNELS.map((channel) =>
        el("option", {
          val: channel,
          selected: this.filters.channel === channel,
          text: t(`audit.channel.${channel}` as MessageKey),
        }),
      ),
    );
    const outcomeSelect = el(
      "select",
      {
        cls: "prood-select",
        attrs: {
          "data-audit-outcome-filter": true,
          "aria-label": t("audit.filter.outcomeLabel"),
        },
      },
      el("option", {
        val: "",
        selected: this.filters.outcome === "",
        text: t("audit.filter.allOutcomes"),
      }),
      ...AUDIT_OUTCOMES.map((outcome) =>
        el("option", {
          val: outcome,
          selected: this.filters.outcome === outcome,
          text: t(`audit.outcome.${outcome}` as MessageKey),
        }),
      ),
    );

    return el(
      "form",
      {
        cls: "prood-inline-form prood-audit-filters",
        attrs: { "data-audit-filters": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            this.applyFilters({
              q: qInput.value,
              action: actionInput.value,
              channel: channelSelect.value,
              outcome: outcomeSelect.value,
            });
          },
        },
      },
      el(
        "label",
        { cls: "prood-field prood-grow" },
        el("span", { cls: "prood-label", text: t("audit.filter.qLabel") }),
        qInput,
      ),
      el(
        "label",
        { cls: "prood-field prood-grow" },
        el("span", { cls: "prood-label", text: t("audit.filter.actionLabel") }),
        actionInput,
      ),
      el(
        "label",
        { cls: "prood-field" },
        el("span", { cls: "prood-label", text: t("audit.filter.channelLabel") }),
        channelSelect,
      ),
      el(
        "label",
        { cls: "prood-field" },
        el("span", { cls: "prood-label", text: t("audit.filter.outcomeLabel") }),
        outcomeSelect,
      ),
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        attrs: { "data-audit-search": true },
        text: t("audit.search"),
      }),
      el("button", {
        type: "button",
        cls: "prood-btn-secondary",
        attrs: { "data-audit-reset": true },
        text: t("audit.reset"),
        on: { click: () => this.resetFilters() },
      }),
    );
  }

  private buildExportBar(): HTMLElement {
    const { t } = this.i18n;
    const hint = el("span", { cls: "prood-count", attrs: { role: "status" }, text: t("audit.exportHint") });
    const download = async (event: Event) => {
      if (!this.fetcher) return;
      event.preventDefault();
      const link = event.currentTarget as HTMLAnchorElement;
      if (link.hasAttribute("aria-busy")) return;
      link.setAttribute("aria-busy", "true");
      hint.textContent = t("audit.exportHint");
      try {
        const response = await this.fetcher(link.href, { credentials: "same-origin", redirect: "error" });
        if (!response.ok) {
          hint.textContent = t(response.status === 400 ? "audit.refineExport" :
            response.status === 403 ? "error.auditForbidden" : "error.auditUnavailable");
          return;
        }
        const file = await response.blob();
        if (this.destroyed || !this.element.contains(link)) return;
        const anchor = document.createElement("a");
        anchor.download = link.download;
        anchor.href = URL.createObjectURL(file);
        try {
          anchor.click();
        } finally {
          setTimeout(() => URL.revokeObjectURL(anchor.href), 1000);
        }
      } catch {
        hint.textContent = t("error.auditUnavailable");
      } finally {
        link.removeAttribute("aria-busy");
      }
    };
    const jsonUrl = this.exportUrl("json");
    const csvUrl = this.exportUrl("csv");
    return el(
      "div",
      { cls: "prood-audit-export" },
      hint,
      el("a", {
        cls: "prood-btn-secondary",
        attrs: {
          href: jsonUrl,
          download: "prood-audit.json",
          "data-audit-export-json": true,
        },
        on: { click: download },
        text: t("audit.exportJson"),
      }),
      el("a", {
        cls: "prood-btn-secondary",
        attrs: {
          href: csvUrl,
          download: "prood-audit.csv",
          "data-audit-export-csv": true,
        },
        on: { click: download },
        text: t("audit.exportCsv"),
      }),
    );
  }

  private buildTable(): HTMLElement {
    const { t } = this.i18n;
    const header = el(
      "tr",
      {},
      el("th", { attrs: { scope: "col" }, text: t("audit.col.occurredAt") }),
      el("th", { attrs: { scope: "col" }, text: t("audit.col.outcome") }),
      el("th", { attrs: { scope: "col" }, text: t("audit.col.channel") }),
      el("th", { attrs: { scope: "col" }, text: t("audit.col.action") }),
      el("th", { attrs: { scope: "col" }, text: t("audit.col.actor") }),
      el("th", { attrs: { scope: "col" }, text: t("audit.col.target") }),
      el("th", { attrs: { scope: "col" }, text: t("audit.col.reason") }),
      el("th", { attrs: { scope: "col" }, text: t("audit.col.eventId") }),
    );

    const rows = this.events.map((event) => {
      const eventKey = event.eventId ?? event.id;
      const channel = isAuditChannel(event.channel) ? event.channel : null;
      return el(
        "tr",
        { attrs: { "data-audit-event-id": eventKey } },
        el("td", {
          attrs: {
            "data-audit-occurred-at": event.occurredAt ?? "",
          },
          text: this.formatTimestamp(event.occurredAt),
        }),
        el(
          "td",
          {},
          el("span", {
            cls: `prood-badge prood-audit-outcome prood-audit-outcome-${event.outcome}`,
            attrs: { "data-audit-outcome": event.outcome },
            text: this.outcomeLabel(event.outcome),
          }),
        ),
        el(
          "td",
          {},
          channel
            ? el("span", {
                cls: `prood-badge prood-audit-channel prood-audit-channel-${safeChannelClass(
                  channel,
                )}`,
                attrs: { "data-audit-channel": channel },
                text: this.channelLabel(channel),
              })
            : el("span", { text: "—" }),
        ),
        el("td", {}, el("code", { cls: "prood-audit-mono", text: event.action })),
        el("td", {
          attrs: {
            "data-audit-actor": event.actorId ?? (event.isAnonymous ? "anonymous" : ""),
          },
          text: this.actorText(event),
        }),
        el("td", {}, this.targetNode(event)),
        el("td", {
          text: event.reasonCode ?? "—",
        }),
        el("td", {}, el("code", { cls: "prood-audit-mono", text: eventKey })),
      );
    });

    const table = el(
      "table",
      { cls: "prood-audit-table" },
      el("caption", { cls: "prood-sr-only", text: t("audit.tableCaption") }),
      el("thead", {}, header),
      el("tbody", {}, ...rows),
    );

    const wrap = el("div", { cls: "prood-audit-table-wrap" }, table);
    if (!this.eventsLoading && this.events.length === 0 && !this.eventsError) {
      return el(
        "div",
        { cls: "prood-audit-results" },
        wrap,
        el("p", {
          cls: "prood-empty",
          attrs: { "data-audit-empty": true },
          text: t("audit.empty"),
        }),
      );
    }
    return wrap;
  }
}

/** Creates an audit viewer and starts loading its scope. */
export function renderAuditViewer(
  options: AuditViewerOptions,
): AuditViewerController {
  return new AuditViewerController(options);
}
