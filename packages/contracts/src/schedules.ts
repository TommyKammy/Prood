import type {
  DueReminderTriggerKind,
  ProjectId,
  ScheduledJobId,
  ScheduledJobKind,
  ScheduledJobRunId,
  ScheduledJobRunStatus,
  ScheduleMisfirePolicy,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";

export type ScheduledJobConfigDto =
  | {
      kind: "cron_rule";
      ruleId?: string;
      targetTaskId?: TaskPublicId | null;
      eventLabel?: string;
    }
  | {
      kind: "due_reminder";
      triggerKinds: DueReminderTriggerKind[];
      cutoffHour?: number;
      notifyHour?: number;
    }
  | {
      kind: "stalled_task";
      inactiveDays: number;
      statusIds?: StatusId[];
    }
  | {
      kind: "recurring_task";
      title: string;
      description?: string;
      statusId?: StatusId | null;
      assigneeId?: UserId | null;
      dueOffsetDays?: number | null;
    };

export interface ScheduledJobDto {
  id: ScheduledJobId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  name: string;
  kind: ScheduledJobKind;
  enabled: boolean;
  cronExpr: string;
  misfirePolicy: ScheduleMisfirePolicy;
  config: ScheduledJobConfigDto;
  actorUserId: UserId;
  nextRunAt: string | null;
  lastRunAt: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledJobRunDto {
  id: ScheduledJobRunId;
  jobId: ScheduledJobId;
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  slotKey: string;
  scheduledFor: string;
  status: ScheduledJobRunStatus;
  workerId: string;
  result: Record<string, unknown>;
  startedAt: string;
  finishedAt: string;
}

export interface CreateScheduledJobRequest {
  name: string;
  kind: ScheduledJobKind;
  enabled?: boolean;
  cronExpr?: string;
  misfirePolicy?: ScheduleMisfirePolicy;
  config: Omit<ScheduledJobConfigDto, "kind"> | Record<string, unknown>;
}

export interface UpdateScheduledJobRequest {
  expectedVersion: number;
  name?: string;
  enabled?: boolean;
  cronExpr?: string;
  misfirePolicy?: ScheduleMisfirePolicy;
  config?: Record<string, unknown>;
}

export interface ScheduledJobResponse {
  contractVersion: 1;
  job: ScheduledJobDto;
}

export interface ScheduledJobListResponse {
  contractVersion: 1;
  jobs: ScheduledJobDto[];
}

export interface ScheduledJobRunListResponse {
  contractVersion: 1;
  runs: ScheduledJobRunDto[];
}
