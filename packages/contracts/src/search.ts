import type { NoteId, ProjectId, TaskPublicId } from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export type WorkspaceSearchEntityType = "task" | "note";

/**
 * Deterministic cross-entity ranking emitted by both SQLite and PostgreSQL.
 * Ordered from highest to lowest priority; ties fall back to `updatedAt DESC`,
 * `entityType` (`task` before `note`), then `id DESC`.
 */
export type WorkspaceSearchMatchField =
  | "exact_id"
  | "exact_key"
  | "title_exact"
  | "title_prefix"
  | "title_match"
  | "body_match";

export interface WorkspaceSearchItemDto {
  entityType: WorkspaceSearchEntityType;
  id: TaskPublicId | NoteId;
  /** Effective project for inherited subtasks; `null` for workspace-level notes. */
  projectId: ProjectId | null;
  title: string;
  snippet: string;
  matchField: WorkspaceSearchMatchField;
  issueKey?: string | null;
  icon?: string | null;
  updatedAt: string;
}

export interface WorkspaceSearchResponse {
  contractVersion: typeof CONTRACT_VERSION;
  query: string;
  items: WorkspaceSearchItemDto[];
}

export interface WorkspaceSearchQuery {
  query: string;
  types?: WorkspaceSearchEntityType[];
  projectId?: ProjectId | null;
  limit?: number;
}
