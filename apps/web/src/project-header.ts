import type {
  ProjectDto,
  ProjectMemberDto,
  ProjectMemberListResponse,
  UserFavoriteItemDto,
} from "@prood/contracts";
import {
  MAX_PROJECT_NAME_LENGTH,
  PROJECT_HEALTH_STATUSES,
  type ProjectColor,
  type ProjectHealthStatus,
  type ProjectId,
  type ProjectRole,
  type UserId,
  type WorkspaceRole,
} from "@prood/domain";
import { updateProject } from "./api.js";
import { copyTextToClipboard } from "./clipboard.js";
import { el, fieldGroup } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import {
  avatarInitials,
  partitionProjectMembers,
  resolveAvatarColor,
  sliceHeaderAvatars,
} from "./member-avatar.js";
import { createNavIcon } from "./nav-icons.js";
import { projectColorPicker } from "./project-color-picker.js";
import { projectMark } from "./project-mark.js";
import type { ProjectShareDialogHandle } from "./project-share-dialog.js";
import { holdRender } from "./render-session.js";
import {
  invalidateProjectMembersCache,
  loadProjectMembersSnapshotCached,
  peekProjectMembersSnapshotCached,
} from "./task-api.js";

interface HeaderOptions {
  project: ProjectDto;
  viewKey: string;
  i18n: I18nInstance;
  canManage: boolean;
  currentUserId?: UserId | null;
  workspaceRole?: WorkspaceRole | null;
  favorite: boolean;
  onFavorite: (currentlyFavorited: boolean) => void;
  onSettings: () => void;
  onSaved: () => void;
  onShareChanged?: () => void;
}

const TOOLTIP_ID = "prood-member-tooltip";
const MEMBERS_POPOVER_ID = "prood-project-members-popover";
const NARROW_MEDIA = "(max-width: 760px)";

function roleLabelKey(role: ProjectRole): MessageKey {
  if (role === "admin") return "role.admin";
  if (role === "member") return "role.member";
  return "role.viewer";
}

function isNarrowViewport(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") {
    return false;
  }
  return window.matchMedia(NARROW_MEDIA).matches;
}

/** One per workspace shell. Keeps dialogs/popovers consistent through background task refreshes. */
export class ProjectHeader {
  private current: HeaderOptions | null = null;
  private headerEl: HTMLElement | null = null;
  private star: HTMLButtonElement | null = null;
  private editor: HTMLDialogElement | null = null;
  private shareDialog: ProjectShareDialogHandle | null = null;
  private shareLoading = false;
  private collabEl: HTMLElement | null = null;
  private tooltipEl: HTMLElement | null = null;
  private tooltipTrigger: HTMLElement | null = null;
  private tooltipHideTimer: ReturnType<typeof setTimeout> | undefined;
  private membersOpener: HTMLElement | null = null;
  private memberProjectId: ProjectId | null = null;
  private memberSnapshot: ProjectMemberListResponse | null = null;
  private memberLoadGen = 0;
  private memberRefreshBound = false;
  private mediaQuery: MediaQueryList | null = null;

  private readonly onAdminRefresh = () => {
    const opts = this.current;
    if (!opts) return;
    invalidateProjectMembersCache(opts.project.id);
    this.loadMembers(opts.project.id, true);
    this.shareDialog?.refresh();
  };

  private readonly onMediaChange = () => {
    this.renderCollab();
  };

  private readonly onTooltipEscape = (event: KeyboardEvent) => {
    if (event.key === "Escape" && this.tooltipEl && !this.tooltipEl.hidden) {
      this.hideTooltip(true);
    }
  };

  reset(): void {
    this.memberLoadGen += 1;
    this.memberProjectId = null;
    this.memberSnapshot = null;
    this.hideTooltip(true);
    this.clearTooltipListeners();
    this.unbindRefresh();
    this.editor?.remove();
    this.editor = null;
    this.shareDialog?.close();
    this.shareDialog = null;
    this.shareLoading = false;
    this.membersOpener = null;
    this.headerEl = null;
    this.collabEl = null;
    this.tooltipEl = null;
    this.current = null;
    this.star = null;
  }

