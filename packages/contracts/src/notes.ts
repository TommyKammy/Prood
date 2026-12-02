import type {
  NoteId,
  NoteRevisionId,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export interface NoteResolvedPageDto {
  id: string;
  title: string;
  icon?: string;
  kind: "note" | "task";
}

export interface NoteSummaryDto {
  id: NoteId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  title: string;
  icon: string | null;
  version: number;
  createdBy: UserId | null;
  updatedBy: UserId | null;
  createdAt: string;
  updatedAt: string;
  deletedAt: string | null;
}

export interface NoteDto extends NoteSummaryDto {
  docJson: string;
  /** Viewer-authorized metadata map for referenced page/task IDs in this note. */
  resolvedPages: Record<string, NoteResolvedPageDto>;
}

export interface NoteRevisionSummaryDto {
  id: NoteRevisionId;
  noteId: NoteId;
  version: number;
  title: string;
  createdBy: UserId | null;
  createdAt: string;
}

export interface NoteRevisionDto extends NoteRevisionSummaryDto {
  docJson: string;
  resolvedPages: Record<string, NoteResolvedPageDto>;
}

export interface NotePageSuggestionDto {
  id: string;
  title: string;
  icon?: string;
  kind: "note" | "task";
  projectId: ProjectId | null;
}

export interface CreateNoteRequest {
  workspaceId?: WorkspaceId;
  projectId?: ProjectId | null;
  title?: string;
  icon?: string | null;
  docJson?: string;
}

export interface UpdateNoteRequest {
  title?: string;
  icon?: string | null;
  docJson?: string;
  expectedVersion: number;
}

export interface RestoreNoteRevisionRequest {
  revisionId: NoteRevisionId;
  expectedVersion: number;
}

export interface DeleteNoteRequest {
  expectedVersion?: number;
}

export interface NoteResponse {
  contractVersion: typeof CONTRACT_VERSION;
  note: NoteDto;
  idempotentReplay?: boolean;
}

export interface ListNotesResponse {
  contractVersion: typeof CONTRACT_VERSION;
  notes: NoteSummaryDto[];
}

export interface NoteSearchHitDto extends NoteSummaryDto {
  snippet: string;
}

export interface SearchNotesResponse {
  contractVersion: typeof CONTRACT_VERSION;
  notes: NoteSearchHitDto[];
  total: number;
}

export interface ListNoteRevisionsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  revisions: NoteRevisionSummaryDto[];
}

export interface NoteRevisionResponse {
  contractVersion: typeof CONTRACT_VERSION;
  revision: NoteRevisionDto;
}

export interface DeleteNoteResponse {
  contractVersion: typeof CONTRACT_VERSION;
  noteId: NoteId;
  version: number;
  deletedAt: string;
  idempotentReplay?: boolean;
}

export interface NotePageSuggestionsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  pages: NotePageSuggestionDto[];
}
