import { refreshReplayPolicy, submissionKey } from "./submission-key.js";
import type {
  ApiErrorResponse,
  ApprovalDelegationDto,
  ApprovalDelegationStatus,
  CreateApprovalDelegationResponse,
  ListApprovalDelegationsResponse,
  RevokeApprovalDelegationResponse,
  WorkspaceMemberDto,
} from "@prood/contracts";
import type { ApprovalDelegationId, UserId, WorkspaceId } from "@prood/domain";
import { listWorkspaceMembers } from "./admin-api.js";
import { ADMIN_SETTINGS_REFRESH_EVENT } from "./admin-settings-section.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { translateApiError } from "./i18n/messages.js";

export interface ApprovalDelegationsSectionOptions {
  userId?: UserId;
  workspaceId: WorkspaceId;
  i18n: I18nInstance;
}

type DelegationApiResult<T> =
  | { ok: true; data: T }
  | { ok: false; status: number; code: string; messageKey: string };

async function delegationRequest<T>(
  url: string,
  method = "GET",
  body?: unknown,
): Promise<DelegationApiResult<T>> {
  if (typeof fetch === "undefined") {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
  try {
    const response = await fetch(url, {
      method,
      credentials: "same-origin",
      headers:
        body !== undefined ? { "Content-Type": "application/json" } : undefined,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const parsed = (await response.json().catch(() => null)) as
      | T
      | ApiErrorResponse
      | null;
    if (response.ok && parsed) {
      return { ok: true, data: parsed as T };
    }
    const err =
      parsed && typeof parsed === "object" && "error" in parsed
        ? parsed.error
        : null;
    await refreshReplayPolicy(err?.code);
    return {
      ok: false,
      status: response.status,
      code: typeof err?.code === "string" ? err.code : "INTERNAL_ERROR",
      messageKey:
        typeof err?.messageKey === "string"
          ? err.messageKey
          : response.status >= 500
            ? "auth.serverError"
            : "error.generic",
    };
  } catch {
    return {
      ok: false,
      status: 0,
      code: "NETWORK_ERROR",
      messageKey: "auth.networkError",
    };
  }
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDateTimeLocal(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function formatDisplayDateTime(locale: string, iso: string): string {
  try {
    const date = new Date(iso);
    if (Number.isNaN(date.getTime())) return iso;
    return new Intl.DateTimeFormat(locale, {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(date);
  } catch {
    return iso;
  }
}

const STATUS_KEYS: Record<ApprovalDelegationStatus, MessageKey> = {
  active: "settings.delegations.status.active",
  scheduled: "settings.delegations.status.scheduled",
  expired: "settings.delegations.status.expired",
  revoked: "settings.delegations.status.revoked",
};

class ApprovalDelegationsSection {
  readonly root: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly status: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private i18n: I18nInstance;
  private renderedLocale: string;
  private loadSeq = 0;
  private loading = true;
  private busy = false;
  private error = "";
  private notice = "";
  private granted: ApprovalDelegationDto[] = [];
  private received: ApprovalDelegationDto[] = [];
  private members: WorkspaceMemberDto[] = [];
  private toUserIdDraft = "";
  private startsAtDraft: string;
  private endsAtDraft: string;

  constructor(private options: ApprovalDelegationsSectionOptions) {
    this.i18n = options.i18n;
    this.renderedLocale = options.i18n.getLocale();
    const now = new Date();
    const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
    this.startsAtDraft = formatDateTimeLocal(now);
    this.endsAtDraft = formatDateTimeLocal(tomorrow);

    this.heading = el("h2", {
      id: "prood-delegations-heading",
      cls: "prood-view-subtitle",
      text: this.t("settings.delegations.title"),
    });
    this.status = el("div");
    this.body = el("div", { cls: "prood-admin-stack" });
    this.root = el(
      "section",
      {
        cls: "prood-panel",
        attrs: { "data-approval-delegations-section": true },
      },
      this.heading,
      this.status,
      this.body,
    );
    this.render();
    void this.load();
  }

  private t(key: MessageKey, params?: Record<string, string | number>): string {
    return this.i18n.t(key, params);
  }

  matchesScope(options: ApprovalDelegationsSectionOptions): boolean {
    return (
      this.options.workspaceId === options.workspaceId &&
      (this.options.userId ?? "") === (options.userId ?? "")
    );
  }

  refresh(): void {
    void this.load(true);
  }

  update(next: ApprovalDelegationsSectionOptions): void {
    const localeChanged = next.i18n.getLocale() !== this.renderedLocale;
    this.options = next;
    this.i18n = next.i18n;
    if (localeChanged) {
      this.renderedLocale = next.i18n.getLocale();
      this.render();
    }
  }

  private async load(silent = false): Promise<void> {
    const seq = ++this.loadSeq;
    const workspaceId = this.options.workspaceId;
    if (!silent) {
      this.loading = true;
      this.render();
    }
    const wsQuery = `?workspaceId=${encodeURIComponent(workspaceId)}`;
    const [delRes, membersRes] = await Promise.all([
      delegationRequest<ListApprovalDelegationsResponse>(
        `/api/v1/approval-delegations${wsQuery}`,
      ),
      listWorkspaceMembers(workspaceId),
    ]);
    if (seq !== this.loadSeq || workspaceId !== this.options.workspaceId) {
      return;
    }
    this.loading = false;
    if (delRes.ok) {
      this.granted = delRes.data.granted;
      this.received = delRes.data.received;
      if (!silent) this.error = "";
    } else {
      this.error = this.t("settings.delegations.error.load");
    }
    if (membersRes.ok) {
      this.members = membersRes.data.members;
    }
    this.render();
  }

  private async submitCreate(): Promise<void> {
    if (this.busy) return;
    const toUserId = this.toUserIdDraft.trim();
    if (!toUserId) {
      this.error = this.t("settings.delegations.error.invalidTarget");
      this.notice = "";
      this.render();
      return;
    }
    const startsDate = new Date(this.startsAtDraft);
    const endsDate = new Date(this.endsAtDraft);
    if (
      Number.isNaN(startsDate.getTime()) ||
      Number.isNaN(endsDate.getTime()) ||
      startsDate.getTime() >= endsDate.getTime()
    ) {
      this.error = this.t("settings.delegations.error.invalidPeriod");
      this.notice = "";
      this.render();
      return;
    }

    this.busy = true;
    this.error = "";
    this.notice = "";
    this.render();
    const body = { toUserId, startsAt: startsDate.toISOString(), endsAt: endsDate.toISOString() };
    const submission = submissionKey("approval-delegation", [
      this.options.userId, this.options.workspaceId, body,
    ]);
    const wsQuery = `?workspaceId=${encodeURIComponent(this.options.workspaceId)}`;
    const res = await delegationRequest<CreateApprovalDelegationResponse>(
      `/api/v1/approval-delegations${wsQuery}`,
      "POST",
      { ...body, requestKey: submission.key },
    );
    submission.settle(res);
    this.busy = false;
    if (!res.ok) {
      this.error = translateApiError(this.i18n, res.messageKey);
      this.render();
      return;
    }
    this.notice = this.t("settings.delegations.created");
    this.toUserIdDraft = "";
    this.render();
    await this.load(true);
  }

  private async submitRevoke(delegationId: ApprovalDelegationId): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.error = "";
    this.notice = "";
    this.render();
    const wsQuery = `?workspaceId=${encodeURIComponent(this.options.workspaceId)}`;
    const res = await delegationRequest<RevokeApprovalDelegationResponse>(
      `/api/v1/approval-delegations/${encodeURIComponent(delegationId)}${wsQuery}`,
      "DELETE",
    );
    this.busy = false;
    if (!res.ok) {
      this.error = translateApiError(this.i18n, res.messageKey);
      this.render();
      return;
    }
    this.notice = this.t("settings.delegations.revoked");
    this.render();
    await this.load(true);
  }

  private renderTable(
    captionKey: MessageKey,
    emptyKey: MessageKey,
    rows: ApprovalDelegationDto[],
    direction: "granted" | "received",
  ): HTMLElement {
    if (rows.length === 0) {
      return el(
        "div",
        { attrs: { [`data-delegations-${direction}`]: true } },
        el("h3", { cls: "prood-inbox-item-title", text: this.t(captionKey) }),
        el("p", { cls: "prood-count", text: this.t(emptyKey) }),
      );
    }
    const locale = this.i18n.getLocale();
    return el(
      "table",
      {
        cls: "prood-delegations-table",
        attrs: { [`data-delegations-${direction}`]: true },
      },
      el("caption", { text: this.t(captionKey) }),
      el(
        "thead",
        {},
        el(
          "tr",
          {},
          el("th", {
            attrs: { scope: "col" },
            text: this.t("settings.delegations.colMember"),
          }),
          el("th", {
            attrs: { scope: "col" },
            text: this.t("settings.delegations.colPeriod"),
          }),
          el("th", {
            attrs: { scope: "col" },
            text: this.t("settings.delegations.colStatus"),
          }),
          direction === "granted"
            ? el("th", {
                attrs: { scope: "col" },
                text: this.t("settings.delegations.colAction"),
              })
            : null,
        ),
      ),
      el(
        "tbody",
        {},
        ...rows.map((row) => {
          const memberName =
            direction === "granted" ? row.toDisplayName : row.fromDisplayName;
          const canRevoke =
            direction === "granted" &&
            (row.status === "active" || row.status === "scheduled");
          return el(
            "tr",
            {
              attrs: {
                "data-delegation-row": row.id,
                "data-delegation-status": row.status,
              },
            },
            el("td", { text: memberName }),
            el("td", {
              text: `${formatDisplayDateTime(locale, row.startsAt)} – ${formatDisplayDateTime(locale, row.endsAt)}`,
            }),
            el(
              "td",
              {},
              el("span", {
                cls: "prood-badge",
                text: this.t(STATUS_KEYS[row.status]),
              }),
            ),
            direction === "granted"
              ? el(
                  "td",
                  {},
                  canRevoke
                    ? el("button", {
                        type: "button",
                        cls: "prood-btn-secondary prood-btn-compact",
                        disabled: this.busy,
                        attrs: {
                          "data-delegation-revoke": row.id,
                          "aria-label": this.t(
                            "settings.delegations.revokeFor",
                            { name: memberName },
                          ),
                        },
                        text: this.t("settings.delegations.revoke"),
                        on: {
                          click: () => void this.submitRevoke(row.id),
                        },
                      })
                    : null,
                )
              : null,
          );
        }),
      ),
    );
  }

  private render(): void {
    this.heading.textContent = this.t("settings.delegations.title");
    const banner = alertBanner(this.error, this.notice);
    this.status.replaceChildren(...(banner ? [banner] : []));

    if (this.loading) {
      this.body.replaceChildren(
        el("p", { cls: "prood-count", text: this.t("auth.loading") }),
      );
      return;
    }

    const candidates = this.members.filter(
      (member) =>
        member.disabledAt === null && member.userId !== this.options.userId,
    );
    const toSelect = el(
      "select",
      {
        id: "prood-delegation-to",
        cls: "prood-select",
        disabled: this.busy,
        attrs: {
          name: "toUserId",
          required: true,
          "data-delegation-to": true,
        },
        on: {
          change: () => {
            this.toUserIdDraft = toSelect.value;
          },
        },
      },
      el("option", {
        val: "",
        text: this.t("settings.delegations.toPlaceholder"),
      }),
      ...candidates.map((member) =>
        el("option", {
          val: member.userId,
          text:
            member.outOfOffice?.status === "active"
              ? `${member.displayName || member.email} (${this.t("settings.ooo.badgeShort")})`
              : member.displayName || member.email,
          selected: this.toUserIdDraft === member.userId,
        }),
      ),
    );
    toSelect.value = this.toUserIdDraft;

    const startsInput = el("input", {
      id: "prood-delegation-starts",
      type: "datetime-local",
      cls: "prood-input",
      required: true,
      disabled: this.busy,
      val: this.startsAtDraft,
      attrs: {
        name: "startsAt",
        "aria-describedby": "prood-delegation-period-hint",
        "data-delegation-starts": true,
      },
      on: {
        input: () => {
          this.startsAtDraft = startsInput.value;
        },
      },
    });

    const endsInput = el("input", {
      id: "prood-delegation-ends",
      type: "datetime-local",
      cls: "prood-input",
      required: true,
      disabled: this.busy,
      val: this.endsAtDraft,
      attrs: {
        name: "endsAt",
        "aria-describedby": "prood-delegation-period-hint",
        "data-delegation-ends": true,
      },
      on: {
        input: () => {
          this.endsAtDraft = endsInput.value;
        },
      },
    });

    const form = el(
      "form",
      {
        cls: "prood-settings-form",
        attrs: {
          "aria-labelledby": "prood-delegations-heading",
          "data-delegation-create-form": true,
        },
        on: {
          submit: (e) => {
            e.preventDefault();
            void this.submitCreate();
          },
        },
      },
      el("p", { cls: "prood-count", text: this.t("settings.delegations.help") }),
      el(
        "div",
        { cls: "prood-delegations-form-grid" },
        fieldGroup(
          "prood-delegation-to",
          this.t("settings.delegations.toLabel"),
          toSelect,
        ),
        fieldGroup(
          "prood-delegation-starts",
          this.t("settings.delegations.startsAtLabel"),
          startsInput,
        ),
        fieldGroup(
          "prood-delegation-ends",
          this.t("settings.delegations.endsAtLabel"),
          endsInput,
        ),
      ),
      el("p", {
        id: "prood-delegation-period-hint",
        cls: "prood-count",
        text: this.t("settings.delegations.periodHint"),
      }),
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: this.busy,
        attrs: { "data-delegation-submit": true },
        text: this.busy
          ? this.t("settings.delegations.submitting")
          : this.t("settings.delegations.submit"),
      }),
    );

    this.body.replaceChildren(
      form,
      this.renderTable(
        "settings.delegations.grantedTitle",
        "settings.delegations.emptyGranted",
        this.granted,
        "granted",
      ),
      this.renderTable(
        "settings.delegations.receivedTitle",
        "settings.delegations.emptyReceived",
        this.received,
        "received",
      ),
    );
  }
}

const cachedDelegationsSections = new WeakMap<
  Document,
  ApprovalDelegationsSection
>();
const listeningDelegationDocs = new WeakSet<Document>();

export function renderApprovalDelegationsSection(
  options: ApprovalDelegationsSectionOptions,
): HTMLElement {
  const doc = typeof document !== "undefined" ? document : null;
  if (!doc) {
    return new ApprovalDelegationsSection(options).root;
  }
  if (!listeningDelegationDocs.has(doc)) {
    listeningDelegationDocs.add(doc);
    doc.addEventListener(ADMIN_SETTINGS_REFRESH_EVENT, () => {
      cachedDelegationsSections.get(doc)?.refresh();
    });
  }
  const existing = cachedDelegationsSections.get(doc);
  if (existing && existing.matchesScope(options)) {
    existing.update(options);
    return existing.root;
  }
  const next = new ApprovalDelegationsSection(options);
  cachedDelegationsSections.set(doc, next);
  return next.root;
}
