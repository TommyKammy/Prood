import type {
  AttachmentId,
  AttachmentOwnerType,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export interface AttachmentDto {
  id: AttachmentId;
  workspaceId: WorkspaceId;
  projectId: ProjectId | null;
  ownerType: AttachmentOwnerType;
  ownerId: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  isInlineImage: boolean;
  version: number;
  url: string;
  uploadedBy: UserId | null;
  createdAt: string;
  deletedAt: string | null;
}

export interface UploadAttachmentResponse {
  contractVersion: typeof CONTRACT_VERSION;
  attachment: AttachmentDto;
  idempotentReplay?: boolean;
}

export interface ListAttachmentsResponse {
  contractVersion: typeof CONTRACT_VERSION;
  attachments: AttachmentDto[];
}

export interface DeleteAttachmentRequest {
  expectedVersion?: number;
}

export interface DeleteAttachmentResponse {
  contractVersion: typeof CONTRACT_VERSION;
  attachmentId: AttachmentId;
  version: number;
  deletedAt: string;
  idempotentReplay?: boolean;
}

export type ProjectFileTypeFilter = "all" | "image" | "pdf" | "other";

export type ProjectFileStatusFilter = "active" | "deleted";

export interface ProjectFileItemDto {
  attachment: AttachmentDto;
  ownerType: AttachmentOwnerType;
  ownerId: string;
  ownerTitle: string;
  ownerIssueKey: string | null;
  uploadedByDisplayName: string | null;
  canWrite: boolean;
}

export interface ListProjectFilesResponse {
  contractVersion: typeof CONTRACT_VERSION;
  items: ProjectFileItemDto[];
  nextCursor: string | null;
}

export interface RestoreAttachmentRequest {
  expectedVersion?: number;
}

export interface RestoreAttachmentResponse {
  contractVersion: typeof CONTRACT_VERSION;
  attachment: AttachmentDto;
  idempotentReplay?: boolean;
}