  private bindRefresh(): void {
    if (this.memberRefreshBound || typeof document === "undefined") return;
    document.addEventListener("prood:admin-refresh", this.onAdminRefresh);
    document.addEventListener("keydown", this.onTooltipEscape);
    if (typeof window !== "undefined" && typeof window.matchMedia === "function") {
      this.mediaQuery = window.matchMedia(NARROW_MEDIA);
      this.mediaQuery.addEventListener?.("change", this.onMediaChange);
    }
    this.memberRefreshBound = true;
  }

  private unbindRefresh(): void {
    if (!this.memberRefreshBound || typeof document === "undefined") return;
    document.removeEventListener("prood:admin-refresh", this.onAdminRefresh);
    document.removeEventListener("keydown", this.onTooltipEscape);
    this.mediaQuery?.removeEventListener?.("change", this.onMediaChange);
    this.mediaQuery = null;
    this.memberRefreshBound = false;
  }

  private clearTooltipListeners(): void {
    clearTimeout(this.tooltipHideTimer);
    this.tooltipHideTimer = undefined;
    this.tooltipTrigger = null;
  }

  syncFavorite(favorites: readonly UserFavoriteItemDto[]): void {
    const id = this.current?.project.id;
    this.setFavorite(favorites.some((f) => f.targetType === "project" && f.targetId === id));
  }

  private setFavorite(value: boolean): void {
    if (!this.star || !this.current) return;
    const { i18n, project } = this.current;
    const label = i18n.t(value ? "sidebar.favoriteRemove" : "sidebar.favoriteAdd", {
      name: project.name,
    });
    this.star.title = label;
    this.star.setAttribute("aria-label", label);
    this.star.setAttribute("aria-pressed", String(value));
  }

  private memberSummaryLabel(
    member: ProjectMemberDto,
    isLead: boolean,
    t: I18nInstance["t"],
  ): string {
    const role = member.projectRole ?? member.effectiveRole;
    const parts = [member.displayName];
    if (role) parts.push(t(roleLabelKey(role)));
    if (isLead) parts.push(t("projectHeader.lead"));
    if (member.projectRole === null && member.effectiveRole !== null) {
      parts.push(
        t(
          member.workspaceRole === "admin"
            ? "projectHeader.viaWorkspaceAdmin"
            : "projectHeader.viaWorkspace",
        ),
      );
    }
    return parts.join(" · ");
  }

  private positionTooltip(trigger: HTMLElement, tip: HTMLElement): void {
    if (typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("position-area: block-start")) {
      // Anchor positioning styles handle placement when supported.
      return;
    }
    const rect = trigger.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const gap = 6;
    const vw = window.innerWidth || 1024;
    let top = rect.top - tipRect.height - gap;
    if (top < 8) {
      top = rect.bottom + gap;
    }
    const centeredLeft = rect.left + rect.width / 2 - tipRect.width / 2;
    const left = Math.max(8, Math.min(centeredLeft, vw - tipRect.width - 8));
    tip.style.top = `${Math.round(top)}px`;
    tip.style.left = `${Math.round(left)}px`;
  }

  private showTooltip(trigger: HTMLElement, text: string): void {
    const tip = this.tooltipEl;
    if (!tip) return;
    clearTimeout(this.tooltipHideTimer);
    if (this.tooltipTrigger && this.tooltipTrigger !== trigger) {
      this.tooltipTrigger.removeAttribute("aria-describedby");
    }
    this.tooltipTrigger = trigger;
    tip.textContent = text;
    tip.hidden = false;
    trigger.setAttribute("aria-describedby", TOOLTIP_ID);
    if (typeof CSS === "undefined" || typeof CSS.supports !== "function" || !CSS.supports("position-area: block-start")) {
      this.positionTooltip(trigger, tip);
    } else {
      tip.style.top = "";
      tip.style.left = "";
    }
  }

