import type { ProjectDto } from "@prood/contracts";

/**
 * Returns `true` when the active user holds write permissions (`admin` or `member`)
 * on an active (non-archived, non-deleted) project.
 */
export function canWriteProject(
  project: ProjectDto | null | undefined,
): boolean {
  return Boolean(
    project &&
      (project.myRole === "admin" || project.myRole === "member") &&
      project.archivedAt == null &&
      project.deletedAt == null,
  );
}

/**
 * Returns `true` when the active user holds project admin permissions
 * on an active (non-archived, non-deleted) project.
 */
export function canManageProject(
  project: ProjectDto | null | undefined,
): boolean {
  return Boolean(
    project &&
      project.myRole === "admin" &&
      project.archivedAt == null &&
      project.deletedAt == null,
  );
}
