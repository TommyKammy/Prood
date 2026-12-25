import type { ProjectMemberListResponse, ProjectOverviewDto } from "@prood/contracts";
import type { ProjectRole } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { avatarInitials, partitionProjectMembers, resolveAvatarColor } from "../member-avatar.js";
import type { Translate } from "./shared.js";

function roleLabelKey(role: ProjectRole): MessageKey {
  if (role === "admin") return "role.admin";
  if (role === "member") return "role.member";
  return "role.viewer";
}

export function renderTeamCard(
  ov: ProjectOverviewDto,
  t: Translate,
  opts: { onOpenShareDialog: (opener: HTMLElement) => void },
  members: ProjectMemberListResponse | null,
): HTMLElement {
  const card = el("section", {
    cls: "prood-overview-card",
    attrs: { "data-overview-section": "team" },
  });
  const head = el(
    "div",
    { cls: "prood-overview-card-head" },
    el("h2", {
      cls: "prood-overview-card-title",
      text: t("overview.teamTitle"),
    }),
  );
  card.append(head);

  if (members) {
    const { participants } = partitionProjectMembers(
      members.members,
      members.leadId,
    );
    const lead = members.leadId
      ? (participants.find((m) => m.userId === members.leadId) ?? null)
      : null;
    const rest = lead
      ? participants.filter((m) => m.userId !== lead.userId)
      : participants;
    card.append(
      el("span", {
        cls: "prood-overview-subbox-label",
        text: t("overview.leadLabel"),
      }),
    );
    if (lead) {
      card.append(
        el(
          "div",
          {
            cls: "prood-overview-member-row",
            attrs: { "data-overview-lead-id": lead.userId },
          },
          el("span", {
            cls: `prood-overview-avatar prood-avatar-tone--${resolveAvatarColor(lead.avatarColor, lead.userId)}`,
            text: avatarInitials(lead.displayName),
          }),
          el(
            "div",
            { cls: "prood-overview-member-info" },
            el("span", {
              cls: "prood-overview-member-name",
              text: lead.displayName,
            }),
            ...(lead.effectiveRole
              ? [
                  el("span", {
                    cls: "prood-overview-member-meta",
                    text: t(roleLabelKey(lead.effectiveRole)),
                  }),
                ]
              : []),
          ),
        ),
      );
    } else {
      card.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.leadUnset"),
        }),
      );
    }

    card.append(
      el("span", {
        cls: "prood-overview-subbox-label",
        attrs: { "data-overview-member-count": String(participants.length) },
        text: t("overview.membersLabel", { count: participants.length }),
      }),
    );
    const list = el("div", {
      cls: "prood-overview-list",
      attrs: { "data-overview-members-list": true },
    });
    for (const m of rest.slice(0, 12)) {
      list.append(
        el(
          "div",
          {
            cls: "prood-overview-member-row",
            attrs: { "data-overview-member-id": m.userId },
          },
          el("span", {
            cls: `prood-overview-avatar prood-avatar-tone--${resolveAvatarColor(m.avatarColor, m.userId)}`,
            text: avatarInitials(m.displayName),
          }),
          el(
            "div",
            { cls: "prood-overview-member-info" },
            el("span", {
              cls: "prood-overview-member-name",
              text: m.displayName,
            }),
            ...(m.effectiveRole
              ? [
                  el("span", {
                    cls: "prood-overview-member-meta",
                    text: t(roleLabelKey(m.effectiveRole)),
                  }),
                ]
              : []),
          ),
        ),
      );
    }
    card.append(list);
  }

  if (ov.canManage) {
    const manageBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-btn-full",
      text: t("overview.manageMembers"),
      attrs: { "data-overview-manage-members": true },
      on: { click: () => opts.onOpenShareDialog(manageBtn) },
    });
    card.append(manageBtn);
  }
  return card;
}
