import type {
  ApprovalDelegationId,
  AvatarColor,
  OutOfOfficeStatus,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export interface UserOutOfOfficeDto {
  enabled: boolean;
  status: OutOfOfficeStatus;
  startsAt: string | null;
  endsAt: string | null;
  message: string | null;
  delegatedToUserId?: UserId | null;
  delegatedToDisplayName?: string | null;
  delegationId?: ApprovalDelegationId | null;
}

export interface UserProfileDto {
  id: UserId;
  email: string;
  displayName: string;
  title: string | null;
  department: string | null;
  bio: string | null;
  timezone: string | null;
  avatarColor: AvatarColor | null;
  outOfOffice: UserOutOfOfficeDto;
  updatedAt: string;
}

export interface UserProfileResponse {
  contractVersion: typeof CONTRACT_VERSION;
  profile: UserProfileDto;
}

export interface UpdateUserProfileRequest {
  expectedUpdatedAt?: string;
  displayName?: string;
  title?: string | null;
  department?: string | null;
  bio?: string | null;
  timezone?: string | null;
  avatarColor?: AvatarColor | null;
}

export interface UpdateUserOutOfOfficeRequest {
  expectedUpdatedAt?: string;
  enabled: boolean;
  startsAt?: string | null;
  endsAt?: string | null;
  message?: string | null;
  workspaceId?: WorkspaceId;
  delegateApprovalsToUserId?: UserId | null;
  revokeExistingOooDelegation?: boolean;
}

export interface UpdateUserOutOfOfficeResponse {
  contractVersion: typeof CONTRACT_VERSION;
  profile: UserProfileDto;
  delegationId: ApprovalDelegationId | null;
  delegatedToUserId: UserId | null;
}
