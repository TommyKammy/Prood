import type {
  EmailContentPolicy,
  EmailDeliveryMode,
  EmailDeliveryStatus,
  EmailNotificationId,
  EmailNotificationKind,
  EmailNotificationKindsConfig,
  EmailSuppressionReason,
  InAppNotificationKindsConfig,
  InboxItemKind,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { CONTRACT_VERSION } from "./index.js";

export interface NotificationPreferencesDto {
  readonly workspaceId: WorkspaceId;
  readonly userId: UserId;
  readonly deliveryMode: EmailDeliveryMode;
  readonly digestHour: number;
  readonly contentPolicy: EmailContentPolicy;
  readonly enabledKinds: EmailNotificationKindsConfig;
  readonly inAppKinds: InAppNotificationKindsConfig;
  readonly bouncedAt: string | null;
  readonly bounceReason: string | null;
  readonly bounceCount: number;
  readonly deliveryStopped: boolean;
  readonly updatedAt: string | null;
}

export interface UpdateNotificationPreferencesRequest {
  expectedUpdatedAt?: string | null;
  readonly deliveryMode?: EmailDeliveryMode;
  readonly digestHour?: number;
  readonly contentPolicy?: EmailContentPolicy;
  readonly enabledKinds?: Partial<Record<EmailNotificationKind, boolean>>;
  readonly inAppKinds?: Partial<Record<InboxItemKind, boolean>>;
  readonly deliveryStopped?: boolean;
}

export interface NotificationPreferencesResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly preferences: NotificationPreferencesDto;
}

export interface RecordEmailBounceRequest {
  readonly userId: UserId;
  readonly reason?: string;
  readonly permanent?: boolean;
  readonly reset?: boolean;
}

export interface EmailNotificationDeliveryDto {
  readonly id: EmailNotificationId;
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId | null;
  readonly recipientUserId: UserId;
  readonly kind: EmailNotificationKind;
  readonly sourceEventId: string;
  readonly dedupeKey: string;
  readonly taskId: TaskPublicId | null;
  readonly deliveryStatus: EmailDeliveryStatus;
  readonly suppressionReason: EmailSuppressionReason | null;
  readonly attempts: number;
  readonly sentAt: string | null;
  readonly messageId: string | null;
  readonly lastError: string | null;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface EmailNotificationDeliveryListResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly deliveries: EmailNotificationDeliveryDto[];
}
