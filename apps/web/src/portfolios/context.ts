import type {
  CreatePortfolioRequest,
  DeletePortfolioResponse,
  PortfolioListResponse,
  PortfolioMetric,
  PortfolioResponse,
  PortfolioRollupResponse,
  ProjectDto,
  SetPortfolioProjectsRequest,
  UpdatePortfolioRequest,
  UpsertUserCapacityRequest,
  UserCapacityListResponse,
  UserCapacityResponse,
  WorkspaceWorkloadResponse,
  WorkloadPeriod,
} from "@prood/contracts";
import {
  type PortfolioId,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import type { ApiCallResult } from "../api.js";
import { el } from "../dom.js";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";

export type PortfoliosSubTab = "portfolios" | "workload";

export interface PortfoliosViewApi {
  listPortfolios: (
    workspaceId: WorkspaceId,
  ) => Promise<ApiCallResult<PortfolioListResponse>>;
  createPortfolio: (
    workspaceId: WorkspaceId,
    body: CreatePortfolioRequest,
  ) => Promise<ApiCallResult<PortfolioResponse>>;
  updatePortfolio: (
    workspaceId: WorkspaceId,
    portfolioId: PortfolioId,
    body: UpdatePortfolioRequest,
  ) => Promise<ApiCallResult<PortfolioResponse>>;
  deletePortfolio: (
    workspaceId: WorkspaceId,
    portfolioId: PortfolioId,
    expectedVersion?: number,
  ) => Promise<ApiCallResult<DeletePortfolioResponse>>;
  setPortfolioProjects: (
    workspaceId: WorkspaceId,
    portfolioId: PortfolioId,
    body: SetPortfolioProjectsRequest,
  ) => Promise<ApiCallResult<PortfolioResponse>>;
  getPortfolioRollup: (
    workspaceId: WorkspaceId,
    portfolioId: PortfolioId,
    params?: { asOfDate?: string; includeSubtasks?: boolean; metric?: PortfolioMetric; detailProject?: string },
  ) => Promise<ApiCallResult<PortfolioRollupResponse>>;
  listUserCapacities: (
    workspaceId: WorkspaceId,
  ) => Promise<ApiCallResult<UserCapacityListResponse>>;
  upsertUserCapacity: (
    workspaceId: WorkspaceId,
    userId: UserId,
    body: UpsertUserCapacityRequest,
  ) => Promise<ApiCallResult<UserCapacityResponse>>;
  getWorkspaceWorkload: (
    workspaceId: WorkspaceId,
    params?: {
      portfolioId?: PortfolioId;
      allocation?: "deadline" | "workdays";
      period?: WorkloadPeriod;
      detailUserId?: UserId;
      detailGroup?: "unassigned" | "previous";
      asOfDate?: string;
      includeSubtasks?: boolean;
    },
  ) => Promise<ApiCallResult<WorkspaceWorkloadResponse>>;
}

export interface PortfoliosViewContext {
  workspaceId: WorkspaceId;
  workspaceRole: WorkspaceRole | null;
  userId: UserId;
  projects: readonly ProjectDto[];
}

export interface PortfoliosViewOptions extends PortfoliosViewContext {
  initialPeriod?: string | null;
  initialRoute?: URLSearchParams;
  personal?: Pick<import("../workspace/personal-sync.js").PersonalSync, "read" | "write">;
  onRouteChange?: (push?: boolean) => void;
  i18n: I18nInstance;
  onDelivery?: (project: ProjectId,create: boolean)=>void;
  onSelectProject?: (projectId: ProjectId) => void;
  onOpenTask?: (taskId: TaskPublicId) => void;
  api?: Partial<PortfoliosViewApi>;
}

export interface PortfolioHost {
  context: PortfoliosViewContext;
  i18n: I18nInstance;
  readonly api: PortfoliosViewApi;
  readonly element: HTMLElement;
  readonly onRouteChange?: PortfoliosViewOptions["onRouteChange"];
  readonly onOpenTask?: PortfoliosViewOptions["onOpenTask"];
  readonly personal?: PortfoliosViewOptions["personal"];
  readonly render: () => void;
  readonly refresh: () => void;
  readonly canRender: () => boolean;
  errorMessage: string;
  noticeMessage: string;
}

export function loadingEl(t: I18nInstance["t"]): HTMLElement {
  return el("p", { cls: "prood-count", text: t("auth.loading") });
}

export function validPeriod(value?: string | null): WorkloadPeriod | null {
  return value === "this_week" || value === "next_week" || value === "none" || value === "all" ? value : null;
}

export function isViewerRole(role: WorkspaceRole | null): boolean {
  return role === null || role === "viewer";
}

export function resolveApiMessage(
  i18n: I18nInstance,
  messageKey: string | undefined,
): string {
  if (!messageKey) {
    return i18n.t("error.generic");
  }
  return i18n.t(messageKey as MessageKey);
}
