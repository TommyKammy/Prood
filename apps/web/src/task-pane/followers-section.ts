import type { ProjectMemberDto, TaskFollowerDto } from "@prood/contracts";
import type { UserId } from "@prood/domain";
import { el } from "../dom.js";
import {
  addTaskFollower,
  listTaskFollowers,
  loadProjectMembersCached,
  removeTaskFollower,
  setMyTaskFollow,
} from "../task-api.js";
import type { TaskPaneSectionHost } from "./types.js";

/** Manages the compact task followers strip inside the task detail pane. */
export class TaskPaneFollowersSection {
  private followers: TaskFollowerDto[] = [];
  private isFollowing = false;
  private loaded = false;
  private loading = false;
  private loadError = "";
  private busy = false;
  private expanded = false;
  private pickerOpen = false;
  private members: ProjectMemberDto[] = [];
  private membersLoading = false;
  private loadSeq = 0;
  private mutationSeq = 0;
  private membersSeq = 0;
  private pendingFocusSelector: string | null = null;
  private dismissListenersAttached = false;

  private readonly onDocKeydown = (ev: KeyboardEvent): void => {
    if (ev.key === "Escape" && this.pickerOpen) {
      ev.preventDefault();
      ev.stopPropagation();
      this.closePicker("[data-task-pane-follower-add]");
    }
  };

  private readonly onDocPointerDown = (ev: PointerEvent): void => {
    if (!this.pickerOpen) return;
    const target = ev.target as Node | null;
    if (!target) return;
    const container = this.host.element.querySelector(
      "[data-task-pane-followers]",
    );
    if (!container) return;
    const picker = container.querySelector("[data-task-pane-follower-picker]");
    const addBtn = container.querySelector("[data-task-pane-follower-add]");
    if (picker?.contains(target) || addBtn?.contains(target)) return;
    // Remove only the picker so pressed follower controls remain attached and
    // still receive their subsequent click event on the first click.
    this.pickerOpen = false;
    this.membersLoading = false;
    this.membersSeq += 1;
    this.syncDismissListeners();
    picker?.remove();
    addBtn?.setAttribute("aria-expanded", "false");
  };

  constructor(private readonly host: TaskPaneSectionHost) {}

  private syncDismissListeners(): void {
    if (typeof document === "undefined") return;
    if (this.pickerOpen && !this.dismissListenersAttached) {
      document.addEventListener("keydown", this.onDocKeydown, true);
      document.addEventListener("pointerdown", this.onDocPointerDown, true);
      this.dismissListenersAttached = true;
    } else if (!this.pickerOpen && this.dismissListenersAttached) {
      document.removeEventListener("keydown", this.onDocKeydown, true);
      document.removeEventListener("pointerdown", this.onDocPointerDown, true);
      this.dismissListenersAttached = false;
    }
  }

  private closePicker(restoreFocusSelector?: string): void {
    this.pickerOpen = false;
    this.membersLoading = false;
    this.membersSeq += 1;
    this.syncDismissListeners();
    if (restoreFocusSelector) {
      this.pendingFocusSelector = restoreFocusSelector;
    }
    this.render();
  }

  resetForProjectChange(): void {
    this.members = [];
    this.loadError = "";
    this.pickerOpen = false;
    this.membersLoading = false;
    this.membersSeq += 1;
    this.syncDismissListeners();
    this.render();
  }

  destroy(): void {
    this.pickerOpen = false;
    this.syncDismissListeners();
  }

  private setBannerNotice(message: string): void {
    this.host.setError("");
    this.host.setNotice(message);
    this.host.renderBanners();
  }

  private setBannerError(message: string): void {
    this.host.setNotice("");
    this.host.setError(message);
    this.host.renderBanners();
  }