  private scheduleHideTooltip(): void {
    clearTimeout(this.tooltipHideTimer);
    this.tooltipHideTimer = setTimeout(() => {
      this.hideTooltip(false);
    }, 120);
  }

  private hideTooltip(immediate: boolean): void {
    clearTimeout(this.tooltipHideTimer);
    this.tooltipHideTimer = undefined;
    if (this.tooltipTrigger) {
      this.tooltipTrigger.removeAttribute("aria-describedby");
      if (!immediate) this.tooltipTrigger = null;
      else this.tooltipTrigger = null;
    }
    if (this.tooltipEl) {
      this.tooltipEl.hidden = true;
      this.tooltipEl.textContent = "";
    }
  }

  private loadMembers(projectId: ProjectId, force = false): void {
    if (!force) {
      const cached = peekProjectMembersSnapshotCached(projectId);
      if (cached) {
        this.memberProjectId = projectId;
        this.memberSnapshot = cached.snapshot;
        if (cached.fresh) return;
      }
    }
    const gen = ++this.memberLoadGen;
    void loadProjectMembersSnapshotCached(projectId).then((snapshot) => {
      if (
        typeof document === "undefined" ||
        gen !== this.memberLoadGen ||
        this.current?.project.id !== projectId
      ) {
        return;
      }
      const existingPopover = this.collabEl?.querySelector<HTMLElement>(
        `#${MEMBERS_POPOVER_ID}:popover-open`,
      );
      const reopenPopover = Boolean(existingPopover);
      const focusedInsidePopover =
        Boolean(existingPopover) &&
        document.activeElement !== null &&
        existingPopover!.contains(document.activeElement);
      const focusedAction =
        focusedInsidePopover &&
        document.activeElement instanceof HTMLElement &&
        document.activeElement.hasAttribute("data-header-manage-sharing");
      const opener = this.membersOpener;

      if (!snapshot) {
        this.memberSnapshot = null;
        this.renderCollab();
        return;
      }
      this.memberProjectId = projectId;
      this.memberSnapshot = snapshot;
      this.renderCollab();

      if (reopenPopover) {
        const nextPopover = this.collabEl?.querySelector<HTMLElement>(`#${MEMBERS_POPOVER_ID}`);
        if (nextPopover && typeof nextPopover.showPopover === "function") {
          this.membersOpener = opener && opener.isConnected
            ? opener
            : this.collabEl?.querySelector<HTMLElement>("[data-header-member-avatar]") ?? null;
          nextPopover.showPopover();
          if (focusedAction) {
            nextPopover.querySelector<HTMLElement>("[data-header-manage-sharing]")?.focus({ preventScroll: true });
          }
        }
      }
    });
  }

  openShareDialog(returnFocusTo: HTMLElement | null = null): void {
    const opts = this.current;
    if (!opts) return;
    this.openShare(opts, returnFocusTo);
  }

