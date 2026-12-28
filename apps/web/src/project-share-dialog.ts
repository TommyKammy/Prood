import type {
  ProjectDto,
  ProjectMemberDto,
  ProjectMemberListResponse,
  WorkspaceMemberDto,
} from "@prood/contracts";
import type { ProjectRole, ProjectVisibility, UserId } from "@prood/domain";
import {
  addProjectMember,
  listWorkspaceMembers,
  removeProjectMember,
  updateProjectLead,
  updateProjectMemberRole,
} from "./admin-api.js";
import { updateProject } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import {
  avatarInitials,
  describeRemovalEffectiveRole,
  filterAddableWorkspaceMembers,
  hasMatchingExplicitMember,
  partitionProjectMembers,
  resolveAvatarColor,
} from "./member-avatar.js";
import { invalidateProjectMembersCache, listProjectMembers } from "./task-api.js";

export interface ProjectShareDialogOptions {
  project: ProjectDto;
  i18n: I18nInstance;
  canManage: boolean;
  initialSnapshot?: ProjectMemberListResponse | null;
  returnFocusTo?: HTMLElement | null;
  resolveReturnFocus?: () => HTMLElement | null;
  onChanged: () => void;
  onSnapshot?: (snapshot: ProjectMemberListResponse) => void;
  onClose: () => void;
}

export interface ProjectShareDialogHandle {
  close(): void;
  refresh(): void;
  syncProject(project: ProjectDto, canManage: boolean): void;
  isOpen(): boolean;
}

const ROLE_OPTIONS: readonly ProjectRole[] = ["admin", "member", "viewer"];

function roleLabelKey(role: ProjectRole): MessageKey {
  if (role === "admin") return "role.admin";
  if (role === "member") return "role.member";
  return "role.viewer";
}

function makeAvatar(member: Pick<ProjectMemberDto, "userId" | "displayName" | "avatarColor">, isLead: boolean): HTMLElement {
  const tone = resolveAvatarColor(member.avatarColor, member.userId);
  return el("span", {
    cls: `prood-member-avatar prood-avatar-tone--${tone}${isLead ? " is-lead" : ""}`,
    attrs: { "aria-hidden": "true" },
    text: avatarInitials(member.displayName),
  });
}

function bindClosedByFallback(dialog: HTMLDialogElement): void {
  if ("closedBy" in HTMLDialogElement.prototype) return;
  const isOutside = (event: PointerEvent): boolean => {
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };
  let pressedOutside = false;
  dialog.addEventListener("pointerdown", (event) => {
    pressedOutside = isOutside(event);
  });
  dialog.addEventListener("pointerup", (event) => {
    if (pressedOutside && isOutside(event) && dialog.open) {
      dialog.close();
    }
    pressedOutside = false;
  });
}

/**
 * Opens the lazy-loaded native modal `<dialog>` for managing project visibility,
 * project lead, explicit memberships, and inherited workspace access.
 */
