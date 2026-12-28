import type {
  UpdateUserOutOfOfficeRequest,
  UpdateUserOutOfOfficeResponse,
  UpdateUserProfileRequest,
  UserProfileDto,
  UserProfileResponse,
  WorkspaceMemberDto,
} from "@prood/contracts";
import {
  AVATAR_COLORS,
  MAX_OOO_MESSAGE_LENGTH,
  MAX_USER_BIO_LENGTH,
  MAX_USER_DEPARTMENT_LENGTH,
  MAX_USER_DISPLAY_NAME_LENGTH,
  MAX_USER_TITLE_LENGTH,
  type AvatarColor,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { listWorkspaceMembers } from "./admin-api.js";
import { ADMIN_SETTINGS_REFRESH_EVENT } from "./admin-settings-section.js";
import { apiRequest } from "./api.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import { translateApiError, type I18nInstance, type MessageKey } from "./i18n/messages.js";
import { captureFocusState, restoreFocusState } from "./realtime.js";

export interface ProfileOooSectionOptions {
  userId?: UserId;
  workspaceId?: WorkspaceId;
  i18n: I18nInstance;
  onRefreshSession?: () => void;
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function formatDateTimeLocal(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}T${pad2(date.getHours())}:${pad2(date.getMinutes())}`;
}

function isoToLocalInput(iso: string | null): string {
  if (!iso) return "";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return "";
  return formatDateTimeLocal(date);
}

function localInputToIso(value: string): string | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const date = new Date(trimmed);
  if (Number.isNaN(date.getTime())) return null;
  return date.toISOString();
}

const AVATAR_COLOR_KEY: Record<AvatarColor, MessageKey> = {
  slate: "settings.profile.avatarColor.slate",
  blue: "settings.profile.avatarColor.blue",
  emerald: "settings.profile.avatarColor.emerald",
  amber: "settings.profile.avatarColor.amber",
  rose: "settings.profile.avatarColor.rose",
  violet: "settings.profile.avatarColor.violet",
  teal: "settings.profile.avatarColor.teal",
  indigo: "settings.profile.avatarColor.indigo",
};

const OOO_STATUS_KEY: Record<UserProfileDto["outOfOffice"]["status"], MessageKey> = {
  off: "settings.ooo.status.off",
  scheduled: "settings.ooo.status.scheduled",
  active: "settings.ooo.status.active",
  expired: "settings.ooo.status.expired",
};

class ProfileOooSection {
  readonly root: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly status: HTMLDivElement;
  private readonly body: HTMLDivElement;
  private i18n: I18nInstance;
  private renderedLocale: string;
  private loadSeq = 0;
  private loading = true;
  private savingProfile = false;
  private savingOoo = false;
  private profileDirty = false;
  private oooDirty = false;
  private isComposing = false;
  private pendingRenderAfterCompose = false;
  private error = "";
  private notice = "";
  private members: WorkspaceMemberDto[] = [];
  private profileVersion = "";
  private oooVersion = "";
  private profile: UserProfileDto | null = null;

  private displayNameDraft = "";
  private titleDraft = "";
  private departmentDraft = "";
  private bioDraft = "";
  private timezoneDraft = "";
  private avatarColorDraft: AvatarColor | "" = "";

  private oooEnabledDraft = false;
  private oooStartsAtDraft = "";
  private oooEndsAtDraft = "";
  private oooMessageDraft = "";
  private oooDelegateToDraft: UserId | "" = "";

  constructor(private options: ProfileOooSectionOptions) {
    this.i18n = options.i18n;
    this.renderedLocale = options.i18n.getLocale();

    this.heading = el("h2", {
      id: "prood-profile-ooo-heading",
      cls: "prood-view-subtitle",
      text: this.t("settings.profile.title"),
    });
    this.status = el("div");
    this.body = el("div", {
      attrs: { "data-profile-ooo-body": true },
    });
    this.root = el(
      "section",
      {
        cls: "prood-panel",
        attrs: {
          "aria-labelledby": "prood-profile-ooo-heading",
          "data-profile-ooo-section": true,
        },
      },
      this.heading,
      this.status,
      this.body,
    );

    this.root.addEventListener("compositionstart", () => {
      this.isComposing = true;
    });
    this.root.addEventListener("compositionend", () => {
      this.isComposing = false;
      if (this.pendingRenderAfterCompose) {
        this.pendingRenderAfterCompose = false;
        this.render();
      }
    });

    void this.load();
  }

  private t(key: MessageKey, params?: Record<string, string | number>): string {
    return this.i18n.t(key, params);
  }

  matchesScope(options: ProfileOooSectionOptions): boolean {
    return (
      this.options.userId === options.userId &&
      this.options.workspaceId === options.workspaceId
    );
  }

  update(next: ProfileOooSectionOptions): void {
    this.options = next;
    this.i18n = next.i18n;
    const nextLocale = next.i18n.getLocale();
    if (nextLocale !== this.renderedLocale) {
      this.renderedLocale = nextLocale;
      this.render();
    }
  }

  refresh(): void {
    void this.load({ silent: true });
  }

  private syncProfileDraftsFromProfile(profile: UserProfileDto): void {
    this.profileVersion = profile.updatedAt;
    this.profile = profile;
    this.profileDirty = false;
    this.displayNameDraft = profile.displayName;
    this.titleDraft = profile.title ?? "";
    this.departmentDraft = profile.department ?? "";
    this.bioDraft = profile.bio ?? "";
    this.timezoneDraft = profile.timezone ?? "";
    this.avatarColorDraft = profile.avatarColor ?? "";
  }

  private syncOooDraftsFromProfile(profile: UserProfileDto): void {
    this.oooVersion = profile.updatedAt;
    this.profile = profile;
    this.oooDirty = false;
    this.oooEnabledDraft = profile.outOfOffice.enabled;
    this.oooStartsAtDraft = isoToLocalInput(profile.outOfOffice.startsAt);
    this.oooEndsAtDraft = isoToLocalInput(profile.outOfOffice.endsAt);
    this.oooMessageDraft = profile.outOfOffice.message ?? "";
    this.oooDelegateToDraft = profile.outOfOffice.delegatedToUserId ?? "";
  }

  private syncDraftsFromProfile(profile: UserProfileDto): void {
    this.syncProfileDraftsFromProfile(profile);
    this.syncOooDraftsFromProfile(profile);
  }

  private async load(options?: { silent?: boolean }): Promise<void> {
    const seq = ++this.loadSeq;
    const expectedUserId = this.options.userId;
    const expectedWorkspaceId = this.options.workspaceId;
    const silent = options?.silent === true && !this.loading;
    if (!silent) {
      this.loading = true;
      this.error = "";
      this.render();
    }

    const wsQuery = expectedWorkspaceId
      ? `?workspaceId=${encodeURIComponent(expectedWorkspaceId)}`
      : "";
    const [profileRes, membersRes] = await Promise.all([
      apiRequest<UserProfileResponse>(`/api/v1/me/profile${wsQuery}`),
      expectedWorkspaceId
        ? listWorkspaceMembers(expectedWorkspaceId)
        : Promise.resolve(null),
    ]);
    if (
      seq !== this.loadSeq ||
      this.options.userId !== expectedUserId ||
      this.options.workspaceId !== expectedWorkspaceId
    ) {
      return;
    }

    this.loading = false;
    if (profileRes.ok && profileRes.data?.profile) {
      const nextProfile = profileRes.data.profile;
      this.profile = nextProfile;
      if (!silent || !this.profileDirty) {
        this.syncProfileDraftsFromProfile(nextProfile);
      }
      if (!silent || !this.oooDirty) {
        this.syncOooDraftsFromProfile(nextProfile);
      }
      if (silent) {
        this.error = "";
      }
    } else if (!profileRes.ok) {
      this.error = translateApiError(this.i18n, profileRes.messageKey);
    }
    if (membersRes && membersRes.ok) {
      this.members = membersRes.data.members;
    } else if (!expectedWorkspaceId) {
      this.members = [];
    }
    this.render();
  }

  private async saveProfile(): Promise<void> {
    if (this.savingProfile) return;
    const expectedUserId = this.options.userId;
    const expectedWorkspaceId = this.options.workspaceId;
    this.savingProfile = true;
    this.error = "";
    this.notice = "";
    this.render();

    const payload: UpdateUserProfileRequest = {
      expectedUpdatedAt: this.profileVersion,
      displayName: this.displayNameDraft,
      title: this.titleDraft.trim() || null,
      department: this.departmentDraft.trim() || null,
      bio: this.bioDraft.trim() || null,
      timezone: this.timezoneDraft.trim() || null,
      avatarColor: this.avatarColorDraft || null,
    };
    const wsQuery = expectedWorkspaceId
      ? `?workspaceId=${encodeURIComponent(expectedWorkspaceId)}`
      : "";
    const res = await apiRequest<UserProfileResponse>(
      `/api/v1/me/profile${wsQuery}`,
      "PATCH",
      payload,
    );
    if (
      this.options.userId !== expectedUserId ||
      this.options.workspaceId !== expectedWorkspaceId
    ) {
      return;
    }
    this.savingProfile = false;
    if (!res.ok) {
      this.error = translateApiError(this.i18n, res.messageKey);
      this.render();
      return;
    }
    if (this.oooVersion === payload.expectedUpdatedAt) this.oooVersion = res.data.profile.updatedAt;
    this.syncProfileDraftsFromProfile(res.data.profile);
    this.notice = this.t("settings.profile.saved");
    this.options.onRefreshSession?.();
    this.dispatchWorkspaceRefresh();
    this.render();
  }

  private async saveOutOfOffice(): Promise<void> {
    if (this.savingOoo) return;
    const expectedUserId = this.options.userId;
    const expectedWorkspaceId = this.options.workspaceId;

    const startsAt = localInputToIso(this.oooStartsAtDraft);
    const endsAt = localInputToIso(this.oooEndsAtDraft);
    if ((this.oooStartsAtDraft.trim() && !startsAt) || (this.oooEndsAtDraft.trim() && !endsAt)) {
      this.error = this.t("settings.delegations.error.invalidPeriod");
      this.render();
      return;
    }
    if ((startsAt && !endsAt) || (!startsAt && endsAt)) {
      this.error = this.t("settings.delegations.error.invalidPeriod");
      this.render();
      return;
    }
    if (startsAt && endsAt && Date.parse(startsAt) >= Date.parse(endsAt)) {
      this.error = this.t("settings.delegations.error.invalidPeriod");
      this.render();
      return;
    }

    this.savingOoo = true;
    this.error = "";
    this.notice = "";
    this.render();

    const payload: UpdateUserOutOfOfficeRequest = {
      expectedUpdatedAt: this.oooVersion,
      enabled: this.oooEnabledDraft,
      startsAt,
      endsAt,
      message: this.oooMessageDraft.trim() || null,
      ...(expectedWorkspaceId ? { workspaceId: expectedWorkspaceId } : {}),
      ...(expectedWorkspaceId
        ? {
            delegateApprovalsToUserId:
              this.oooEnabledDraft && this.oooDelegateToDraft
                ? this.oooDelegateToDraft
                : null,
          }
        : {}),
    };

    const res = await apiRequest<UpdateUserOutOfOfficeResponse>(
      "/api/v1/me/out-of-office",
      "PUT",
      payload,
    );
    if (
      this.options.userId !== expectedUserId ||
      this.options.workspaceId !== expectedWorkspaceId
    ) {
      return;
    }
    this.savingOoo = false;
    if (!res.ok) {
      this.error = translateApiError(this.i18n, res.messageKey);
      this.render();
      return;
    }
    if (this.profileVersion === payload.expectedUpdatedAt) this.profileVersion = res.data.profile.updatedAt;
    this.syncOooDraftsFromProfile(res.data.profile);
    this.notice = this.t("settings.ooo.saved");
    this.options.onRefreshSession?.();
    this.dispatchWorkspaceRefresh();
    this.render();
  }

  private dispatchWorkspaceRefresh(): void {
    if (typeof document !== "undefined") {
      document.dispatchEvent(new CustomEvent(ADMIN_SETTINGS_REFRESH_EVENT));
    }
  }

  private render(): void {
    if (this.isComposing) {
      this.pendingRenderAfterCompose = true;
      return;
    }
    this.pendingRenderAfterCompose = false;
    const savedFocus = captureFocusState(this.root);

    this.heading.textContent = this.t("settings.profile.title");
    const banner = alertBanner(this.error, this.notice);
    this.status.replaceChildren(...(banner ? [banner] : []));

    if (this.loading) {
      this.body.replaceChildren(
        el("p", { cls: "prood-count", text: this.t("auth.loading") }),
      );
      return;
    }

    const busy = this.savingProfile || this.savingOoo;

    const displayNameInput = el("input", {
      id: "prood-profile-display-name",
      type: "text",
      cls: "prood-input",
      val: this.displayNameDraft,
      required: true,
      disabled: busy,
      attrs: {
        maxlength: MAX_USER_DISPLAY_NAME_LENGTH,
        "data-profile-display-name": true,
      },
      on: {
        input: () => {
          this.profileDirty = true;
          this.displayNameDraft = displayNameInput.value;
        },
      },
    });

    const titleInput = el("input", {
      id: "prood-profile-title",
      type: "text",
      cls: "prood-input",
      val: this.titleDraft,
      disabled: busy,
      placeholder: this.t("settings.profile.titlePlaceholder"),
      attrs: {
        maxlength: MAX_USER_TITLE_LENGTH,
        "data-profile-title-input": true,
      },
      on: {
        input: () => {
          this.profileDirty = true;
          this.titleDraft = titleInput.value;
        },
      },
    });

    const departmentInput = el("input", {
      id: "prood-profile-department",
      type: "text",
      cls: "prood-input",
      val: this.departmentDraft,
      disabled: busy,
      placeholder: this.t("settings.profile.departmentPlaceholder"),
      attrs: {
        maxlength: MAX_USER_DEPARTMENT_LENGTH,
        "data-profile-department": true,
      },
      on: {
        input: () => {
          this.profileDirty = true;
          this.departmentDraft = departmentInput.value;
        },
      },
    });

    const timezoneInput = el("input", {
      id: "prood-profile-timezone",
      type: "text",
      cls: "prood-input",
      val: this.timezoneDraft,
      disabled: busy,
      placeholder: "Asia/Tokyo",
      attrs: {
        maxlength: 100,
        "data-profile-timezone": true,
      },
      on: {
        input: () => {
          this.profileDirty = true;
          this.timezoneDraft = timezoneInput.value;
        },
      },
    });

    const bioInput = el("textarea", {
      id: "prood-profile-bio",
      cls: "prood-input",
      disabled: busy,
      attrs: {
        rows: 2,
        maxlength: MAX_USER_BIO_LENGTH,
        "data-profile-bio": true,
      },
      on: {
        input: () => {
          this.profileDirty = true;
          this.bioDraft = bioInput.value;
        },
      },
    });
    bioInput.value = this.bioDraft;

    const swatchRow = el(
      "div",
      {
        cls: "prood-avatar-swatch-list",
        attrs: { role: "radiogroup", "aria-label": this.t("settings.profile.avatarColorLabel") },
      },
      ...AVATAR_COLORS.map((color) => {
        const selected = this.avatarColorDraft === color;
        const swatchBtn = el("button", {
          type: "button",
          cls: `prood-avatar-swatch prood-avatar-swatch--${color}${selected ? " is-selected" : ""}`,
          disabled: busy,
          attrs: {
            role: "radio",
            "aria-checked": selected ? "true" : "false",
            "aria-label": this.t(AVATAR_COLOR_KEY[color]),
            "data-profile-avatar-color": color,
          },
          on: {
            click: () => {
              this.profileDirty = true;
              this.avatarColorDraft = selected ? "" : color;
              swatchBtn.focus?.();
              this.render();
            },
          },
        });
        return swatchBtn;
      }),
    );

    const profileForm = el(
      "form",
      {
        cls: "prood-settings-form",
        attrs: { "data-profile-form": true },
        on: {
          submit: (e) => {
            e.preventDefault();
            void this.saveProfile();
          },
        },
      },
      el(
        "div",
        { cls: "prood-profile-grid" },
        fieldGroup(
          "prood-profile-display-name",
          this.t("settings.profile.displayNameLabel"),
          displayNameInput,
        ),
        fieldGroup(
          "prood-profile-title",
          this.t("settings.profile.roleTitleLabel"),
          titleInput,
        ),
        fieldGroup(
          "prood-profile-department",
          this.t("settings.profile.departmentLabel"),
          departmentInput,
        ),
        fieldGroup(
          "prood-profile-timezone",
          this.t("settings.profile.timezoneLabel"),
          timezoneInput,
        ),
      ),
      fieldGroup(
        "prood-profile-bio",
        this.t("settings.profile.bioLabel"),
        bioInput,
      ),
      el(
        "div",
        { cls: "prood-field" },
        el("span", {
          cls: "prood-label",
          text: this.t("settings.profile.avatarColorLabel"),
        }),
        swatchRow,
      ),
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: busy,
        attrs: { "data-profile-save": true },
        text: this.savingProfile
          ? this.t("settings.saving")
          : this.t("settings.profile.save"),
      }),
    );

    const currentStatus = this.profile?.outOfOffice.status ?? "off";
    const oooToggle = el("input", {
      id: "prood-ooo-enabled",
      type: "checkbox",
      checked: this.oooEnabledDraft,
      disabled: busy,
      attrs: { "data-ooo-enabled": true },
      on: {
        change: () => {
          this.oooDirty = true;
          this.oooEnabledDraft = oooToggle.checked;
          if (!this.oooEnabledDraft) {
            this.oooDelegateToDraft = "";
          }
          oooToggle.focus?.();
          this.render();
        },
      },
    });

    const oooStartsInput = el("input", {
      id: "prood-ooo-starts",
      type: "datetime-local",
      cls: "prood-input",
      val: this.oooStartsAtDraft,
      disabled: busy,
      attrs: { "data-ooo-starts": true },
      on: {
        input: () => {
          this.oooDirty = true;
          this.oooStartsAtDraft = oooStartsInput.value;
        },
      },
    });

    const oooEndsInput = el("input", {
      id: "prood-ooo-ends",
      type: "datetime-local",
      cls: "prood-input",
      val: this.oooEndsAtDraft,
      disabled: busy,
      attrs: { "data-ooo-ends": true },
      on: {
        input: () => {
          this.oooDirty = true;
          this.oooEndsAtDraft = oooEndsInput.value;
        },
      },
    });

    const oooMessageInput = el("input", {
      id: "prood-ooo-message",
      type: "text",
      cls: "prood-input",
      val: this.oooMessageDraft,
      disabled: busy,
      placeholder: this.t("settings.ooo.messagePlaceholder"),
      attrs: {
        maxlength: MAX_OOO_MESSAGE_LENGTH,
        "data-ooo-message": true,
      },
      on: {
        input: () => {
          this.oooDirty = true;
          this.oooMessageDraft = oooMessageInput.value;
        },
      },
    });

    const delegateCandidates = this.members.filter(
      (m) => m.disabledAt === null && m.userId !== this.options.userId,
    );
    const delegateSelect = el(
      "select",
      {
        id: "prood-ooo-delegate",
        cls: "prood-select",
        disabled: busy || !this.oooEnabledDraft || !this.options.workspaceId,
        attrs: { "data-ooo-delegate-select": true },
        on: {
          change: () => {
            this.oooDirty = true;
            this.oooDelegateToDraft = (delegateSelect.value as UserId | "") || "";
          },
        },
      },
      el("option", {
        val: "",
        text: this.t("settings.ooo.delegateNone"),
      }),
      ...delegateCandidates.map((m) =>
        el("option", {
          val: m.userId,
          text:
            m.outOfOffice?.status === "active"
              ? `${m.displayName || m.email} (${this.t("settings.ooo.badgeShort")})`
              : m.displayName || m.email,
          selected: this.oooDelegateToDraft === m.userId,
        }),
      ),
    );
    delegateSelect.value = this.oooDelegateToDraft;

    const oooForm = el(
      "form",
      {
        cls: "prood-settings-form prood-ooo-subsection",
        attrs: { "data-ooo-form": true },
        on: {
          submit: (e) => {
            e.preventDefault();
            void this.saveOutOfOffice();
          },
        },
      },
      el(
        "div",
        { cls: "prood-ooo-header-row" },
        el("h3", { cls: "prood-subheading", text: this.t("settings.ooo.title") }),
        el("span", {
          cls: `prood-badge prood-ooo-badge--${currentStatus}`,
          attrs: { "data-ooo-status-badge": currentStatus },
          text: this.t(OOO_STATUS_KEY[currentStatus]),
        }),
      ),
      el("p", { cls: "prood-count", text: this.t("settings.ooo.help") }),
      el(
        "label",
        { cls: "prood-checkbox-row" },
        oooToggle,
        el("span", { text: this.t("settings.ooo.enabledLabel") }),
      ),
      el(
        "div",
        { cls: "prood-profile-grid" },
        fieldGroup(
          "prood-ooo-starts",
          this.t("settings.ooo.startsAtLabel"),
          oooStartsInput,
        ),
        fieldGroup(
          "prood-ooo-ends",
          this.t("settings.ooo.endsAtLabel"),
          oooEndsInput,
        ),
      ),
      fieldGroup(
        "prood-ooo-message",
        this.t("settings.ooo.messageLabel"),
        oooMessageInput,
      ),
      this.options.workspaceId
        ? fieldGroup(
            "prood-ooo-delegate",
            this.t("settings.ooo.delegateLabel"),
            delegateSelect,
            "prood-field",
            el("span", {
              cls: "prood-count",
              text: this.t("settings.ooo.delegateHelp"),
            }),
          )
        : null,
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: busy,
        attrs: { "data-ooo-save": true },
        text: this.savingOoo
          ? this.t("settings.saving")
          : this.t("settings.ooo.save"),
      }),
    );

    this.body.replaceChildren(profileForm, oooForm);
    restoreFocusState(this.root, savedFocus);
  }
}

const cachedProfileSections = new WeakMap<Document, ProfileOooSection>();
const listeningProfileDocs = new WeakSet<Document>();

export function renderProfileOooSection(
  options: ProfileOooSectionOptions,
): HTMLElement {
  const doc = typeof document !== "undefined" ? document : null;
  if (!doc) {
    return new ProfileOooSection(options).root;
  }
  if (!listeningProfileDocs.has(doc)) {
    listeningProfileDocs.add(doc);
    doc.addEventListener(ADMIN_SETTINGS_REFRESH_EVENT, () => {
      const active = cachedProfileSections.get(doc);
      if (active && active.root.isConnected) {
        active.refresh();
      }
    });
  }
  const existing = cachedProfileSections.get(doc);
  if (existing && existing.matchesScope(options)) {
    existing.update(options);
    return existing.root;
  }
  const next = new ProfileOooSection(options);
  cachedProfileSections.set(doc, next);
  return next.root;
}