  private openShare(opts: HeaderOptions, returnFocusTo: HTMLElement | null): void {
    if (this.shareDialog?.isOpen() || this.shareLoading || this.current !== opts) return;
    this.shareLoading = true;
    const projectId = opts.project.id;
    const returnAvatarId = returnFocusTo?.getAttribute("data-header-member-avatar");
    const returnOverflow = returnFocusTo?.hasAttribute("data-header-members-overflow") ?? false;
    const resolveReturnFocus = (): HTMLElement | null => {
      const container = this.headerEl;
      if (!container || !container.isConnected) return null;
      if (returnAvatarId) {
        const avatar = container.querySelector<HTMLElement>(
          `[data-header-member-avatar="${CSS.escape(returnAvatarId)}"]`,
        );
        if (avatar) return avatar;
      }
      if (returnOverflow) {
        const overflow = container.querySelector<HTMLElement>("[data-header-members-overflow]");
        if (overflow) return overflow;
      }
      return (
        container.querySelector<HTMLElement>("[data-header-share]") ??
        container.querySelector<HTMLElement>("[data-project-actions]")
      );
    };
    void import("./project-share-dialog.js")
      .then((mod) => {
        this.shareLoading = false;
        if (this.current?.project.id !== projectId) return;
        const currentOpts = this.current;
        this.shareDialog = mod.openProjectShareDialog({
          project: currentOpts.project,
          i18n: currentOpts.i18n,
          canManage: currentOpts.canManage,
          initialSnapshot:
            this.memberProjectId === projectId ? this.memberSnapshot : null,
          returnFocusTo,
          resolveReturnFocus,
          onChanged: () => {
            invalidateProjectMembersCache(projectId);
            if (currentOpts.onShareChanged) currentOpts.onShareChanged();
            else currentOpts.onSaved();
          },
          onSnapshot: (snapshot) => {
            if (this.current?.project.id !== projectId) return;
            this.memberProjectId = projectId;
            this.memberSnapshot = snapshot;
            this.renderCollab();
          },
          onClose: () => {
            this.shareDialog = null;
          },
        });
      })
      .catch(() => {
        this.shareLoading = false;
      });
  }