  private captureFocusSelector(container: Element): string | null {
    if (typeof document === "undefined") return null;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !container.contains(active)) {
      return null;
    }
    const attrs = [
      "data-task-pane-follow-toggle",
      "data-task-pane-follower-add",
      "data-task-pane-follower-select",
      "data-quick-follower",
      "data-task-pane-follower-remove",
      "data-task-pane-followers-retry",
    ];
    for (const attr of attrs) {
      const val = active.getAttribute(attr);
      if (val !== null) {
        if (val === "") return `[${attr}]`;
        const escaped = val.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
        return `[${attr}="${escaped}"]`;
      }
    }
    return null;
  }

  async load(): Promise<void> {
    if (!this.host.getState()) return;
    const seq = ++this.loadSeq;
    const mutAtStart = this.mutationSeq;
    this.loading = true;
    this.render();
    const wsId =
      this.host.opts.workspaceId ?? this.host.getProject().workspaceId;
    const res = await listTaskFollowers(this.host.opts.taskId, wsId);
    if (
      this.host.isDestroyed() ||
      !this.host.getState() ||
      seq !== this.loadSeq ||
      mutAtStart !== this.mutationSeq
    ) {
      return;
    }
    this.loading = false;
    if (res.ok && Array.isArray(res.data?.followers)) {
      this.loaded = true;
      this.loadError = "";
      this.followers = res.data.followers;
      this.isFollowing = Boolean(res.data.isFollowing);
    } else {
      // Leave `this.loaded` unchanged so an initial load failure never enables
      // the follow toggle with a stale default `isFollowing = false`.
      this.loadError = this.host.t("error.generic");
    }
    this.render();
  }

  private async toggleSelf(): Promise<void> {
    if (!this.loaded || this.busy || this.host.isDeleted()) return;
    this.pendingFocusSelector = "[data-task-pane-follow-toggle]";
    this.busy = true;
    this.render();
    const mut = ++this.mutationSeq;
    const wsId =
      this.host.opts.workspaceId ?? this.host.getProject().workspaceId;
    try {
      const res = await setMyTaskFollow(
        this.host.opts.taskId,
        !this.isFollowing,
        wsId,
      );
      if (this.host.isDestroyed() || mut !== this.mutationSeq) return;
      if (res.ok && Array.isArray(res.data?.followers)) {
        // Invalidate any load that started before or during this mutation so
        // stale pre-mutation GET responses cannot overwrite the saved state.
        this.loadSeq += 1;
        this.loading = false;
        this.loadError = "";
        this.loaded = true;
        this.followers = res.data.followers;
        this.isFollowing = Boolean(res.data.isFollowing);
      } else if (!res.ok) {
        this.setBannerError(this.host.t("error.generic"));
      }
    } finally {
      if (!this.host.isDestroyed() && mut === this.mutationSeq) {
        this.busy = false;
        this.host.onMutationSettled?.();
        this.render();
      }
    }
  }

  private async openPicker(): Promise<void> {
    if (!this.host.canWrite() || this.host.isDeleted()) return;
    if (this.pickerOpen) {
      this.closePicker("[data-task-pane-follower-add]");
      return;
    }
    this.pickerOpen = true;
    this.membersLoading = true;
    this.syncDismissListeners();
    this.render();
    const project = this.host.getProject();
    const projectId = project.id;
    const seq = ++this.membersSeq;
    try {
      const members = await loadProjectMembersCached(projectId);
      if (
        this.host.isDestroyed() ||
        !this.pickerOpen ||
        seq !== this.membersSeq ||
        this.host.getProject().id !== projectId
      ) {
        return;
      }
      this.members = members;
      this.membersLoading = false;
      this.pendingFocusSelector = "[data-task-pane-follower-select]";
      this.render();
    } catch {
      if (
        this.host.isDestroyed() ||
        !this.pickerOpen ||
        seq !== this.membersSeq
      ) {
        return;
      }
      this.membersLoading = false;
      this.render();
    }
  }

  private async addMember(userId: UserId): Promise<void> {
    if (this.busy || !this.host.canWrite() || this.host.isDeleted()) return;
    this.pickerOpen = false;
    this.membersLoading = false;
    this.membersSeq += 1;
    this.syncDismissListeners();
    this.pendingFocusSelector = "[data-task-pane-follower-add]";
    this.busy = true;
    this.render();
    const mut = ++this.mutationSeq;
    const wsId =
      this.host.opts.workspaceId ?? this.host.getProject().workspaceId;
    try {
      const res = await addTaskFollower(this.host.opts.taskId, userId, wsId);
      if (this.host.isDestroyed() || mut !== this.mutationSeq) return;
      if (res.ok && Array.isArray(res.data?.followers)) {
        this.loadSeq += 1;
        this.loading = false;
        this.loadError = "";
        this.loaded = true;
        this.followers = res.data.followers;
        this.isFollowing = Boolean(res.data.isFollowing);
        this.setBannerNotice(this.host.t("taskPane.followerAdded"));
      } else if (!res.ok) {
        this.setBannerError(this.host.t("error.generic"));
        if (!this.loaded || this.loading) {
          this.loading = false;
          void this.load();
        }
      }
    } finally {
      if (!this.host.isDestroyed() && mut === this.mutationSeq) {
        this.busy = false;
        this.host.onMutationSettled?.();
        this.render();
      }
    }
  }

  private async removeMember(userId: UserId): Promise<void> {
    if (this.busy || this.host.isDeleted()) return;
    const canRemove =
      this.host.canWrite() || userId === this.host.opts.currentUserId;
    if (!canRemove) return;
    this.pendingFocusSelector = "[data-task-pane-follow-toggle]";
    this.busy = true;
    this.render();
    const mut = ++this.mutationSeq;
    const wsId =
      this.host.opts.workspaceId ?? this.host.getProject().workspaceId;
    try {
      const res = await removeTaskFollower(this.host.opts.taskId, userId, wsId);
      if (this.host.isDestroyed() || mut !== this.mutationSeq) return;
      if (res.ok && Array.isArray(res.data?.followers)) {
        this.loadSeq += 1;
        this.loading = false;
        this.loadError = "";
        this.loaded = true;
        this.followers = res.data.followers;
        this.isFollowing = Boolean(res.data.isFollowing);
        this.setBannerNotice(this.host.t("taskPane.followerRemoved"));
      } else if (!res.ok) {
        this.setBannerError(this.host.t("error.generic"));
        if (!this.loaded || this.loading) {
          this.loading = false;
          void this.load();
        }
      }
    } finally {
      if (!this.host.isDestroyed() && mut === this.mutationSeq) {
        this.busy = false;
        this.host.onMutationSettled?.();
        this.render();
      }
    }
  }

  hasPendingMutation() { return this.busy; }

  render(): void {
    if (typeof document === "undefined") return;
    const container = this.host.element.querySelector(
      "[data-task-pane-followers]",
    );
    if (!container) return;
    const preservedFocus =
      this.pendingFocusSelector ?? this.captureFocusSelector(container);
    // Keep pendingFocusSelector across disabled busy renders so focus returns
    // to the target control once the mutation finishes.
    if (!this.busy) {
      this.pendingFocusSelector = null;
    }

    const t = this.host.t;
    const canEdit = this.host.canWrite() && !this.host.isDeleted();
    const followerIdSet = new Set(this.followers.map((f) => f.userId));
    const candidates = this.members.filter(
      (m) => !followerIdSet.has(m.userId),
    );

    const chips = this.followers.map((follower) =>
      el(
        "span",
        {
          cls: "prood-follower-chip",
          attrs: {
            "data-task-pane-follower-chip": follower.userId,
            title: follower.email,
          },
        },
        el("button", {
          cls: "prood-follower-chip-name",
          text: follower.displayName,
          attrs: {
            "data-quick-follower": follower.userId,
            "data-initial": [...follower.displayName][0],
            "aria-expanded": String(this.expanded),
            title: follower.displayName,
          },
          on: { click: () => { this.expanded = !this.expanded; this.render(); } },
        }),
        this.expanded && canEdit && follower.userId !== this.host.opts.currentUserId
          ? el("button", {
              type: "button",
              cls: "prood-follower-chip-remove",
              text: "×",
              disabled: this.busy,
              attrs: {
                "data-task-pane-follower-remove": follower.userId,
                "aria-label": t("taskPane.removeFollower", {
                  name: follower.displayName,
                }),
              },
              on: { click: () => void this.removeMember(follower.userId) },
            })
          : null,
      ),
    );

    const picker =
      canEdit && this.pickerOpen
        ? el(
            "div",
            {
              cls: "prood-follower-picker",
              attrs: { "data-task-pane-follower-picker": true },
            },
            this.membersLoading
              ? el("span", { cls: "prood-count", text: t("auth.loading") })
              : candidates.length > 0
                ? el(
                    "select",
                    {
                      cls: "prood-input prood-select-compact",
                      disabled: this.busy,
                      attrs: {
                        "data-task-pane-follower-select": true,
                        "aria-label": t("taskPane.addFollower"),
                      },
                      on: {
                        change: (ev) => {
                          const target = ev.currentTarget as HTMLSelectElement;
                          if (target.value) {
                            void this.addMember(target.value as UserId);
                          }
                        },
                      },
                    },
                    el("option", { val: "", text: t("taskPane.addFollower") }),
                    ...candidates.map((m) =>
                      el("option", {
                        val: m.userId,
                        text: `${m.displayName} (${m.email})`,
                      }),
                    ),
                  )
                : el("span", {
                    cls: "prood-count",
                    text: t("taskPane.followersAllAdded"),
                  }),
          )
        : null;

    container.replaceChildren(
      el(
        "div",
        { cls: "prood-pane-followers-head" },
        el("span", {
          cls: "prood-pane-followers-label",
          text: t("taskPane.followers"),
        }),
        el("span", {
          cls: "prood-section-count",
          attrs: {
            "data-task-pane-followers-count": String(this.followers.length),
          },
          text: String(this.followers.length),
        }),
        el(
          "div",
          { cls: "prood-pane-followers-actions" },
          el("button", {
            type: "button",
            cls:
              "prood-btn-secondary prood-btn-compact" +
              (this.isFollowing ? " is-active" : ""),
            disabled: !this.loaded || this.busy || this.host.isDeleted(),
            attrs: {
              "data-task-pane-follow-toggle": true,
              "aria-pressed": String(this.isFollowing),
              ...(this.isFollowing
                ? { "aria-label": t("taskPane.unfollow") }
                : {}),
            },
            text: this.isFollowing
              ? t("taskPane.following")
              : t("taskPane.follow"),
            on: { click: () => void this.toggleSelf() },
          }),
          canEdit
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: this.busy,
                attrs: {
                  "data-task-pane-follower-add": true,
                  "aria-expanded": String(this.pickerOpen),
                  "aria-label": t("taskPane.addFollower"),
                },
                text: "+",
                on: { click: () => void this.openPicker() },
              })
            : null,
        ),
      ),
      el(
        "div",
        { cls: "prood-pane-followers-list" },
        ...(chips.length > 0
          ? chips
          : this.loaded && !this.loadError
            ? [
                el("span", {
                  cls: "prood-count",
                  text: t("taskPane.followersEmpty"),
                }),
              ]
            : []),
        ...(this.loadError
          ? [
              el("span", {
                cls: "prood-count prood-error-text",
                attrs: { "data-task-pane-followers-error": true },
                text: this.loadError,
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: this.loading,
                attrs: { "data-task-pane-followers-retry": true },
                text: t("workbench.retry"),
                on: { click: () => void this.load() },
              }),
            ]
          : []),
      ),
      ...(picker ? [picker] : []),
    );

    if (preservedFocus) {
      const target = container.querySelector<HTMLElement>(preservedFocus);
      if (target && !target.hasAttribute("disabled")) {
        target.focus({ preventScroll: true });
        this.pendingFocusSelector = null;
      }
    }
  }
}
