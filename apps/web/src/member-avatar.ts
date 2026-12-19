import type { ProjectMemberDto, WorkspaceMemberDto } from "@prood/contracts";
import {
  AVATAR_COLORS,
  isValidAvatarColor,
  resolveEffectiveProjectRole,
  type AvatarColor,
  type ProjectRole,
  type ProjectVisibility,
  type UserId,
} from "@prood/domain";

const PROJECT_ROLE_RANK: Record<ProjectRole, number> = {
  admin: 0,
  member: 1,
  viewer: 2,
};

/** Returns 1-2 grapheme-safe initials for display inside a circular member avatar. */
export function avatarInitials(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) return "?";
  const parts = trimmed.split(/\s+/);
  if (parts.length >= 2) {
    const first = Array.from(parts[0] ?? "")[0] ?? "";
    const second = Array.from(parts[1] ?? "")[0] ?? "";
    return `${first}${second}`.toUpperCase() || "?";
  }
  return Array.from(trimmed).slice(0, 2).join("").toUpperCase() || "?";
}

/** Uses the user's explicit avatar color, otherwise deterministically picks one by userId. */
export function resolveAvatarColor(
  color: AvatarColor | null | undefined,
  userId: string,
): AvatarColor {
  if (color && isValidAvatarColor(color)) return color;
  let hash = 0;
  for (let i = 0; i < userId.length; i += 1) {
    hash = (hash * 31 + userId.charCodeAt(i)) >>> 0;
  }
  return AVATAR_COLORS[hash % AVATAR_COLORS.length]!;
}

function compareDisplayNameAndId(
  a: { displayName: string; userId: string },
  b: { displayName: string; userId: string },
): number {
  if (a.displayName !== b.displayName) {
    return a.displayName < b.displayName ? -1 : 1;
  }
  return a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0;
}

export interface PartitionedProjectMembers {
  participants: ProjectMemberDto[];
  inherited: ProjectMemberDto[];
}

/**
 * Separates explicit project participants (plus the active project lead) from users
 * who only hold inherited workspace access. Participants are ordered lead-first,
 * then by project role (`admin` -> `member` -> `viewer`), then by display name.
 */
export function partitionProjectMembers(
  members: readonly ProjectMemberDto[],
  leadId: UserId | null | undefined,
): PartitionedProjectMembers {
  const participants: ProjectMemberDto[] = [];
  const inherited: ProjectMemberDto[] = [];
  for (const member of members) {
    const isLead = Boolean(leadId && member.userId === leadId);
    if (member.projectRole !== null || isLead) {
      participants.push(member);
    } else if (member.effectiveRole !== null) {
      inherited.push(member);
    }
  }
  participants.sort((a, b) => {
    const aLead = Boolean(leadId && a.userId === leadId);
    const bLead = Boolean(leadId && b.userId === leadId);
    if (aLead !== bLead) return aLead ? -1 : 1;
    const aRank = a.projectRole !== null ? PROJECT_ROLE_RANK[a.projectRole] : 99;
    const bRank = b.projectRole !== null ? PROJECT_ROLE_RANK[b.projectRole] : 99;
    if (aRank !== bRank) return aRank - bRank;
    return compareDisplayNameAndId(a, b);
  });
  inherited.sort((a, b) => {
    const aWsAdmin = a.workspaceRole === "admin";
    const bWsAdmin = b.workspaceRole === "admin";
    if (aWsAdmin !== bWsAdmin) return aWsAdmin ? -1 : 1;
    return compareDisplayNameAndId(a, b);
  });
  return { participants, inherited };
}

/** Slices participants for the header avatar stack and computes the exact `+N` overflow count. */
export function sliceHeaderAvatars(
  participants: readonly ProjectMemberDto[],
  maxVisible: number,
): { visible: ProjectMemberDto[]; overflowCount: number } {
  const cap = Math.max(0, Math.floor(maxVisible));
  if (participants.length === 0 || cap === 0) {
    return { visible: [], overflowCount: participants.length };
  }
  const visible = participants.slice(0, cap);
  return {
    visible,
    overflowCount: Math.max(0, participants.length - visible.length),
  };
}

/**
 * Returns active workspace members not yet explicitly added to the project
 * whose display name or email matches the search query.
 */
export function filterAddableWorkspaceMembers(
  workspaceMembers: readonly WorkspaceMemberDto[],
  projectMembers: readonly ProjectMemberDto[],
  query: string,
): WorkspaceMemberDto[] {
  const explicitIds = new Set<string>();
  for (const member of projectMembers) {
    if (member.projectRole !== null) {
      explicitIds.add(member.userId);
    }
  }
  const needle = query.trim().toLowerCase();
  const seen = new Set<string>();
  const matches: WorkspaceMemberDto[] = [];
  for (const member of workspaceMembers) {
    if (member.disabledAt !== null) continue;
    if (explicitIds.has(member.userId)) continue;
    if (seen.has(member.userId)) continue;
    if (needle) {
      const hayName = member.displayName.toLowerCase();
      const hayEmail = member.email.toLowerCase();
      if (!hayName.includes(needle) && !hayEmail.includes(needle)) {
        continue;
      }
    }
    seen.add(member.userId);
    matches.push(member);
  }
  matches.sort(compareDisplayNameAndId);
  return matches;
}

export interface RemovalEffectiveRoleInfo {
  remainingRole: ProjectRole | null;
  reason: "none" | "workspace_admin" | "workspace_visibility";
}

/** Explains the effective role a member retains after removing their explicit project membership. */
export function describeRemovalEffectiveRole(
  member: Pick<ProjectMemberDto, "workspaceRole">,
  visibility: ProjectVisibility,
): RemovalEffectiveRoleInfo {
  const remainingRole = resolveEffectiveProjectRole({
    workspaceRole: member.workspaceRole,
    projectVisibility: visibility,
    projectMembershipRole: null,
  });
  if (remainingRole === null) {
    return { remainingRole: null, reason: "none" };
  }
  if (member.workspaceRole === "admin") {
    return { remainingRole, reason: "workspace_admin" };
  }
  return { remainingRole, reason: "workspace_visibility" };
}

/** Checks whether a query matches at least one already-explicit project member (for duplicate feedback). */
export function hasMatchingExplicitMember(
  projectMembers: readonly ProjectMemberDto[],
  query: string,
): boolean {
  const needle = query.trim().toLowerCase();
  if (!needle) return false;
  return projectMembers.some(
    (member) =>
      member.projectRole !== null &&
      (member.displayName.toLowerCase().includes(needle) ||
        member.email.toLowerCase().includes(needle)),
  );
}