  private renderCollab(): void {
    const collab = this.collabEl;
    const opts = this.current;
    if (typeof document === "undefined" || !collab || !opts) return;
    const { project, i18n: { t } } = opts;
    const snapshot = this.memberProjectId === project.id ? this.memberSnapshot : null;
    const leadId = snapshot?.leadId ?? null;
    const visibility = snapshot?.visibility ?? project.visibility;
    const { participants, inherited } = partitionProjectMembers(
      snapshot?.members ?? [],
      leadId,
    );
    const maxVisible = isNarrowViewport() ? 2 : 3;
    const { visible, overflowCount } = sliceHeaderAvatars(participants, maxVisible);

    const nodes: (HTMLElement | null)[] = [];
    const popoverLabel = t("projectHeader.members");

    const popover = el(
      "div",
      {
        id: MEMBERS_POPOVER_ID,
        cls: "prood-members-popover",
        attrs: {
          popover: "auto",
          role: "region",
          "aria-label": popoverLabel,
          "data-header-members-popover": project.id,
        },
        on: {
          keydown: (event) => {
            event.stopPropagation();
          },
          toggle: (event) => {
            const state = (event as ToggleEvent).newState;
            if (state === "open") {
              this.hideTooltip(true);
            } else if (state === "closed") {
              const opener = this.membersOpener;
              const active = document.activeElement;
              const focusInside = active && popover.contains(active);
              if (opener && opener.isConnected && (!active || active === document.body || focusInside)) {
                opener.focus({ preventScroll: true });
              }
              this.membersOpener = null;
            }
          },
        },
      },
      el(
        "div",
        { cls: "prood-members-popover-head" },
        el("strong", {
          text: t("projectHeader.membersCount", { count: participants.length }),
        }),
        el("span", {
          cls: "prood-badge",
          text: t(
            visibility === "private"
              ? "project.visibility.private"
              : "project.visibility.workspace",
          ),
        }),
      ),
      participants.length > 0
        ? el(
            "ul",
            { cls: "prood-members-popover-list", attrs: { "data-header-participants-list": true } },
            ...participants.map((member) => {
              const isLead = Boolean(leadId && member.userId === leadId);
              const tone = resolveAvatarColor(member.avatarColor, member.userId);
              const role = member.projectRole ?? member.effectiveRole;
              return el(
                "li",
                {
                  cls: "prood-members-popover-row",
                  attrs: { "data-header-member-row": member.userId },
                },
                el("span", {
                  cls: `prood-member-avatar prood-avatar-tone--${tone}${isLead ? " is-lead" : ""}`,
                  attrs: { "aria-hidden": "true" },
                  text: avatarInitials(member.displayName),
                }),
                el(
                  "div",
                  { cls: "prood-members-popover-person" },
                  el(
                    "span",
                    { cls: "prood-members-popover-name" },
                    member.displayName,
                    isLead &&
                      el("span", {
                        cls: "prood-badge prood-share-lead-badge",
                        text: t("projectHeader.lead"),
                      }),
                  ),
                  el("span", {
                    cls: "prood-members-popover-role",
                    text: [
                      role ? t(roleLabelKey(role)) : "",
                      member.projectRole === null ? t("projectHeader.viaWorkspace") : "",
                      member.outOfOffice?.status === "active" ? t("settings.ooo.status.active") : "",
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  }),
                ),
              );
            }),
          )
        : el("p", {
            cls: "prood-share-hint",
            text: snapshot ? t("projectHeader.noParticipants") : t("admin.loading"),
          }),
      inherited.length > 0 &&
        el(
          "details",
          {
            cls: "prood-members-inherited",
            attrs: { "data-header-inherited-details": true },
          },
          el("summary", {
            text: t("projectHeader.inheritedAccess", { count: inherited.length }),
          }),
          el(
            "ul",
            { cls: "prood-members-popover-list" },
            ...inherited.map((member) => {
              const tone = resolveAvatarColor(member.avatarColor, member.userId);
              const role = member.effectiveRole;
              return el(
                "li",
                { cls: "prood-members-popover-row" },
                el("span", {
                  cls: `prood-member-avatar prood-avatar-tone--${tone}`,
                  attrs: { "aria-hidden": "true" },
                  text: avatarInitials(member.displayName),
                }),
                el(
                  "div",
                  { cls: "prood-members-popover-person" },
                  el("span", { cls: "prood-members-popover-name", text: member.displayName }),
                  el("span", {
                    cls: "prood-members-popover-role",
                    text: [
                      role ? t(roleLabelKey(role)) : "",
                      t(
                        member.workspaceRole === "admin"
                          ? "projectHeader.viaWorkspaceAdmin"
                          : "projectHeader.viaWorkspace",
                      ),
                    ]
                      .filter(Boolean)
                      .join(" · "),
                  }),
                ),
              );
            }),
          ),
        ),
      el(
        "button",
        {
          type: "button",
          cls: "prood-members-popover-action",
          attrs: { "data-header-manage-sharing": true },
          text: t(
            opts.canManage && !project.archivedAt
              ? "projectHeader.manageSharing"
              : "projectHeader.viewSharing",
          ),
          on: {
            click: () => {
              const opener = this.membersOpener;
              if (typeof popover.hidePopover === "function" && popover.matches(":popover-open")) {
                popover.hidePopover();
              }
              this.openShare(opts, opener);
            },
          },
        },
      ),
    );

    if (visible.length > 0) {
      const stack = el("div", {
        cls: "prood-avatar-stack",
        attrs: { "data-header-member-stack": project.id },
      });
      for (const member of visible) {
        const isLead = Boolean(leadId && member.userId === leadId);
        const tone = resolveAvatarColor(member.avatarColor, member.userId);
        const summary = this.memberSummaryLabel(member, isLead, t);
        const btn = el("button", {
          type: "button",
          cls: `prood-member-avatar prood-avatar-tone--${tone}${isLead ? " is-lead" : ""}`,
          attrs: {
            "data-header-member-avatar": member.userId,
            ...(isLead ? { "data-header-member-lead": "true" } : {}),
            "aria-label": summary,
            popovertarget: MEMBERS_POPOVER_ID,
          },
          text: avatarInitials(member.displayName),
          on: {
            click: () => {
              this.membersOpener = btn;
              this.hideTooltip(true);
            },
            pointerenter: () => this.showTooltip(btn, summary),
            pointerleave: () => this.scheduleHideTooltip(),
            focus: () => this.showTooltip(btn, summary),
            blur: () => this.scheduleHideTooltip(),
          },
        });
        stack.append(btn);
      }
      if (overflowCount > 0) {
        const overflowText = `+${overflowCount}`;
        const overflowLabel = t("projectHeader.membersOverflow", { count: overflowCount });
        const overflowBtn = el("button", {
          type: "button",
          cls: "prood-member-avatar prood-member-overflow",
          attrs: {
            "data-header-members-overflow": String(overflowCount),
            "aria-label": overflowLabel,
            popovertarget: MEMBERS_POPOVER_ID,
          },
          text: overflowText,
          on: {
            click: () => {
              this.membersOpener = overflowBtn;
              this.hideTooltip(true);
            },
            pointerenter: () => this.showTooltip(overflowBtn, overflowLabel),
            pointerleave: () => this.scheduleHideTooltip(),
            focus: () => this.showTooltip(overflowBtn, overflowLabel),
            blur: () => this.scheduleHideTooltip(),
          },
        });
        stack.append(overflowBtn);
      }
      nodes.push(stack);
    }

    const shareBtn = el(
      "button",
      {
        type: "button",
        cls: "prood-header-share-btn",
        attrs: {
          "data-header-share": project.id,
          "aria-haspopup": "dialog",
          "aria-label": t("projectHeader.share"),
          title: t("projectHeader.share"),
        },
        on: { click: () => this.openShare(opts, shareBtn) },
      },
      createNavIcon("share", 14),
      el("span", { cls: "prood-header-share-label", text: t("projectHeader.share") }),
    );

    const tooltip = el("div", {
      id: TOOLTIP_ID,
      cls: "prood-member-tooltip",
      attrs: { role: "tooltip", hidden: true },
      on: {
        pointerenter: () => {
          clearTimeout(this.tooltipHideTimer);
        },
        pointerleave: () => this.scheduleHideTooltip(),
      },
    });
    this.tooltipEl = tooltip;

    // A member refresh can arrive after the dialog has returned focus to Share.
    // Only restore it if the user is still on this header's button.
    const shareFocused = collab.querySelector("[data-header-share]") === document.activeElement;
    nodes.push(popover, shareBtn, tooltip);
    collab.replaceChildren(...nodes.filter((n): n is HTMLElement => n !== null));
    if (shareFocused) shareBtn.focus({ preventScroll: true });
  }

  render(opts: HeaderOptions): HTMLElement {
    const { project, i18n: { t } } = opts;
    const editable = opts.canManage && !project.archivedAt && !project.deletedAt;
    const projectChanged = this.current?.project.id !== project.id;
    if (projectChanged) {
      this.reset();
    } else if (!editable) {
      this.editor?.remove();
      this.editor = null;
    }
    this.current = opts;
    this.bindRefresh();
    this.shareDialog?.syncProject(project, opts.canManage);

    const star = el(
      "button",
      {
        cls: "prood-icon-btn",
        attrs: { "data-header-favorite": project.id },
        on: { click: () => opts.onFavorite(star.getAttribute("aria-pressed") === "true") },
      },
      createNavIcon("star", 16),
    );
    this.star = star;
    this.setFavorite(opts.favorite);

    const label = t("projectHeader.menu");
    const toggle = el(
      "button",
      {
        cls: "prood-icon-btn",
        attrs: {
          title: label,
          "aria-label": label,
          "data-project-actions": project.id,
          popovertarget: "prood-project-menu",
        },
      },
      createNavIcon("chevron-down"),
    );
    const linkLabel = t("projectHeader.copy");
    const feedback = el("span", { attrs: { role: "status" }, text: linkLabel });
    const copy = async () => {
      // A project link must not share task, filter, or personal view state.
      const url = new URL("/", location.origin);
      url.searchParams.set("workspace", project.workspaceId);
      url.searchParams.set("project", project.id);
      const ok = await copyTextToClipboard(url.href);
      feedback.textContent = t(ok ? "copy.copied" : "copy.failed");
    };
    const menu = el(
      "div",
      {
        id: "prood-project-menu",
        cls: "prood-project-menu",
        attrs: { popover: "auto", role: "group", "aria-label": label },
        on: {
          beforetoggle: () => {
            feedback.textContent = linkLabel;
          },
          keydown: (event) => event.stopPropagation(),
        },
      },
      el("div", {
        cls: "prood-project-meta-line",
        attrs: { "data-project-kind": project.kind },
        text: [
          t(project.kind === "development" ? "project.kind.development" : "project.kind.general"),
          t(
            project.visibility === "private"
              ? "project.visibility.private"
              : "project.visibility.workspace",
          ),
        ].join(" · "),
      }),
      editable &&
        el("button", {
          attrs: { "data-header-edit": true, "aria-haspopup": "dialog" },
          text: t("projectHeader.edit"),
          on: {
            click: () => {
              menu.hidePopover();
              this.edit(opts, false);
            },
          },
        }),
      el("button", { attrs: { "data-header-copy": true }, on: { click: () => void copy() } }, feedback),
      el("button", {
        attrs: { "data-header-reports": true, "aria-haspopup": "dialog" },
        text: t("planning.reports"),
        on: {
          click: () => {
            menu.hidePopover();
            void import("./planning.js").then((m) => m.reports(project, opts.i18n));
          },
        },
      }),
      editable &&
        el("button", {
          attrs: { "data-header-portfolios": true, "aria-haspopup": "dialog" },
          text: t("pf.membership"),
          on: {
            click: () => {
              menu.hidePopover();
              void import("./portfolio-editors.js").then((m) => m.membership(project, opts.i18n));
            },
          },
        }),
      editable &&
        el("button", {
          attrs: { "data-header-request-form": true, "aria-haspopup": "dialog" },
          text: t("planning.form"),
          on: {
            click: () => {
              menu.hidePopover();
              void import("./planning.js").then((m) => m.reports(project, opts.i18n, true));
            },
          },
        }),
      el("button", {
        attrs: { "data-header-settings": true },
        text: t("projectHeader.settings"),
        on: {
          click: () => {
            menu.hidePopover();
            opts.onSettings();
          },
        },
      }),
    );
    menu.querySelector("button")?.setAttribute("autofocus", "");
    const status = project.projectStatus;
    const statusText = status ? t(`project.status.${status}`) : t("projectHeader.status");
    const badge =
      status &&
      el("span", {
        cls: "prood-project-status-badge",
        attrs: { "data-project-status-badge": true, "data-project-status": status },
        text: statusText,
      });

    const collab = el("div", {
      cls: "prood-header-collab",
      attrs: { "data-header-collab": project.id },
    });
    this.collabEl = collab;

    const header = el(
      "div",
      {
        cls: "prood-project-header",
        attrs: { "data-project-header": project.id, "data-header-view": opts.viewKey },
      },
      project.color || project.icon ? projectMark(project) : null,
      el("h1", { cls: "prood-view-title", attrs: { title: project.name }, text: project.name }),
      toggle,
      menu,
      star,
      editable
        ? el(
            "button",
            {
              cls: "prood-header-status",
              attrs: {
                "data-header-status": true,
                "aria-haspopup": "dialog",
                title: t("projectHeader.status"),
              },
              on: { click: () => this.edit(opts, true) },
            },
            badge ?? statusText,
          )
        : badge,
      project.devSettings &&
        el("code", {
          cls: "prood-key-badge",
          attrs: { "data-project-prefix": project.devSettings.prefix },
          text: project.devSettings.prefix,
        }),
      collab,
    );
    this.headerEl = header;

    if (projectChanged || this.memberProjectId !== project.id) {
      this.loadMembers(project.id);
    } else if (!peekProjectMembersSnapshotCached(project.id)?.fresh) {
      this.loadMembers(project.id);
    }
    this.renderCollab();

    header.addEventListener("pointerdown", (event) => {
      if (event.button === 0 && (event.target as Element).closest("button")) {
        holdRender(header, "press");
      }
    });
    return header;
  }

  private edit(opts: HeaderOptions, focusStatus: boolean): void {
    if (this.editor || this.current !== opts) return;
    const { project, i18n: { t } } = opts;
    const name = el("input", {
      cls: "prood-input",
      id: "prood-header-name",
      val: project.name,
      required: true,
      attrs: { maxlength: MAX_PROJECT_NAME_LENGTH, autofocus: !focusStatus },
    });
    let color: ProjectColor | "" = project.color ?? "";
    const palette = projectColorPicker(t, color, false, (value) => {
      color = value;
    });
    const status = el(
      "select",
      {
        cls: "prood-select",
        id: "prood-header-status",
        attrs: { autofocus: focusStatus },
      },
      ...(["", ...PROJECT_HEALTH_STATUSES] as const).map((value) =>
        el("option", {
          val: value,
          selected: (project.projectStatus ?? "") === value,
          text: t(value ? `project.status.${value}` : "project.status.none"),
        }),
      ),
    );
    const error = el("p", { cls: "prood-auth-feedback", attrs: { role: "alert", hidden: true } });
    const save = el("button", { type: "submit", cls: "prood-btn-primary", text: t("action.save") });
    let pending = false;
    let composing = false;
    const cancel = () => {
      if (pending) return;
      dialog.close();
      dialog.remove();
      this.editor = null;
      const trigger = focusStatus ? "[data-header-status]" : "[data-project-actions]";
      this.headerEl?.querySelector<HTMLElement>(trigger)?.focus();
    };
    const cancelButton = el("button", {
      cls: "prood-btn-secondary",
      text: t("action.cancel"),
      on: { click: cancel },
    });
    const submit = async () => {
      if (composing || pending || save.disabled || this.editor !== dialog) return;
      const title = name.value.trim();
      if (!title) {
        name.focus();
        error.textContent = t("error.validation");
        error.hidden = false;
        return;
      }
      const projectStatus = (status.value || null) as ProjectHealthStatus | null;
      const newColor = color || null;
      if (
        title === project.name &&
        projectStatus === project.projectStatus &&
        newColor === project.color
      ) {
        cancel();
        return;
      }
      pending = true;
      name.disabled = palette.disabled = status.disabled = save.disabled = cancelButton.disabled = true;
      const response = await updateProject(project.id, {
        expectedVersion: project.version,
        name: title,
        color: newColor,
        projectStatus,
      });
      if (this.editor !== dialog) return;
      pending = false;
      if (!response.ok) {
        const message = t(response.messageKey as MessageKey);
        error.textContent =
          response.status === 409
            ? t("error.conflict")
            : message === response.messageKey
              ? t("error.generic")
              : message;
        error.hidden = false;
        name.disabled = palette.disabled = status.disabled = cancelButton.disabled = false;
        save.disabled = response.status === 409;
        if (response.status === 409) opts.onSaved();
        return;
      }
      cancel();
      opts.onSaved();
    };
    const dialog = el(
      "dialog",
      {
        cls: "prood-project-dialog",
        attrs: { "data-project-editor": project.id, "aria-labelledby": "prood-editor-title" },
        on: {
          compositionstart: () => {
            composing = true;
          },
          compositionend: () => {
            composing = false;
          },
          cancel: (event) => {
            event.preventDefault();
            cancel();
          },
          keydown: (event) => {
            event.stopPropagation();
            const key = event as KeyboardEvent;
            if (key.key === "Enter" && (composing || isImeComposing(key))) key.preventDefault();
          },
        },
      },
      el("h2", { id: "prood-editor-title", text: t("settings.projectGeneralTitle") }),
      el(
        "form",
        {
          on: {
            submit: (event) => {
              event.preventDefault();
              void submit();
            },
          },
        },
        fieldGroup(name.id, t("settings.projectNameLabel"), name),
        palette,
        fieldGroup(status.id, t("settings.projectHealthStatusLabel"), status),
        error,
        el("div", { cls: "prood-actions" }, cancelButton, save),
      ),
    );
    this.editor = dialog;
    document.body.append(dialog);
    dialog.showModal();
  }
}
