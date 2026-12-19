import { describe, expect, it } from "vitest";
import type { ProjectMemberDto, WorkspaceMemberDto } from "@prood/contracts";
import type { UserId } from "@prood/domain";
import {
  avatarInitials,
  describeRemovalEffectiveRole,
  filterAddableWorkspaceMembers,
  hasMatchingExplicitMember,
  partitionProjectMembers,
  resolveAvatarColor,
  sliceHeaderAvatars,
} from "../../apps/web/src/member-avatar.js";

function makeProjectMember(
  id: string,
  displayName: string,
  opts: Partial<ProjectMemberDto> = {},
): ProjectMemberDto {
  return {
    userId: id as UserId,
    email: `${id}@example.com`,
    displayName,
    workspaceRole: "member",
    projectRole: null,
    effectiveRole: "member",
    assignable: true,
    ...opts,
  };
}

function makeWorkspaceMember(
  id: string,
  displayName: string,
  opts: Partial<WorkspaceMemberDto> = {},
): WorkspaceMemberDto {
  return {
    userId: id as UserId,
    email: `${id}@example.com`,
    displayName,
    role: "member",
    disabledAt: null,
    createdAt: "2026-01-01T00:00:00.000Z",
    updatedAt: "2026-01-01T00:00:00.000Z",
    ...opts,
  };
}

describe("Phase 21 member-avatar helpers", () => {
  it("computes initials safely for English, Japanese, multi-word, and empty names", () => {
    expect(avatarInitials("Taro Yamada")).toBe("TY");
    expect(avatarInitials("  alice   smith  ")).toBe("AS");
    expect(avatarInitials("田中太郎")).toBe("田中");
    expect(avatarInitials("Alice")).toBe("AL");
    expect(avatarInitials("")).toBe("?");
    expect(avatarInitials("   ")).toBe("?");
  });

  it("uses explicit avatar colors and falls back deterministically", () => {
    expect(resolveAvatarColor("emerald", "usr_1")).toBe("emerald");
    const first = resolveAvatarColor(null, "usr_01abc");
    const second = resolveAvatarColor(undefined, "usr_01abc");
    expect(first).toBe(second);
  });

  it("counts only explicit participants (plus unadded lead) and excludes inherited WS members", () => {
    // 100 workspace members, 5 explicit participants -> 3 visible + 2 overflow
    const explicit = [
      makeProjectMember("usr_v", "Viewer One", { projectRole: "viewer", effectiveRole: "viewer", assignable: false }),
      makeProjectMember("usr_m2", "Member Two", { projectRole: "member" }),
      makeProjectMember("usr_m1", "Member One", { projectRole: "member" }),
      makeProjectMember("usr_a", "Admin One", { workspaceRole: "admin", projectRole: "admin" }),
      makeProjectMember("usr_l", "Lead Member", { projectRole: "member" }),
    ];
    const inherited = Array.from({ length: 95 }, (_, idx) =>
      makeProjectMember(`usr_ws_${idx}`, `WS User ${idx}`, {
        workspaceRole: idx === 0 ? "admin" : "member",
        projectRole: null,
        effectiveRole: idx === 0 ? "admin" : "member",
      }),
    );

    const { participants, inherited: onlyInherited } = partitionProjectMembers(
      [...explicit, ...inherited],
      "usr_l" as UserId,
    );
    expect(participants).toHaveLength(5);
    expect(onlyInherited).toHaveLength(95);
    expect(participants.map((m) => m.userId)).toEqual([
      "usr_l",
      "usr_a",
      "usr_m1",
      "usr_m2",
      "usr_v",
    ]);
    // Workspace admin without explicit membership stays first in inherited list
    expect(onlyInherited[0]?.userId).toBe("usr_ws_0");

    const desktop = sliceHeaderAvatars(participants, 3);
    expect(desktop.visible).toHaveLength(3);
    expect(desktop.overflowCount).toBe(2);

    const narrow = sliceHeaderAvatars(participants, 2);
    expect(narrow.visible).toHaveLength(2);
    expect(narrow.overflowCount).toBe(3);

    expect(sliceHeaderAvatars(participants.slice(0, 3), 3).overflowCount).toBe(0);
    expect(sliceHeaderAvatars([], 3)).toEqual({ visible: [], overflowCount: 0 });
  });

  it("includes an unadded lead in participants ahead of explicit members", () => {
    const members = [
      makeProjectMember("usr_admin", "Admin", { projectRole: "admin" }),
      makeProjectMember("usr_lead", "Lead via WS", { projectRole: null, effectiveRole: "member" }),
      makeProjectMember("usr_other", "Other via WS", { projectRole: null, effectiveRole: "member" }),
    ];
    const { participants, inherited } = partitionProjectMembers(members, "usr_lead" as UserId);
    expect(participants.map((m) => m.userId)).toEqual(["usr_lead", "usr_admin"]);
    expect(inherited.map((m) => m.userId)).toEqual(["usr_other"]);
  });

  it("filters addable workspace members by name/email, excluding disabled and explicit members", () => {
    const ws = [
      makeWorkspaceMember("usr_a", "Alice Tanaka", { email: "alice@example.com" }),
      makeWorkspaceMember("usr_b", "Bob Sato", { email: "bob@example.com" }),
      makeWorkspaceMember("usr_c", "Charlie Disabled", { email: "charlie@example.com", disabledAt: "2026-01-02T00:00:00Z" }),
      makeWorkspaceMember("usr_d", "Bob Sato", { email: "bob2@example.com" }),
    ];
    const projectMembers = [
      makeProjectMember("usr_a", "Alice Tanaka", { projectRole: "member" }),
    ];

    expect(filterAddableWorkspaceMembers(ws, projectMembers, "").map((m) => m.userId)).toEqual([
      "usr_b",
      "usr_d",
    ]);
    expect(filterAddableWorkspaceMembers(ws, projectMembers, "BOB2@EXAMPLE").map((m) => m.userId)).toEqual([
      "usr_d",
    ]);
    expect(hasMatchingExplicitMember(projectMembers, "alice")).toBe(true);
    expect(hasMatchingExplicitMember(projectMembers, "bob")).toBe(false);
  });

  it("explains remaining effective role when removing direct project membership", () => {
    expect(describeRemovalEffectiveRole({ workspaceRole: "member" }, "private")).toEqual({
      remainingRole: null,
      reason: "none",
    });
    expect(describeRemovalEffectiveRole({ workspaceRole: "member" }, "workspace")).toEqual({
      remainingRole: "member",
      reason: "workspace_visibility",
    });
    expect(describeRemovalEffectiveRole({ workspaceRole: "viewer" }, "workspace")).toEqual({
      remainingRole: "viewer",
      reason: "workspace_visibility",
    });
    expect(describeRemovalEffectiveRole({ workspaceRole: "admin" }, "private")).toEqual({
      remainingRole: "admin",
      reason: "workspace_admin",
    });
  });
});
