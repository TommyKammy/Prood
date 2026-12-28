import type {
  InstanceSignupPolicyDto,
  ProjectDto,
  ProjectMemberDto,
  WorkspaceInvitationDto,
  WorkspaceMemberDto,
} from "@prood/contracts";
import {
  MAX_CUSTOM_FIELD_OPTIONS,
  MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH,
  type ProjectId,
  type ProjectRole,
  type StatusCategory,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import {
  addProjectMember,
  createProjectStatus,
  createWorkspace,
  createWorkspaceInvitation,
  disableWorkspaceMember,
  enableWorkspaceMember,
  getSignupPolicy,
  issuePasswordResetToken,
  listProjectMembers,
  listWorkspaceInvitations,
  listWorkspaceMembers,
  removeProjectMember,
  removeWorkspaceMember,
  revokeWorkspaceInvitation,
  updateProjectMemberRole,
  updateSignupPolicy,
  updateWorkspaceMemberRole,
  type AdminApiResult,
} from "./admin-api.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { translateApiError } from "./i18n/messages.js";

export interface AdminSettingsSectionOptions {
  userId?: UserId;
  workspaceId: WorkspaceId;
  workspaceRole: WorkspaceRole | null;
  project: ProjectDto | null;
  isInstanceAdmin: boolean;
  i18n: I18nInstance;
  onRefreshSession?: () => void;
  onReloadWorkspace?: () => void;
  manageStatuses?: import("./status-editor.js").StatusManager;
}

const ROLE_KEYS: Record<WorkspaceRole, MessageKey> = {
  admin: "role.admin",
  member: "role.member",
  viewer: "role.viewer",
};
const ROLES: WorkspaceRole[] = ["admin", "member", "viewer"];
const CATEGORIES: StatusCategory[] = ["todo", "in_progress", "done"];

function projectStatusesSignature(project: ProjectDto | null): string {
  if (!project) return "";
  return project.statuses
    .map((status) => `${status.id}:${status.name}:${status.category}:${status.color}:${status.fieldVersion}`)
    .join("|");
}

class AdminSettingsSection {
  private readonly root: HTMLElement;
  private readonly heading: HTMLElement;
  private readonly body: HTMLDivElement;
  private readonly status: HTMLDivElement;
  private i18n: I18nInstance;
  private renderedLocale: string;
  private loadSeq = 0;
  private busyCount = 0;
  private loading = true;
  private error = "";
  private notice = "";
  private members: WorkspaceMemberDto[] | null = null;
  private membersError = "";
  private invitations: WorkspaceInvitationDto[] | null = null;
  private invitationsError = "";
  private policy: InstanceSignupPolicyDto | null = null;
  private policyError = "";
  private projectMembers: ProjectMemberDto[] | null = null;
  private projectMembersError = "";
  private resetToken = "";
  private resetTokenEmail = "";
  private inviteToken = "";
  private inviteTokenEmail = "";
  private wsNameDraft = "";
  private wsSlugDraft = "";
  private inviteEmailDraft = "";
  private inviteRoleDraft: WorkspaceRole = "member";
  private signupDraftVersion: string | null = null;
  private signupModeDraft: "invite_only" | "allowed_domains" | null = null;
  private signupDomainsDraft: string | null = null;
  private projectMemberUserDraft = "";
  private projectMemberRoleDraft: ProjectRole = "member";
  private statusNameDraft = "";
  private statusCategoryDraft: StatusCategory = "todo";

  constructor(private options: AdminSettingsSectionOptions) {
    this.i18n = options.i18n;
    this.renderedLocale = options.i18n.getLocale();
    this.heading = el("h2", {
      cls: "prood-view-subtitle",
      text: this.t("admin.heading"),
    });
    this.status = el("div");
    this.body = el("div", { cls: "prood-admin-stack" });
    this.root = el(
      "section",
      {
        cls: "prood-panel prood-admin-panel",
        attrs: { "data-admin-settings-section": true },
      },
      this.heading,
      this.status,
      this.body,
    );
    this.render();
    void this.load();
  }

  get element(): HTMLElement {
    return this.root;
  }

  matchesScope(options: AdminSettingsSectionOptions): boolean {
    return (
      this.options.workspaceId === options.workspaceId &&
      (this.options.userId ?? "") === (options.userId ?? "")
    );
  }

  sync(options: AdminSettingsSectionOptions): void {
    const prev = this.options;
    const projectChanged = (prev.project?.id ?? null) !== (options.project?.id ?? null);
    const statusesChanged =
      projectStatusesSignature(prev.project) !==
      projectStatusesSignature(options.project);
    const permsChanged =
      !!prev.manageStatuses !== !!options.manageStatuses ||
      prev.workspaceRole !== options.workspaceRole ||
      prev.isInstanceAdmin !== options.isInstanceAdmin ||
      (prev.project?.myRole ?? null) !== (options.project?.myRole ?? null);
    const nextLocale = options.i18n.getLocale();
    const localeChanged = this.renderedLocale !== nextLocale;

    this.options = options;
    this.i18n = options.i18n;

    if (localeChanged) {
      this.renderedLocale = nextLocale;
      this.heading.textContent = this.t("admin.heading");
    }
    if (projectChanged) {
      this.projectMembers = null;
      this.projectMembersError = "";
      this.projectMemberUserDraft = "";
      this.projectMemberRoleDraft = "member";
      this.statusNameDraft = "";
      this.statusCategoryDraft = "todo";
    }
    if (projectChanged || permsChanged) {
      void this.load();
      return;
    }
    if (statusesChanged || localeChanged) {
      this.render();
    }
  }

  private t(key: MessageKey, params?: Record<string, string | number>): string {
    return this.i18n.t(key, params);
  }

  private get canManageWorkspace(): boolean {
    return this.options.workspaceRole === "admin";
  }

  private get canCreateWorkspace(): boolean {
    return this.canManageWorkspace || this.options.isInstanceAdmin;
  }

  private get busy(): boolean {
    return this.busyCount > 0;
  }

  private get canManageProject(): boolean {
    return (
      this.canManageWorkspace || this.options.project?.myRole === "admin"
    );
  }

  private setError(messageKey: string): void {
    this.error = translateApiError(this.i18n, messageKey);
    this.notice = "";
    this.render();
  }

  private setNotice(key: MessageKey, params?: Record<string, string | number>): void {
    this.error = "";
    this.notice = this.t(key, params);
    this.render();
  }

  refresh(): void {
    void this.load(true);
  }

  private async load(silent = false): Promise<void> {
    const seq = ++this.loadSeq;
    if (!silent) {
      this.loading = true;
      this.membersError = "";
      this.invitationsError = "";
      this.policyError = "";
      this.projectMembersError = "";
      this.render();
    }

    const { workspaceId, project, isInstanceAdmin } = this.options;
    const [members, invitations, policy, projectMembers] = await Promise.all([
      listWorkspaceMembers(workspaceId),
      this.canManageWorkspace
        ? listWorkspaceInvitations(workspaceId)
        : Promise.resolve(null),
      isInstanceAdmin ? getSignupPolicy() : Promise.resolve(null),
      project && project.archivedAt == null && project.deletedAt == null
        ? listProjectMembers(project.id)
        : Promise.resolve(null),
    ]);
    if (seq !== this.loadSeq) return;

    this.loading = false;
    if (members.ok) {
      this.members = members.data.members;
      this.membersError = "";
    } else {
      this.members = null;
      this.membersError = translateApiError(this.i18n, members.messageKey);
    }
    if (invitations) {
      if (invitations.ok) {
        this.invitations = invitations.data.invitations;
        this.invitationsError = "";
      } else {
        this.invitations = null;
        this.invitationsError = translateApiError(
          this.i18n,
          invitations.messageKey,
        );
      }
    }
    if (policy) {
      if (policy.ok) {
        this.policy = policy.data.policy;
        this.policyError = "";
      } else {
        this.policy = null;
        this.policyError = translateApiError(this.i18n, policy.messageKey);
      }
    }
    if (projectMembers) {
      if (projectMembers.ok) {
        this.projectMembers = projectMembers.data.members;
        this.projectMembersError = "";
      } else {
        this.projectMembers = null;
        this.projectMembersError = translateApiError(
          this.i18n,
          projectMembers.messageKey,
        );
      }
    }
    this.render();
  }

  private async run<T>(
    action: () => Promise<AdminApiResult<T>>,
  ): Promise<{ ok: true; data: T } | null> {
    this.busyCount += 1;
    this.error = "";
    this.notice = "";
    this.render();
    const result = await action();
    this.busyCount -= 1;
    if (!result.ok) {
      this.setError(result.messageKey);
      return null;
    }
    return result;
  }

  private render(): void {
    if (typeof document === "undefined") return;
    this.status.textContent = "";
    const banner = alertBanner(this.error, this.notice);
    if (banner) {
      banner.setAttribute("data-admin-feedback", "");
      this.status.append(banner);
    }

    this.body.textContent = "";
    if (this.canCreateWorkspace) this.body.append(this.renderWorkspaceCreate());
    this.body.append(this.renderMembers());
    if (this.canManageWorkspace) this.body.append(this.renderInvitations());
    if (this.options.isInstanceAdmin) this.body.append(this.renderSignupPolicy());
    if (this.options.project) {
      this.body.append(this.renderProjectMembers());
      this.body.append(this.renderProjectStatuses());
    }
  }

  private renderWorkspaceCreate(): HTMLElement {
    const nameId = "prood-admin-workspace-name";
    const slugId = "prood-admin-workspace-slug";
    const nameInput = el("input", {
      id: nameId,
      type: "text",
      required: true,
      cls: "prood-input",
      placeholder: this.t("workspace.namePlaceholder"),
      val: this.wsNameDraft,
      attrs: {
        name: "name",
        maxlength: 200,
        "data-create-workspace-name": true,
      },
      on: {
        input: () => {
          this.wsNameDraft = nameInput.value;
        },
      },
    });
    const slugInput = el("input", {
      id: slugId,
      type: "text",
      cls: "prood-input prood-mono",
      placeholder: "my-workspace",
      val: this.wsSlugDraft,
      attrs: {
        name: "slug",
        maxlength: 64,
        "data-create-workspace-slug": true,
      },
      on: {
        input: () => {
          this.wsSlugDraft = slugInput.value;
        },
      },
    });
    return el(
      "section",
      { cls: "prood-admin-block", attrs: { "data-workspace-create-panel": true } },
      el("h3", { cls: "prood-view-subtitle", text: this.t("workspace.createTitle") }),
      el("form", {
        cls: "prood-settings-form",
        attrs: { "data-create-workspace-form": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            const name = nameInput.value.trim();
            if (!name) {
              this.setError("error.validation");
              return;
            }
            const slug = slugInput.value.trim();
            void this.createWorkspace(name, slug);
          },
        },
      },
        fieldGroup(nameId, this.t("workspace.nameLabel"), nameInput),
        fieldGroup(
          slugId,
          this.t("workspace.slugLabel"),
          slugInput,
          "prood-field",
          el("span", { cls: "prood-count", text: this.t("workspace.slugHelp") }),
        ),
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: this.busy,
          attrs: { "data-create-workspace-submit": true },
          text: this.busy ? this.t("workspace.creating") : this.t("workspace.create"),
        }),
      ),
    );
  }

  private async createWorkspace(name: string, slug: string): Promise<void> {
    const result = await this.run(() =>
      createWorkspace({ name, ...(slug ? { slug } : {}) }),
    );
    if (!result) return;
    this.wsNameDraft = "";
    this.wsSlugDraft = "";
    this.notice = this.t("workspace.created", {
      name: result.data.workspace.name,
    });
    this.error = "";
    this.render();
    this.options.onRefreshSession?.();
  }

  private renderMembers(): HTMLElement {
    const panel = el(
      "section",
      { cls: "prood-admin-block", attrs: { "data-ws-members-panel": true } },
      el("h3", { cls: "prood-view-subtitle", text: this.t("admin.members.title") }),
    );
    if (this.membersError) {
      panel.append(alertBanner(this.membersError)!);
    } else if (!this.members) {
      panel.append(
        el("p", { cls: "prood-count", text: this.t("admin.loading") }),
      );
    } else if (this.members.length === 0) {
      panel.append(
        el("p", { cls: "prood-count", text: this.t("admin.members.empty") }),
      );
    } else {
      panel.append(
        el(
          "ul",
          { cls: "prood-admin-list" },
          ...this.members.map((member) => this.renderMember(member)),
        ),
      );
    }
    if (this.resetToken) {
      panel.append(
        this.renderOnetimeToken(
          "reset",
          this.resetToken,
          this.t("admin.members.resetTokenNotice", {
            email: this.resetTokenEmail,
          }),
        ),
      );
    }
    return panel;
  }

  private renderMember(member: WorkspaceMemberDto): HTMLElement {
    const roleControl = this.canManageWorkspace
      ? (() => {
          const select = el(
            "select",
            {
              cls: "prood-select prood-select-compact",
              disabled: this.busy,
              attrs: {
                "data-ws-member-role": member.role,
                "data-ws-member-role-select": true,
                "aria-label": this.t("admin.members.role"),
              },
            },
            ...ROLES.map((role) =>
              el("option", { val: role, text: this.t(ROLE_KEYS[role]) }),
            ),
          );
          select.value = member.role;
          select.addEventListener("change", () => {
            void this.changeWorkspaceRole(
              member.userId, member.membershipVersion,
              select.value as WorkspaceRole,
            );
          });
          return select;
        })()
      : el("span", { cls: "prood-badge", text: this.t(ROLE_KEYS[member.role]) });

    const actions: HTMLElement[] = [
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: this.busy,
        attrs: { "data-ws-member-reset-token": true },
        text: this.t("admin.members.resetToken"),
      }),
    ];
    const resetButton = actions[0] as HTMLButtonElement;
    resetButton.addEventListener("click", () => {
      void this.issueResetToken(member);
    });
    if (this.canManageWorkspace) {
      const disabled = member.disabledAt !== null;
      const toggle = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: this.busy,
        attrs: {
          [disabled ? "data-ws-member-enable" : "data-ws-member-disable"]: true,
        },
        text: disabled
          ? this.t("admin.members.enable")
          : this.t("admin.members.disable"),
      });
      toggle.addEventListener("click", () => {
        void this.toggleMember(member, !disabled);
      });
      const remove = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: this.busy,
        attrs: { "data-ws-member-remove": true },
        text: this.t("admin.members.remove"),
      });
      remove.addEventListener("click", () => {
        void this.removeMember(member);
      });
      actions.push(toggle, remove);
    }

    return el(
      "li",
      {
        cls: "prood-admin-row",
        attrs: { "data-ws-member-row": member.userId },
      },
      el(
        "div",
        { cls: "prood-admin-identity" },
        el("strong", { text: member.displayName }),
        el("span", { cls: "prood-count", text: member.email }),
        member.outOfOffice?.status === "active"
          ? el("span", {
              cls: "prood-badge prood-ooo-badge--active",
              attrs: { "data-ws-member-ooo": true },
              text: this.t("settings.ooo.badgeShort"),
            })
          : null,
        member.disabledAt
          ? el("span", {
              cls: "prood-badge",
              attrs: { "data-ws-member-disabled": true },
              text: this.t("admin.members.disabled"),
            })
          : null,
      ),
      el("div", { cls: "prood-admin-actions" }, roleControl, ...actions),
    );
  }

  private async changeWorkspaceRole(
    userId: UserId,
    expectedMembershipVersion: string | undefined,
    role: WorkspaceRole,
  ): Promise<void> {
    const result = await this.run(() =>
      updateWorkspaceMemberRole(this.options.workspaceId, userId, { role, expectedMembershipVersion: expectedMembershipVersion ?? "" }),
    );
    if (!result) return;
    this.notice = this.t("admin.members.roleChanged");
    this.error = "";
    if (userId === this.options.userId) {
      this.options.onRefreshSession?.();
      return;
    }
    await this.load();
  }

  private async toggleMember(
    member: WorkspaceMemberDto,
    disable: boolean,
  ): Promise<void> {
    const result = await this.run(() =>
      disable
        ? disableWorkspaceMember(this.options.workspaceId, member.userId)
        : enableWorkspaceMember(this.options.workspaceId, member.userId),
    );
    if (!result) return;
    this.notice = this.t(
      disable ? "admin.members.disabledNotice" : "admin.members.enabledNotice",
    );
    this.error = "";
    await this.load();
  }

  private async removeMember(member: WorkspaceMemberDto): Promise<void> {
    const result = await this.run(() =>
      removeWorkspaceMember(this.options.workspaceId, member.userId, member.membershipVersion),
    );
    if (!result) return;
    if (this.resetTokenEmail === member.email) {
      this.resetToken = "";
      this.resetTokenEmail = "";
    }
    this.notice = this.t("admin.members.removed");
    this.error = "";
    if (member.userId === this.options.userId) {
      this.options.onRefreshSession?.();
      return;
    }
    await this.load();
  }

  private async issueResetToken(member: WorkspaceMemberDto): Promise<void> {
    const result = await this.run(() =>
      issuePasswordResetToken(this.options.workspaceId, member.userId),
    );
    if (!result) return;
    this.resetToken = result.data.token;
    this.resetTokenEmail = member.email;
    this.notice = this.t("admin.members.resetTokenCreated");
    this.error = "";
    this.render();
  }

  private renderInvitations(): HTMLElement {
    const emailId = "prood-admin-invite-email";
    const roleId = "prood-admin-invite-role";
    const emailInput = el("input", {
      id: emailId,
      type: "email",
      required: true,
      cls: "prood-input",
      placeholder: this.t("auth.emailPlaceholder"),
      val: this.inviteEmailDraft,
      attrs: { name: "email", "data-invite-email": true },
      on: {
        input: () => {
          this.inviteEmailDraft = emailInput.value;
        },
      },
    });
    const roleSelect = el(
      "select",
      {
        id: roleId,
        cls: "prood-select",
        attrs: { name: "role", "data-invite-role": true },
        on: {
          change: () => {
            this.inviteRoleDraft = roleSelect.value as WorkspaceRole;
          },
        },
      },
      ...ROLES.map((role) =>
        el("option", { val: role, text: this.t(ROLE_KEYS[role]) }),
      ),
    );
    roleSelect.value = this.inviteRoleDraft;

    const panel = el(
      "section",
      { cls: "prood-admin-block", attrs: { "data-ws-invitations-panel": true } },
      el("h3", { cls: "prood-view-subtitle", text: this.t("admin.invitations.title") }),
      el(
        "form",
        {
          cls: "prood-inline-form",
          attrs: { "data-invite-form": true },
          on: {
            submit: (event) => {
              event.preventDefault();
                const email = emailInput.value.trim();
              if (!email) {
                this.setError("error.validation");
                return;
              }
              void this.createInvitation(
                email,
                roleSelect.value as WorkspaceRole,
                emailInput,
              );
            },
          },
        },
        fieldGroup(emailId, this.t("admin.invitations.email"), emailInput, "prood-field prood-grow"),
        fieldGroup(roleId, this.t("admin.invitations.role"), roleSelect),
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: this.busy,
          attrs: { "data-invite-submit": true },
          text: this.t("admin.invitations.create"),
        }),
      ),
    );

    if (this.inviteToken) {
      panel.append(
        this.renderOnetimeToken(
          "invite",
          this.inviteToken,
          this.t("admin.invitations.tokenNotice", {
            email: this.inviteTokenEmail,
          }),
        ),
      );
    }

    if (this.invitationsError) {
      panel.append(alertBanner(this.invitationsError)!);
    } else if (!this.invitations) {
      panel.append(
        el("p", { cls: "prood-count", text: this.t("admin.loading") }),
      );
    } else if (this.invitations.length === 0) {
      panel.append(
        el("p", { cls: "prood-count", text: this.t("admin.invitations.empty") }),
      );
    } else {
      panel.append(
        el(
          "ul",
          { cls: "prood-admin-list" },
          ...this.invitations.map((invitation) => this.renderInvitation(invitation)),
        ),
      );
    }
    return panel;
  }

  private renderInvitation(invitation: WorkspaceInvitationDto): HTMLElement {
    const revoke = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      disabled: this.busy,
      attrs: {
        "data-invitation-revoke": invitation.id,
        "data-ws-invitation-revoke": invitation.id,
      },
      text: this.t("admin.invitations.revoke"),
    });
    revoke.addEventListener("click", () => {
      void this.revokeInvitation(invitation);
    });
    return el(
      "li",
      {
        cls: "prood-admin-row",
        attrs: { "data-invitation-row": invitation.id },
      },
      el(
        "div",
        { cls: "prood-admin-identity" },
        el("strong", { text: invitation.email }),
        el("span", {
          cls: "prood-badge",
          text: this.t(ROLE_KEYS[invitation.role]),
        }),
      ),
      el("div", { cls: "prood-admin-actions" }, revoke),
    );
  }

  private async createInvitation(
    email: string,
    role: WorkspaceRole,
    emailInput: HTMLInputElement,
  ): Promise<void> {
    const result = await this.run(() =>
      createWorkspaceInvitation(this.options.workspaceId, { email, role }),
    );
    if (!result) return;
    this.inviteToken = result.data.token;
    this.inviteTokenEmail = result.data.invitation.email;
    this.inviteEmailDraft = "";
    emailInput.value = "";
    this.notice = this.t("admin.invitations.created");
    this.error = "";
    await this.load();
  }

  private async revokeInvitation(
    invitation: WorkspaceInvitationDto,
  ): Promise<void> {
    const result = await this.run(() =>
      revokeWorkspaceInvitation(this.options.workspaceId, invitation.id),
    );
    if (!result) return;
    this.notice = this.t("admin.invitations.revoked");
    this.error = "";
    await this.load();
  }

  private renderSignupPolicy(): HTMLElement {
    const panel = el(
      "section",
      { cls: "prood-admin-block", attrs: { "data-signup-policy-panel": true } },
      el("h3", { cls: "prood-view-subtitle", text: this.t("admin.signup.title") }),
    );
    if (this.policyError) {
      panel.append(alertBanner(this.policyError)!);
      return panel;
    }
    if (!this.policy) {
      panel.append(
        el("p", { cls: "prood-count", text: this.t("admin.loading") }),
      );
      return panel;
    }

    const displayedVersion = this.policy.updatedAt;
    const modeSelect = el(
      "select",
      {
        id: "prood-signup-mode",
        cls: "prood-select",
        disabled: this.busy,
        attrs: { name: "signupMode", "data-signup-mode": true },
        on: {
          change: () => {
            this.signupDraftVersion ??= displayedVersion;
            this.signupModeDraft = modeSelect.value as
              | "invite_only"
              | "allowed_domains";
          },
        },
      },
      el("option", { val: "invite_only", text: this.t("admin.signup.inviteOnly") }),
      el("option", {
        val: "allowed_domains",
        text: this.t("admin.signup.allowedDomains"),
      }),
    );
    modeSelect.value = this.signupModeDraft ?? this.policy.signupMode;
    const domainsInput = el("input", {
      id: "prood-signup-domains",
      type: "text",
      cls: "prood-input prood-mono",
      val: this.signupDomainsDraft ?? this.policy.allowedDomains.join(", "),
      attrs: {
        name: "allowedDomains",
        "data-signup-domains": true,
        placeholder: "example.com, team.example.org",
      },
      on: {
        input: () => {
          this.signupDraftVersion ??= displayedVersion;
          this.signupDomainsDraft = domainsInput.value;
        },
      },
    });
    panel.append(
      el(
        "form",
        {
          cls: "prood-settings-form",
          attrs: { "data-signup-policy-form": true },
          on: {
            submit: (event) => {
              event.preventDefault();
                const signupMode = modeSelect.value as "invite_only" | "allowed_domains";
              const allowedDomains = domainsInput.value
                .split(/[\s,]+/)
                .map((domain) => domain.trim())
                .filter(Boolean);
              if (signupMode === "allowed_domains" && allowedDomains.length === 0) {
                this.setError("error.validation");
                return;
              }
              void this.saveSignupPolicy(signupMode, allowedDomains);
            },
          },
        },
        fieldGroup("prood-signup-mode", this.t("admin.signup.mode"), modeSelect),
        fieldGroup(
          "prood-signup-domains",
          this.t("admin.signup.domains"),
          domainsInput,
          "prood-field",
          el("span", { cls: "prood-count", text: this.t("admin.signup.domainsHelp") }),
        ),
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: this.busy,
          attrs: { "data-signup-policy-save": true },
          text: this.t("action.save"),
        }),
      ),
    );
    return panel;
  }

  private async saveSignupPolicy(
    signupMode: "invite_only" | "allowed_domains",
    allowedDomains: string[],
  ): Promise<void> {
    const result = await this.run(() =>
      updateSignupPolicy({
        expectedUpdatedAt: this.signupDraftVersion ?? this.policy!.updatedAt,
        signupMode,
        ...(allowedDomains.length > 0 ? { allowedDomains } : {}),
      }),
    );
    if (!result) return;
    this.policy = result.data.policy;
    this.signupDraftVersion = null;
    this.signupModeDraft = null;
    this.signupDomainsDraft = null;
    this.notice = this.t("admin.signup.saved");
    this.error = "";
    this.render();
  }

  private renderProjectMembers(): HTMLElement {
    const project = this.options.project!;
    const panel = el(
      "section",
      { cls: "prood-admin-block", attrs: { "data-project-members-panel": true } },
      el("h3", { cls: "prood-view-subtitle", text: this.t("admin.projectMembers.title") }),
    );

    if (this.canManageProject) {
      const userIdInput = el("input", {
        id: "prood-project-member-user",
        type: "text",
        required: true,
        cls: "prood-input prood-mono",
        placeholder: "usr_...",
        val: this.projectMemberUserDraft,
        attrs: {
          name: "userId",
          "data-project-member-user-id": true,
        },
        on: {
          input: () => {
            this.projectMemberUserDraft = userIdInput.value;
          },
        },
      });
      const roleSelect = el(
        "select",
        {
          id: "prood-project-member-add-role",
          cls: "prood-select",
          attrs: { name: "role", "data-project-member-add-role": true },
          on: {
            change: () => {
              this.projectMemberRoleDraft = roleSelect.value as ProjectRole;
            },
          },
        },
        ...ROLES.map((role) =>
          el("option", { val: role, text: this.t(ROLE_KEYS[role]) }),
        ),
      );
      roleSelect.value = this.projectMemberRoleDraft;
      panel.append(
        el(
          "form",
          {
            cls: "prood-inline-form",
            attrs: { "data-project-member-add-form": true },
            on: {
              submit: (event) => {
                event.preventDefault();
                    const userId = userIdInput.value.trim();
                if (!userId) {
                  this.setError("error.validation");
                  return;
                }
                void this.addProjectMember(
                  project.id,
                  userId as UserId,
                  roleSelect.value as ProjectRole,
                  userIdInput,
                );
              },
            },
          },
          fieldGroup(
            "prood-project-member-user",
            this.t("admin.projectMembers.userId"),
            userIdInput,
            "prood-field prood-grow",
          ),
          fieldGroup("prood-project-member-add-role", this.t("admin.projectMembers.role"), roleSelect),
          el("button", {
            type: "submit",
            cls: "prood-btn-primary",
            disabled: this.busy,
            attrs: { "data-project-member-add-submit": true },
            text: this.t("admin.projectMembers.add"),
          }),
        ),
      );
    }

    if (this.projectMembersError) {
      panel.append(alertBanner(this.projectMembersError)!);
    } else if (!this.projectMembers) {
      panel.append(
        el("p", { cls: "prood-count", text: this.t("admin.loading") }),
      );
    } else if (this.projectMembers.length === 0) {
      panel.append(
        el("p", { cls: "prood-count", text: this.t("admin.projectMembers.empty") }),
      );
    } else {
      panel.append(
        el(
          "ul",
          { cls: "prood-admin-list" },
          ...this.projectMembers.map((member) => this.renderProjectMember(project.id, member)),
        ),
      );
    }
    return panel;
  }

  private renderProjectMember(
    projectId: ProjectId,
    member: ProjectMemberDto,
  ): HTMLElement {
    const roleControl = this.canManageProject
      ? (() => {
          const select = el(
            "select",
            {
              cls: "prood-select prood-select-compact",
              disabled: this.busy,
              attrs: {
                "data-project-member-role": member.projectRole ?? "",
                "data-project-member-role-select": true,
                "aria-label": this.t("admin.projectMembers.role"),
              },
            },
            ...ROLES.map((role) =>
              el("option", { val: role, text: this.t(ROLE_KEYS[role]) }),
            ),
          );
          select.value = member.projectRole ?? "member";
          select.addEventListener("change", () => {
            void this.changeProjectRole(
              projectId,
              member,
              select.value as ProjectRole,
            );
          });
          return select;
        })()
      : el("span", {
          cls: "prood-badge",
          text: member.projectRole
            ? this.t(ROLE_KEYS[member.projectRole])
            : this.t("admin.projectMembers.implicit"),
        });

    const actions: HTMLElement[] = [roleControl];
    if (this.canManageProject) {
      if (member.projectRole !== null) {
        const remove = el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: this.busy,
          attrs: { "data-project-member-remove": true },
          text: this.t("admin.members.remove"),
        });
        remove.addEventListener("click", () => {
          void this.removeProjectMember(projectId, member);
        });
        actions.push(remove);
      } else {
        actions.push(
          el("span", {
            cls: "prood-badge",
            attrs: { "data-project-member-implicit": true },
            text: this.t("admin.projectMembers.implicit"),
          }),
        );
      }
    }

    return el(
      "li",
      {
        cls: "prood-admin-row",
        attrs: { "data-project-member-row": member.userId },
      },
      el(
        "div",
        { cls: "prood-admin-identity" },
        el("strong", { text: member.displayName }),
        el("span", { cls: "prood-count", text: member.email }),
        el("span", {
          cls: "prood-badge",
          text: this.t("admin.projectMembers.workspaceRole", {
            role: member.workspaceRole
              ? this.t(ROLE_KEYS[member.workspaceRole])
              : this.t("admin.projectMembers.none"),
          }),
        }),
      ),
      el("div", { cls: "prood-admin-actions" }, ...actions),
    );
  }

  private async addProjectMember(
    projectId: ProjectId,
    userId: UserId,
    role: ProjectRole,
    input: HTMLInputElement,
  ): Promise<void> {
    const result = await this.run(() => addProjectMember(projectId, { userId, role }));
    if (!result) return;
    this.projectMemberUserDraft = "";
    input.value = "";
    this.notice = this.t("admin.projectMembers.added");
    this.error = "";
    await this.load();
  }

  private async changeProjectRole(
    projectId: ProjectId,
    member: ProjectMemberDto,
    role: ProjectRole,
  ): Promise<void> {
    const result = await this.run(() =>
      member.projectRole === null
        ? addProjectMember(projectId, { userId: member.userId, role })
        : updateProjectMemberRole(projectId, member.userId, { role, expectedMembershipVersion: member.membershipVersion ?? "" }),
    );
    if (!result) return;
    this.notice = this.t("admin.members.roleChanged");
    this.error = "";
    await this.load();
  }

  private async removeProjectMember(
    projectId: ProjectId,
    member: ProjectMemberDto,
  ): Promise<void> {
    const result = await this.run(() =>
      removeProjectMember(projectId, member.userId, member.membershipVersion),
    );
    if (!result) return;
    this.notice = this.t("admin.projectMembers.removed");
    this.error = "";
    await this.load();
  }

  private renderProjectStatuses(): HTMLElement {
    const project = this.options.project!;
    const panel = el(
      "section",
      { cls: "prood-admin-block", attrs: { "data-project-statuses-panel": true } },
      el("h3", { cls: "prood-view-subtitle", text: this.t("admin.projectStatuses.title") }),
      el(
        "ul",
        { cls: "prood-admin-list" },
        ...project.statuses.map((status) =>
          el(
            "li",
            {
              cls: "prood-admin-row",
              attrs: { "data-project-status-row": status.id },
            },
            el(
              "div",
              { cls: "prood-admin-identity" },
              el("strong", { text: status.name }),
              el("span", {
                cls: "prood-badge",
                text: this.t(`category.${status.category}` as MessageKey),
              }),
            ),
          ),
        ),
      ),
    );

    if (project.archivedAt || project.deletedAt) return panel;
    if (this.canManageProject && this.options.manageStatuses) {
      panel.append(el("button", {
        cls: "prood-btn-secondary", text: this.t("cf.edit"),
        attrs: { "data-project-status-edit": true },
        on: { click: () => this.options.manageStatuses?.("manage") },
      }));
    }
    if (this.canManageProject && project.statuses.length >= MAX_CUSTOM_FIELD_OPTIONS) {
      panel.append(el("p", {
        text: this.t("admin.projectStatuses.limit", { count: MAX_CUSTOM_FIELD_OPTIONS }),
      }));
      return panel;
    }
    if (this.canManageProject) {
      const nameInput = el("input", {
        id: "prood-project-status-name",
        type: "text",
        required: true,
        cls: "prood-input",
        placeholder: this.t("admin.projectStatuses.namePlaceholder"),
        val: this.statusNameDraft,
        attrs: {
          name: "name",
          maxlength: MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH,
          "data-project-status-name": true,
        },
        on: {
          input: () => {
            this.statusNameDraft = nameInput.value;
          },
        },
      });
      const categorySelect = el(
        "select",
        {
          id: "prood-project-status-category",
          cls: "prood-select",
          attrs: { name: "category", "data-project-status-category": true },
          on: {
            change: () => {
              this.statusCategoryDraft = categorySelect.value as StatusCategory;
            },
          },
        },
        ...CATEGORIES.map((category) =>
          el("option", {
            val: category,
            text: this.t(`category.${category}` as MessageKey),
          }),
        ),
      );
      categorySelect.value = this.statusCategoryDraft;
      panel.append(
        el(
          "form",
          {
            cls: "prood-inline-form",
            attrs: { "data-project-status-form": true },
            on: {
              submit: (event) => {
                event.preventDefault();
                const name = nameInput.value.trim();
                if (!name || name.length > MAX_CUSTOM_FIELD_OPTION_LABEL_LENGTH) {
                  this.setError("error.validation");
                  return;
                }
                void this.createStatus(
                  project.id,
                  name,
                  categorySelect.value as StatusCategory,
                  nameInput,
                );
              },
            },
          },
          fieldGroup(
            "prood-project-status-name",
            this.t("admin.projectStatuses.name"),
            nameInput,
            "prood-field prood-grow",
          ),
          fieldGroup(
            "prood-project-status-category",
            this.t("admin.projectStatuses.category"),
            categorySelect,
          ),
          el("button", {
            type: "submit",
            cls: "prood-btn-primary",
            disabled: this.busy,
            attrs: { "data-project-status-submit": true },
            text: this.t("admin.projectStatuses.create"),
          }),
        ),
      );
    }
    return panel;
  }

  private async createStatus(
    projectId: ProjectId,
    name: string,
    category: StatusCategory,
    input: HTMLInputElement,
  ): Promise<void> {
    const result = await this.run(() =>
      createProjectStatus(projectId, { name, category, expectedFieldId: this.options.project?.statusFieldId }),
    );
    if (!result) return;
    this.statusNameDraft = "";
    input.value = "";
    this.notice = this.t("admin.projectStatuses.created");
    this.error = "";
    this.render();
    this.options.onReloadWorkspace?.();
  }

  private renderOnetimeToken(
    kind: "reset" | "invite",
    token: string,
    notice: string,
  ): HTMLElement {
    const code = el("code", {
      cls: "prood-mono prood-onetime-token",
      attrs: { [`data-onetime-${kind}-token`]: true },
      text: token,
    });
    const copy = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { [`data-copy-${kind}-token`]: true },
      text: this.t("action.copy"),
    });
    copy.addEventListener("click", () => {
      void this.copyToken(token);
    });
    return el(
      "div",
      { cls: "prood-admin-token", attrs: { [`data-onetime-${kind}`]: true } },
      el("p", { cls: "prood-notice", text: notice }),
      code,
      copy,
    );
  }

  private async copyToken(token: string): Promise<void> {
    try {
      if (
        typeof navigator === "undefined" ||
        !navigator.clipboard ||
        typeof navigator.clipboard.writeText !== "function"
      ) {
        throw new Error("clipboard unavailable");
      }
      await navigator.clipboard.writeText(token);
      this.notice = this.t("copy.copied");
      this.error = "";
    } catch {
      this.error = this.t("copy.failed");
      this.notice = "";
    }
    this.render();
  }
}

export const ADMIN_SETTINGS_REFRESH_EVENT = "prood:admin-refresh";

const cachedSections = new WeakMap<Document, AdminSettingsSection>();
const listeningDocs = new WeakSet<Document>();

export function renderAdminSettingsSection(
  options: AdminSettingsSectionOptions,
): HTMLElement {
  const doc = typeof document !== "undefined" ? document : null;
  if (!doc) {
    return new AdminSettingsSection(options).element;
  }
  if (!listeningDocs.has(doc)) {
    listeningDocs.add(doc);
    doc.addEventListener(ADMIN_SETTINGS_REFRESH_EVENT, () => {
      cachedSections.get(doc)?.refresh();
    });
  }
  const existing = cachedSections.get(doc);
  if (existing && existing.matchesScope(options)) {
    existing.sync(options);
    return existing.element;
  }
  const next = new AdminSettingsSection(options);
  cachedSections.set(doc, next);
  return next.element;
}