export function openProjectShareDialog(
  opts: ProjectShareDialogOptions,
): ProjectShareDialogHandle {
  const { i18n } = opts;
  const { t } = i18n;
  let project = opts.project;
  let canManage = opts.canManage && !project.archivedAt && !project.deletedAt;
  let snapshot: ProjectMemberListResponse | null = opts.initialSnapshot ?? null;
  let workspaceMembers: WorkspaceMemberDto[] | null = null;
  let workspaceMembersFailed = false;
  let searchQuery = "";
  let addRole: ProjectRole = "member";
  let pending = false;
  let closed = false;
  let composing = false;
  let feedbackText = "";
  let feedbackKind: "error" | "notice" | "" = "";
  let loadGen = 0;
  let wsLoadGen = 0;
  let pendingRemovalId: UserId | null = null;

  const titleId = "prood-share-dialog-title";
  const closeBtn = el("button", {
    type: "button",
    cls: "prood-icon-btn prood-share-close",
    attrs: { "data-share-close": true, "aria-label": t("action.close") },
    text: "×",
    on: { click: () => close() },
  });
  const feedbackEl = el("p", {
    cls: "prood-share-feedback",
    attrs: { role: "status", "aria-live": "polite", hidden: true },
  });
  const body = el("div", { cls: "prood-share-body" });
  const heading = el("h1", {
    id: titleId,
    cls: "prood-share-title",
    text: t("projectShare.title", { name: project.name }),
  });

  const dialog = el(
    "dialog",
    {
      cls: "prood-project-dialog prood-share-dialog",
      attrs: {
        "data-project-share-dialog": project.id,
        "aria-labelledby": titleId,
        closedby: "any",
      },
      on: {
        compositionstart: () => { composing = true; },
        compositionend: () => { composing = false; },
        keydown: (event) => {
          event.stopPropagation();
          const key = event as KeyboardEvent;
          if (key.key === "Enter" && (composing || isImeComposing(key))) {
            key.preventDefault();
          }
        },
        close: () => {
          if (closed) return;
          closed = true;
          loadGen += 1;
          wsLoadGen += 1;
          workspaceMembers = null;
          snapshot = null;
          body.replaceChildren();
          dialog.remove();
          opts.onClose();
          const target =
            opts.returnFocusTo && opts.returnFocusTo.isConnected
              ? opts.returnFocusTo
              : (opts.resolveReturnFocus?.() ?? null);
          if (target && target.isConnected) {
            target.focus({ preventScroll: true });
          }
        },
      },
    },
    el("div", { cls: "prood-dialog-head prood-share-head" }, heading, closeBtn),
    feedbackEl,
    body,
  );
  bindClosedByFallback(dialog);

  const setFeedback = (text: string, kind: "error" | "notice" | "" = "") => {
    feedbackText = text;
    feedbackKind = kind;
    feedbackEl.textContent = text;
    feedbackEl.hidden = !text;
    feedbackEl.classList.toggle("is-error", kind === "error");
    feedbackEl.classList.toggle("is-notice", kind === "notice");
    feedbackEl.setAttribute("role", kind === "error" ? "alert" : "status");
  };

  const close = () => {
    if (closed) return;
    if (dialog.open) {
      dialog.close();
    } else {
      closed = true;
      loadGen += 1;
      wsLoadGen += 1;
      workspaceMembers = null;
      snapshot = null;
      body.replaceChildren();
      dialog.remove();
      opts.onClose();
    }
  };

  const handleAuthLoss = (status: number): boolean => {
    if (status === 404) {
      workspaceMembers = null;
      snapshot = null;
      body.replaceChildren();
      invalidateProjectMembersCache(project.id);
      opts.onChanged();
      close();
      return true;
    }
    if (status === 403) {
      canManage = false;
      workspaceMembers = null;
      pendingRemovalId = null;
      searchQuery = "";
      setFeedback(t("projectShare.readOnlyNotice"), "error");
      void refreshMembers();
      return true;
    }
    return false;
  };

  const formatApiError = (status: number, messageKey: string): string => {
    if (status === 409) return t("error.conflict");
    const translated = t(messageKey as MessageKey);
    return translated === messageKey ? t("error.generic") : translated;
  };

  const refreshMembers = async (): Promise<void> => {
    if (closed) return;
    const gen = ++loadGen;
    const projectId = project.id;
    const res = await listProjectMembers(projectId);
    if (closed || gen !== loadGen || project.id !== projectId) return;
    if (!res.ok) {
      if (handleAuthLoss(res.status)) return;
      setFeedback(formatApiError(res.status, res.messageKey), "error");
      render();
      return;
    }
    snapshot = res.data;
    if (res.data.leadRevision === undefined && canManage) {
      canManage = false;
      workspaceMembers = null;
      searchQuery = "";
    }
    if (project.visibility !== res.data.visibility) {
      project = { ...project, visibility: res.data.visibility };
    }
    opts.onSnapshot?.(res.data);
    render();
  };

  const loadCandidates = async (): Promise<void> => {
    if (closed || !canManage) return;
    const gen = ++wsLoadGen;
    const workspaceId = project.workspaceId;
    const res = await listWorkspaceMembers(workspaceId);
    if (closed || gen !== wsLoadGen || !canManage || project.workspaceId !== workspaceId) {
      return;
    }
    if (!res.ok) {
      if (res.status === 403 || res.status === 404) {
        workspaceMembers = null;
        workspaceMembersFailed = true;
      } else {
        workspaceMembersFailed = true;
      }
      render();
      return;
    }
    workspaceMembers = res.data.members;
    workspaceMembersFailed = false;
    render();
  };

  const runMutation = async (
    task: () => Promise<{ ok: boolean; status?: number; messageKey?: string }>,
    successMessage?: string,
  ): Promise<boolean> => {
    if (pending || closed || !canManage) return false;
    pending = true;
    setFeedback("");
    render();
    let result: { ok: boolean; status?: number; messageKey?: string };
    try {
      result = await task();
    } catch {
      result = { ok: false, status: 0, messageKey: "error.generic" };
    }
    if (closed) return false;
    pending = false;
    if (!result.ok) {
      if (result.status !== undefined && handleAuthLoss(result.status)) {
        return false;
      }
      setFeedback(
        formatApiError(result.status ?? 0, result.messageKey ?? "error.generic"),
        "error",
      );
      if (result.status === 409) {
        invalidateProjectMembersCache(project.id);
        await refreshMembers();
        opts.onChanged();
      } else {
        render();
      }
      return false;
    }
    invalidateProjectMembersCache(project.id);
    if (successMessage) setFeedback(successMessage, "notice");
    await refreshMembers();
    opts.onChanged();
    return true;
  };

  const renderSearchCandidates = (
    container: HTMLElement,
    members: readonly ProjectMemberDto[],
  ): void => {
    container.replaceChildren();
    if (!canManage) return;
    if (workspaceMembersFailed) {
      container.append(
        el("p", { cls: "prood-share-hint", text: t("projectShare.candidatesUnavailable") }),
      );
      return;
    }
    if (!workspaceMembers) {
      container.append(
        el("p", { cls: "prood-share-hint", text: t("admin.loading") }),
      );
      return;
    }
    const candidates = filterAddableWorkspaceMembers(workspaceMembers, members, searchQuery);
    if (candidates.length === 0) {
      const alreadyMember = hasMatchingExplicitMember(members, searchQuery);
      container.append(
        el("p", {
          cls: "prood-share-hint",
          attrs: { "data-share-candidates-empty": true },
          text: alreadyMember
            ? t("projectShare.alreadyMember")
            : t("projectShare.noCandidates"),
        }),
      );
      return;
    }
    const list = el("ul", {
      cls: "prood-share-list prood-share-candidate-list",
      attrs: { "data-share-candidates": true },
    });
    for (const candidate of candidates.slice(0, 12)) {
      const addBtn = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: pending,
        attrs: { "data-share-add-member": candidate.userId },
        text: t("projectShare.add"),
        on: {
          click: () => {
            void runMutation(
              () => addProjectMember(project.id, { userId: candidate.userId, role: addRole }),
              t("projectShare.memberAdded", { name: candidate.displayName }),
            );
          },
        },
      });
      list.append(
        el(
          "li",
          { cls: "prood-share-row", attrs: { "data-share-candidate-row": candidate.userId } },
          el(
            "div",
            { cls: "prood-share-identity" },
            makeAvatar(candidate, false),
            el(
              "div",
              { cls: "prood-share-person" },
              el("span", { cls: "prood-share-name", text: candidate.displayName }),
              el("span", { cls: "prood-share-sub", text: candidate.email }),
            ),
          ),
          el(
            "div",
            { cls: "prood-share-controls" },
            el("span", {
              cls: "prood-badge",
              text: t(roleLabelKey(candidate.role)),
            }),
            addBtn,
          ),
        ),
      );
    }
    container.append(list);
  };

  const render = (): void => {
    if (closed) return;
    heading.textContent = t("projectShare.title", { name: project.name });
    const focused = document.activeElement;
    const focusedSearch =
      focused instanceof HTMLInputElement && focused.hasAttribute("data-share-member-search");
    const selStart = focusedSearch ? focused.selectionStart : null;
    const selEnd = focusedSearch ? focused.selectionEnd : null;

    const currentVisibility: ProjectVisibility = snapshot?.visibility ?? project.visibility;
    const members = snapshot?.members ?? [];
    const leadId = snapshot?.leadId ?? null;
    const { participants, inherited } = partitionProjectMembers(members, leadId);

    const sections: HTMLElement[] = [];

    // 1. Visibility / Sharing scope
    const visSelect = canManage
      ? el(
          "select",
          {
            id: "prood-share-visibility",
            cls: "prood-select",
            disabled: pending,
            attrs: { "data-share-visibility": true },
            on: {
              change: (event) => {
                const next = (event.currentTarget as HTMLSelectElement).value as ProjectVisibility;
                if (next === currentVisibility) return;
                void runMutation(async () => {
                  const res = await updateProject(project.id, {
                    expectedVersion: project.version,
                    visibility: next,
                  });
                  if (res.ok) {
                    project = res.data.project;
                  }
                  return res;
                }, t("projectShare.visibilityUpdated"));
              },
            },
          },
          el("option", {
            val: "workspace",
            selected: currentVisibility === "workspace",
            text: t("project.visibility.workspace"),
          }),
          el("option", {
            val: "private",
            selected: currentVisibility === "private",
            text: t("project.visibility.private"),
          }),
        )
      : el("span", {
          cls: "prood-badge",
          attrs: { "data-share-visibility-badge": currentVisibility },
          text: t(
            currentVisibility === "private"
              ? "project.visibility.private"
              : "project.visibility.workspace",
          ),
        });

    sections.push(
      el(
        "section",
        { cls: "prood-share-section" },
        el(
          "div",
          { cls: "prood-share-section-row" },
          el(
            "div",
            {},
            el("h2", { cls: "prood-share-section-title", text: t("projectShare.visibilityTitle") }),
            el("p", {
              cls: "prood-share-hint",
              text: t(
                currentVisibility === "private"
                  ? "projectShare.visibilityPrivateHint"
                  : "projectShare.visibilityWorkspaceHint",
              ),
            }),
          ),
          visSelect,
        ),
      ),
    );

    // 2. Project lead
    const assignableMembers = members.filter((m) => m.assignable);
    const currentLead = leadId ? members.find((m) => m.userId === leadId) ?? null : null;
    const leadControl = canManage
      ? el(
          "select",
          {
            id: "prood-share-lead",
            cls: "prood-select",
            disabled: pending || !snapshot,
            attrs: { "data-share-lead-select": true, "aria-label": t("projectHeader.lead") },
            on: {
              change: (event) => {
                const nextLeadId = ((event.currentTarget as HTMLSelectElement).value || null) as UserId | null;
                if (nextLeadId === (leadId ?? null)) return;
                void runMutation(
                  () =>
                    updateProjectLead(project.id, {
                      leadId: nextLeadId,
                      ...(snapshot?.leadRevision !== undefined
                        ? { expectedRevision: snapshot.leadRevision }
                        : {}),
                    }),
                  t("projectShare.leadUpdated"),
                );
              },
            },
          },
          el("option", {
            val: "",
            selected: !leadId,
            text: t("projectHeader.leadUnset"),
          }),
          ...assignableMembers.map((m) =>
            el("option", {
              val: m.userId,
              selected: m.userId === leadId,
              text: m.displayName,
            }),
          ),
        )
      : el("span", {
          cls: "prood-share-lead-value",
          attrs: { "data-share-lead-value": currentLead?.userId ?? "" },
          text: currentLead ? currentLead.displayName : t("projectHeader.leadUnset"),
        });

    sections.push(
      el(
        "section",
        { cls: "prood-share-section" },
        el(
          "div",
          { cls: "prood-share-section-row" },
          el(
            "div",
            {},
            el("h2", { cls: "prood-share-section-title", text: t("projectHeader.lead") }),
            el("p", { cls: "prood-share-hint", text: t("projectShare.leadHint") }),
          ),
          leadControl,
        ),
      ),
    );

    // 3. Add member search (managers only)
    if (canManage) {
      const candidateHost = el("div", { cls: "prood-share-candidates-wrap" });
      const searchInput = el("input", {
        type: "search",
        cls: "prood-input",
        val: searchQuery,
        disabled: pending,
        placeholder: t("projectShare.searchPlaceholder"),
        attrs: {
          "data-share-member-search": true,
          "aria-label": t("projectShare.searchPlaceholder"),
          autofocus: true,
        },
        on: {
          input: () => {
            searchQuery = searchInput.value;
            renderSearchCandidates(candidateHost, members);
          },
        },
      });
      const roleSelect = el(
        "select",
        {
          cls: "prood-select",
          disabled: pending,
          attrs: {
            "data-share-member-add-role": true,
            "aria-label": t("projectShare.roleLabel"),
          },
          on: {
            change: () => {
              addRole = roleSelect.value as ProjectRole;
            },
          },
        },
        ...ROLE_OPTIONS.map((role) =>
          el("option", { val: role, selected: role === addRole, text: t(roleLabelKey(role)) }),
        ),
      );
      renderSearchCandidates(candidateHost, members);
      sections.push(
        el(
          "section",
          { cls: "prood-share-section", attrs: { "data-share-add-section": true } },
          el("h2", { cls: "prood-share-section-title", text: t("projectShare.addTitle") }),
          el("div", { cls: "prood-share-search-row" }, searchInput, roleSelect),
          candidateHost,
        ),
      );
    }

    // 4. Explicit participants (+ unadded lead)
    const participantsList = el("ul", {
      cls: "prood-share-list",
      attrs: { "data-share-participants-list": true },
    });
    if (!snapshot) {
      participantsList.append(el("li", { cls: "prood-share-hint", text: t("admin.loading") }));
    } else if (participants.length === 0) {
      participantsList.append(
        el("li", { cls: "prood-share-hint", text: t("projectHeader.noParticipants") }),
      );
    } else {
      for (const member of participants) {
        const isLead = Boolean(leadId && member.userId === leadId);
        const hasExplicit = member.projectRole !== null;
        const roleDisplay = member.projectRole ?? member.effectiveRole;
        const removalInfo = describeRemovalEffectiveRole(member, currentVisibility);
        const isConfirming = pendingRemovalId === member.userId;

        const controls: (HTMLElement | null)[] = [];
        if (canManage && hasExplicit) {
          const select = el(
            "select",
            {
              cls: "prood-select prood-select-compact",
              disabled: pending,
              attrs: {
                "data-share-member-role": member.userId,
                "aria-label": t("projectShare.roleFor", { name: member.displayName }),
              },
              on: {
                change: () => {
                  const nextRole = select.value as ProjectRole;
                  if (nextRole === member.projectRole) return;
                  void runMutation(
                    () => updateProjectMemberRole(project.id, member.userId, { role: nextRole, expectedMembershipVersion: member.membershipVersion ?? "" }),
                    t("projectShare.roleUpdated"),
                  );
                },
              },
            },
            ...ROLE_OPTIONS.map((role) =>
              el("option", {
                val: role,
                selected: role === member.projectRole,
                text: t(roleLabelKey(role)),
              }),
            ),
          );
          controls.push(select);
          controls.push(
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: pending,
              attrs: { "data-share-member-remove": member.userId },
              text: t("projectShare.remove"),
              on: {
                click: () => {
                  if (removalInfo.remainingRole !== null && !isConfirming) {
                    pendingRemovalId = member.userId;
                    render();
                    return;
                  }
                  pendingRemovalId = null;
                  const doneMsg =
                    removalInfo.remainingRole !== null
                      ? t(
                          removalInfo.reason === "workspace_admin"
                            ? "projectShare.removedStillAdmin"
                            : "projectShare.removedStillWorkspace",
                          {
                            name: member.displayName,
                            role: t(roleLabelKey(removalInfo.remainingRole)),
                          },
                        )
                      : t("projectShare.removedLostAccess", { name: member.displayName });
                  void runMutation(
                    () => removeProjectMember(project.id, member.userId, member.membershipVersion),
                    doneMsg,
                  );
                },
              },
            }),
          );
        } else {
          if (roleDisplay) {
            controls.push(
              el("span", { cls: "prood-badge", text: t(roleLabelKey(roleDisplay)) }),
            );
          }
          if (canManage && !hasExplicit) {
            controls.push(
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: pending,
                attrs: { "data-share-add-member": member.userId },
                text: t("projectShare.add"),
                on: {
                  click: () => {
                    void runMutation(
                      () => addProjectMember(project.id, { userId: member.userId, role: "member" }),
                      t("projectShare.memberAdded", { name: member.displayName }),
                    );
                  },
                },
              }),
            );
          }
        }

        const item = el(
          "li",
          {
            cls: "prood-share-row",
            attrs: { "data-share-member-row": member.userId },
          },
          el(
            "div",
            { cls: "prood-share-identity" },
            makeAvatar(member, isLead),
            el(
              "div",
              { cls: "prood-share-person" },
              el(
                "span",
                { cls: "prood-share-name-line" },
                el("span", { cls: "prood-share-name", text: member.displayName }),
                isLead &&
                  el("span", {
                    cls: "prood-badge prood-share-lead-badge",
                    text: t("projectHeader.lead"),
                  }),
                !hasExplicit &&
                  isLead &&
                  el("span", {
                    cls: "prood-share-meta",
                    text: t("projectHeader.viaWorkspace"),
                  }),
              ),
              canManage && el("span", { cls: "prood-share-sub", text: member.email }),
            ),
          ),
          el("div", { cls: "prood-share-controls" }, ...controls),
        );

        if (isConfirming && removalInfo.remainingRole !== null) {
          const explainKey: MessageKey =
            removalInfo.reason === "workspace_admin"
              ? "projectShare.removeExplainAdmin"
              : "projectShare.removeExplainWorkspace";
          const note = el(
            "div",
            {
              cls: "prood-share-remove-note",
              attrs: { "data-share-remove-explanation": member.userId, role: "status" },
            },
            el("span", {
              text: t(explainKey, { role: t(roleLabelKey(removalInfo.remainingRole)) }),
            }),
            el(
              "div",
              { cls: "prood-share-controls" },
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                text: t("action.cancel"),
                on: {
                  click: () => {
                    pendingRemovalId = null;
                    render();
                  },
                },
              }),
              el("button", {
                type: "button",
                cls: "prood-btn-primary prood-btn-compact",
                disabled: pending,
                attrs: { "data-share-member-remove-confirm": member.userId },
                text: t("projectShare.confirmRemove"),
                on: {
                  click: () => {
                    pendingRemovalId = null;
                    const doneMsg = t(
                      removalInfo.reason === "workspace_admin"
                        ? "projectShare.removedStillAdmin"
                        : "projectShare.removedStillWorkspace",
                      {
                        name: member.displayName,
                        role: t(roleLabelKey(removalInfo.remainingRole!)),
                      },
                    );
                    void runMutation(
                      () => removeProjectMember(project.id, member.userId, member.membershipVersion),
                      doneMsg,
                    );
                  },
                },
              }),
            ),
          );
          item.classList.add("is-confirming");
          item.append(note);
        }

        participantsList.append(item);
      }
    }

    sections.push(
      el(
        "section",
        { cls: "prood-share-section" },
        el("h2", {
          cls: "prood-share-section-title",
          text: t("projectShare.participantsTitle", { count: participants.length }),
        }),
        participantsList,
      ),
    );

    // 5. Inherited workspace access
    if (inherited.length > 0) {
      const inheritedList = el("ul", {
        cls: "prood-share-list",
        attrs: { "data-share-inherited-list": true },
      });
      for (const member of inherited) {
        const effRole = member.effectiveRole;
        inheritedList.append(
          el(
            "li",
            {
              cls: "prood-share-row",
              attrs: { "data-share-inherited-row": member.userId },
            },
            el(
              "div",
              { cls: "prood-share-identity" },
              makeAvatar(member, false),
              el(
                "div",
                { cls: "prood-share-person" },
                el(
                  "span",
                  { cls: "prood-share-name-line" },
                  el("span", { cls: "prood-share-name", text: member.displayName }),
                  el("span", {
                    cls: "prood-share-meta",
                    text: t(
                      member.workspaceRole === "admin"
                        ? "projectHeader.viaWorkspaceAdmin"
                        : "projectHeader.viaWorkspace",
                    ),
                  }),
                ),
                canManage && el("span", { cls: "prood-share-sub", text: member.email }),
              ),
            ),
            el(
              "div",
              { cls: "prood-share-controls" },
              effRole && el("span", { cls: "prood-badge", text: t(roleLabelKey(effRole)) }),
              canManage &&
                el("button", {
                  type: "button",
                  cls: "prood-btn-secondary prood-btn-compact",
                  disabled: pending,
                  attrs: { "data-share-add-member": member.userId },
                  text: t("projectShare.add"),
                  on: {
                    click: () => {
                      void runMutation(
                        () => addProjectMember(project.id, { userId: member.userId, role: "member" }),
                        t("projectShare.memberAdded", { name: member.displayName }),
                      );
                    },
                  },
                }),
            ),
          ),
        );
      }
      sections.push(
        el(
          "section",
          { cls: "prood-share-section", attrs: { "data-share-inherited-section": true } },
          el("h2", {
            cls: "prood-share-section-title",
            text: t("projectHeader.inheritedAccess", { count: inherited.length }),
          }),
          inheritedList,
        ),
      );
    }

    body.replaceChildren(...sections);
    setFeedback(feedbackText, feedbackKind);

    if (focusedSearch) {
      const nextInput = body.querySelector<HTMLInputElement>("[data-share-member-search]");
      if (nextInput) {
        nextInput.focus({ preventScroll: true });
        if (selStart !== null && selEnd !== null) {
          try {
            nextInput.setSelectionRange(selStart, selEnd);
          } catch {
            // Ignore selection errors on search inputs in environments that disallow it.
          }
        }
      }
    }
  };

  render();
  document.body.append(dialog);
  dialog.showModal();
  void refreshMembers();
  if (canManage) void loadCandidates();

  return {
    close,
    refresh: () => {
      if (closed) return;
      void refreshMembers();
      if (canManage) void loadCandidates();
    },
    syncProject: (nextProject, nextCanManage) => {
      if (closed) return;
      if (nextProject.id !== project.id) {
        close();
        return;
      }
      const nextEditable = nextCanManage && !nextProject.archivedAt && !nextProject.deletedAt;
      const gainedManage = !canManage && nextEditable;
      project = nextProject;
      canManage = nextEditable;
      if (!canManage) {
        workspaceMembers = null;
        searchQuery = "";
        pendingRemovalId = null;
      } else if (gainedManage) {
        void loadCandidates();
      }
      render();
    },
    isOpen: () => !closed && dialog.open,
  };
}
