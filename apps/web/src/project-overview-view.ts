import type {
  ListNotesResponse,
  NoteSummaryDto,
  PlanningResponse,
  ProjectDto,
  ProjectMemberListResponse,
  ProjectOverviewCriterionDto,
  ProjectOverviewGoalDto,
  ProjectOverviewInvestmentSummaryDto,
  ProjectOverviewDto,
  ProjectOverviewResourceInput,
  ProjectOverviewResponse,
  ProjectOverviewRiskReason,
} from "@prood/contracts";
import {
  isSafeExternalHttpUrl,
  MAX_OVERVIEW_GOALS,
  MAX_OVERVIEW_RESOURCES,
  MAX_OVERVIEW_SUCCESS_CRITERIA,
  MAX_PROJECT_DESCRIPTION_LENGTH,
  PROJECT_HEALTH_STATUSES,
  type NoteId,
  type PortfolioId,
  type ProjectHealthStatus,
  type ProjectId,
  type ProjectRole,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { generateAiNoteDraft } from "./ai-api.js";
import { apiRequest, listProjectTasks, updateProject, type TaskFilterState } from "./api.js";
import { el } from "./dom.js";
import { translateApiError, type I18nInstance, type MessageKey } from "./i18n/messages.js";
import { parseStatusUpdateDraftSections } from "./overview-ai-draft.js";
import {
  avatarInitials,
  partitionProjectMembers,
  resolveAvatarColor,
} from "./member-avatar.js";
import {
  invalidateProjectMembersCache,
  loadProjectMembersSnapshotCached,
} from "./task-api.js";
import { DEFAULT_TASK_FILTERS } from "./workspace/routing.js";

export interface ProjectOverviewViewOptions {
  workspaceId: WorkspaceId;
  project: ProjectDto;
  userId: UserId;
  i18n: I18nInstance;
  onOpenTask: (taskId: TaskPublicId) => void;
  onOpenMilestoneInTimeline: (taskId: TaskPublicId) => void;
  onDrilldownTasks: (filters: TaskFilterState) => void;
  onOpenNote: (noteId: NoteId, projectId: ProjectId | null) => void;
  onOpenPortfolio: (portfolioId: PortfolioId) => void;
  onOpenShareDialog: (opener: HTMLElement) => void;
  onProjectUpdated: () => void;
  aiNoteDraftEnabled?: boolean;
}

export interface ProjectOverviewViewController {
  readonly element: HTMLElement;
  setContext(ctx: {
    workspaceId: WorkspaceId;
    project: ProjectDto;
    userId: UserId;
    aiNoteDraftEnabled?: boolean;
  }): void;
  setI18n(i18n: I18nInstance): void;
  refresh(): void;
  destroy(): void;
}

function makeItemId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${rand}`;
}

function roleLabelKey(role: ProjectRole): MessageKey {
  if (role === "admin") return "role.admin";
  if (role === "member") return "role.member";
  return "role.viewer";
}

function statusLabelKey(status: ProjectHealthStatus): MessageKey {
  return `overview.status.${status}` as MessageKey;
}

function riskReasonLabelKey(reason: ProjectOverviewRiskReason): MessageKey {
  if (reason === "blocked") return "overview.riskReasonBlocked";
  if (reason === "overdue") return "overview.riskReasonOverdue";
  return "overview.riskReasonReportConcern";
}

function riskReasonClass(reason: ProjectOverviewRiskReason): string {
  if (reason === "blocked") return "is-danger";
  if (reason === "overdue") return "is-warn";
  return "is-accent";
}

function renderDateRange(start: string | null, due: string | null): HTMLElement {
  return el(
    "span",
    { cls: "prood-overview-date-range" },
    el("span", { cls: "prood-date-token", text: start ?? "—" }),
    el("span", {
      cls: "prood-date-arrow",
      attrs: { "aria-hidden": "true" },
      text: "→",
    }),
    el("span", { cls: "prood-date-token", text: due ?? "—" }),
  );
}

function formatYen(amount: number | null, unsetLabel: string): string {
  if (amount === null) return unsetLabel;
  return `¥${amount.toLocaleString("en-US")}`;
}

function toResourceInputs(
  overview: ProjectOverviewDto,
): ProjectOverviewResourceInput[] {
  return overview.resources.map((r) => ({
    id: r.id,
    kind: r.kind,
    title: r.title,
    ...(r.kind === "link" && r.url ? { url: r.url } : {}),
    ...(r.kind === "note" && r.noteId ? { noteId: r.noteId } : {}),
    description: r.description,
  }));
}

export function renderProjectOverviewView(
  opts: ProjectOverviewViewOptions,
): ProjectOverviewViewController {
  let workspaceId = opts.workspaceId;
  let project = opts.project;
  let aiNoteDraftEnabled = Boolean(opts.aiNoteDraftEnabled);
  let i18n = opts.i18n;
  let renderedLocale = i18n.getLocale();
  let destroyed = false;
  let loadGen = 0;
  let contextGen = 0;
  let noteSearchGen = 0;
  let noteSearchQuery = "";
  let noteSearchTimer: ReturnType<typeof setTimeout> | undefined;

  let overview: ProjectOverviewDto | null = null;
  let members: ProjectMemberListResponse | null = null;
  let availableNotes: NoteSummaryDto[] = [];
  let loading = true;
  let loadError = "";
  let saving = false;
  let saveError = "";
  let overviewConflict = false;

  // UX-145 Description inline edit state (preserved across refresh & 409)
  let descEditing = false;
  let descDraft = "";
  let descBaseVersion = project.version;
  let descConflict = false;
  let descError = "";

  // UX-148 Explicit dates draft state
  let startDateDraft = "";
  let dueDateDraft = "";
  let datesDirty = false;
  let datesError = "";

  // UX-146 Goals & Criteria draft add inputs
  let goalTitleDraft = "";
  let goalDetailDraft = "";
  let criterionTextDraft = "";
  let criterionTargetDraft = "";

  // UX-151 Status update inline composer state
  let composerOpen = false;
  let composerLoading = false;
  let composerRevision = 0;
  let composerHealth: ProjectHealthStatus = "on_track";
  let composerProgress = "";
  let composerConcerns = "";
  let composerNext = "";
  let composerHighlights:
    | Array<{ taskId: TaskPublicId; section: "progress" | "concerns" | "next" }>
    | undefined = undefined;
  let composerError = "";
  let composerConflict = false;
  let composerNotice = "";
  let composerSaving = false;
  let aiDraftLoading = false;
  let aiDraftError = "";
  let aiDraftBody = "";
  let aiDraftEvidence: Array<{ id: TaskPublicId; issueKey: string | null; title: string }> = [];
  let aiDraftEvidenceFailed = false;
  let aiDraftSeq = 0;

  function resetOverviewAiDraft(): void {
    aiDraftSeq += 1;
    aiDraftLoading = false;
    aiDraftError = "";
    aiDraftBody = "";
    aiDraftEvidence = [];
    aiDraftEvidenceFailed = false;
  }

  // UX-152 Resources add form state
  let linkTitleDraft = "";
  let linkUrlDraft = "";
  let linkError = "";
  let selectedNoteId = "";

  const root = el("section", {
    cls: "prood-overview-view",
    attrs: {
      "data-testid": "project-overview-view",
      "data-project-id": project.id,
    },
  });

  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    i18n.t(key, params);

  function syncDraftsFromOverview(next: ProjectOverviewDto): void {
    if (!datesDirty) {
      startDateDraft = next.dates.explicitStartDate ?? "";
      dueDateDraft = next.dates.explicitDueDate ?? "";
    }
    if (!descEditing) {
      descDraft = next.description;
      descBaseVersion = next.projectVersion;
      descConflict = false;
      descError = "";
    } else if (next.projectVersion !== descBaseVersion) {
      descConflict = true;
    }
  }

  async function fetchOverview(silent = false): Promise<void> {
    if (destroyed || typeof document === "undefined") return;
    const gen = ++loadGen;
    const targetProjectId = project.id;
    const targetWorkspaceId = workspaceId;
    if (!silent && !overview) {
      loading = true;
      loadError = "";
      render();
    }
    const capturedNoteSearchGen = noteSearchGen;
    const capturedNoteQuery = noteSearchQuery.trim();
    const notesUrl = capturedNoteQuery
      ? `/api/v1/workspaces/${targetWorkspaceId}/notes?q=${encodeURIComponent(capturedNoteQuery)}&limit=50`
      : `/api/v1/workspaces/${targetWorkspaceId}/notes`;
    const [ovRes, memSnap, notesRes] = await Promise.all([
      apiRequest<ProjectOverviewResponse>(
        `/api/v1/projects/${targetProjectId}/overview`,
      ),
      loadProjectMembersSnapshotCached(targetProjectId).catch(() => null),
      apiRequest<ListNotesResponse>(notesUrl).catch(() => null),
    ]);
    if (
      destroyed ||
      typeof document === "undefined" ||
      gen !== loadGen ||
      project.id !== targetProjectId
    ) {
      return;
    }
    loading = false;
    if (!ovRes.ok) {
      loadError = t("overview.loadError");
      render();
      return;
    }
    loadError = "";
    overview = ovRes.data.overview;
    if (memSnap) members = memSnap;
    if (
      notesRes &&
      notesRes.ok &&
      capturedNoteSearchGen === noteSearchGen &&
      capturedNoteQuery === noteSearchQuery.trim()
    ) {
      availableNotes = notesRes.data.notes;
    }
    syncDraftsFromOverview(overview);
    render();
  }

  async function saveOverviewContent(patch: {
    startDate?: string | null;
    dueDate?: string | null;
    goals?: ProjectOverviewGoalDto[];
    successCriteria?: ProjectOverviewCriterionDto[];
    resources?: ProjectOverviewResourceInput[];
  }): Promise<boolean> {
    if (!overview || !overview.canManage || saving) return false;
    const targetProjectId = project.id;
    const ctxGen = contextGen;
    const savedDates =
      patch.startDate !== undefined || patch.dueDate !== undefined;
    saving = true;
    saveError = "";
    overviewConflict = false;
    render();
    const res = await apiRequest<ProjectOverviewResponse>(
      `/api/v1/projects/${targetProjectId}/overview`,
      "PUT",
      {
        expectedRevision: overview.revision,
        startDate:
          patch.startDate !== undefined
            ? patch.startDate
            : overview.dates.explicitStartDate,
        dueDate:
          patch.dueDate !== undefined
            ? patch.dueDate
            : overview.dates.explicitDueDate,
        goals: patch.goals ?? overview.goals,
        successCriteria: patch.successCriteria ?? overview.successCriteria,
        resources: patch.resources ?? toResourceInputs(overview),
      },
    );
    if (
      destroyed ||
      typeof document === "undefined" ||
      ctxGen !== contextGen ||
      project.id !== targetProjectId
    ) {
      return false;
    }
    saving = false;
    if (!res.ok) {
      if (res.status === 409) {
        overviewConflict = true;
      } else {
        saveError = t("overview.saveError");
      }
      render();
      return false;
    }
    overview = res.data.overview;
    if (
      savedDates &&
      startDateDraft === (patch.startDate ?? "") &&
      dueDateDraft === (patch.dueDate ?? "")
    ) {
      datesDirty = false;
    }
    syncDraftsFromOverview(overview);
    render();
    return true;
  }

  async function saveDescription(): Promise<void> {
    if (!overview || !overview.canManage || saving) return;
    const targetProjectId = project.id;
    const ctxGen = contextGen;
    const submittedDraft = descDraft.slice(0, MAX_PROJECT_DESCRIPTION_LENGTH);
    saving = true;
    descError = "";
    render();
    const res = await updateProject(targetProjectId, {
      expectedVersion: descBaseVersion,
      description: submittedDraft,
    });
    if (
      destroyed ||
      typeof document === "undefined" ||
      ctxGen !== contextGen ||
      project.id !== targetProjectId
    ) {
      return;
    }
    saving = false;
    if (!res.ok) {
      if (res.status === 409) {
        descConflict = true;
      } else {
        descError = t("overview.saveError");
      }
      render();
      return;
    }
    project = res.data.project;
    descBaseVersion = project.version;
    if (descDraft.slice(0, MAX_PROJECT_DESCRIPTION_LENGTH) === submittedDraft) {
      descEditing = false;
      descConflict = false;
      descDraft = project.description;
    } else {
      descConflict = true;
    }
    if (overview && overview.projectId === targetProjectId) {
      overview = {
        ...overview,
        description: project.description,
        projectVersion: project.version,
      };
    }
    opts.onProjectUpdated();
    render();
  }

  async function saveProjectStatus(nextStatus: ProjectHealthStatus | null): Promise<void> {
    if (!overview || !overview.canManage || saving) return;
    const targetProjectId = project.id;
    const ctxGen = contextGen;
    saving = true;
    saveError = "";
    render();
    const res = await updateProject(targetProjectId, {
      expectedVersion: overview.projectVersion,
      projectStatus: nextStatus,
    });
    if (
      destroyed ||
      typeof document === "undefined" ||
      ctxGen !== contextGen ||
      project.id !== targetProjectId
    ) {
      return;
    }
    saving = false;
    if (!res.ok) {
      if (res.status === 409) {
        overviewConflict = true;
      } else {
        saveError = t("overview.saveError");
      }
      render();
      return;
    }
    project = res.data.project;
    if (overview && overview.projectId === targetProjectId) {
      overview = {
        ...overview,
        projectVersion: project.version,
        statusSummary: {
          ...overview.statusSummary,
          projectStatus: project.projectStatus,
        },
      };
    }
    if (!descEditing) {
      descBaseVersion = project.version;
    }
    opts.onProjectUpdated();
    render();
  }

  async function openStatusComposer(): Promise<void> {
    const targetProjectId = project.id;
    const ctxGen = contextGen;
    composerOpen = true;
    composerLoading = true;
    composerError = "";
    composerConflict = false;
    composerNotice = "";
    resetOverviewAiDraft();
    render();
    const res = await apiRequest<PlanningResponse>(
      `/api/v1/projects/${targetProjectId}/planning`,
    );
    if (
      destroyed ||
      typeof document === "undefined" ||
      ctxGen !== contextGen ||
      project.id !== targetProjectId
    ) {
      return;
    }
    composerLoading = false;
    if (!res.ok || !res.data.editor) {
      composerError = t("overview.loadError");
      render();
      return;
    }
    const ed = res.data.editor;
    composerRevision = ed.reportRevision;
    if (ed.draft) {
      composerHealth = ed.draft.health;
      composerProgress = ed.draft.progress;
      composerConcerns = ed.draft.concerns;
      composerNext = ed.draft.next;
      composerHighlights = ed.draft.highlights?.map(({ taskId, section }) => ({
        taskId,
        section,
      }));
    } else {
      composerHealth = overview?.statusSummary.projectStatus ?? "on_track";
      composerProgress = "";
      composerConcerns = "";
      composerNext = "";
      composerHighlights = undefined;
    }
    render();
  }

  async function submitStatusUpdate(action: "draft" | "publish"): Promise<void> {
    if (composerSaving) return;
    if (action === "publish" && composerProgress.trim().length === 0) {
      composerError = t("overview.updateSummaryRequired");
      render();
      return;
    }
    const targetProjectId = project.id;
    const ctxGen = contextGen;
    const submittedHealth = composerHealth;
    const submittedProgress = composerProgress;
    const submittedConcerns = composerConcerns;
    const submittedNext = composerNext;
    composerSaving = true;
    composerError = "";
    composerConflict = false;
    composerNotice = "";
    resetOverviewAiDraft();
    render();
    const res = await apiRequest<PlanningResponse>(
      `/api/v1/projects/${targetProjectId}/planning`,
      "PUT",
      {
        action,
        revision: composerRevision,
        health: submittedHealth,
        progress: submittedProgress,
        concerns: submittedConcerns,
        next: submittedNext,
        ...(composerHighlights && composerHighlights.length > 0
          ? { highlights: composerHighlights }
          : {}),
      },
    );
    if (
      destroyed ||
      typeof document === "undefined" ||
      ctxGen !== contextGen ||
      project.id !== targetProjectId
    ) {
      return;
    }
    composerSaving = false;
    if (!res.ok) {
      if (res.status === 409) {
        composerConflict = true;
        composerError = "";
      } else {
        composerError = t("overview.saveError");
      }
      render();
      return;
    }
    composerNotice =
      action === "publish"
        ? t("overview.updatePublishedNotice")
        : t("overview.updateDraftSavedNotice");
    if (res.data.editor) {
      composerRevision = res.data.editor.reportRevision;
    }
    if (action === "publish") {
      const unchanged =
        composerHealth === submittedHealth &&
        composerProgress === submittedProgress &&
        composerConcerns === submittedConcerns &&
        composerNext === submittedNext;
      if (unchanged) {
        composerOpen = false;
        composerProgress = "";
        composerConcerns = "";
        composerNext = "";
        composerHighlights = undefined;
        resetOverviewAiDraft();
      }
    }
    void fetchOverview(true);
  }

  function renderDescriptionCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "description" },
    });
    const head = el(
      "div",
      { cls: "prood-overview-card-head" },
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.descriptionTitle"),
      }),
    );
    if (ov.canManage && !descEditing) {
      head.append(
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.edit"),
          attrs: { "data-overview-desc-edit": true },
          on: {
            click: () => {
              descEditing = true;
              descDraft = ov.description;
              descBaseVersion = ov.projectVersion;
              descConflict = false;
              descError = "";
              render();
            },
          },
        }),
      );
    }
    card.append(head);

    if (descConflict) {
      card.append(
        el(
          "div",
          {
            cls: "prood-overview-conflict-banner",
            attrs: { role: "alert", "data-overview-desc-conflict": true },
          },
          el("span", { text: t("overview.conflictDesc") }),
          el(
            "div",
            { cls: "prood-overview-actions" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.reloadKeepDraft"),
              attrs: { "data-overview-desc-reload": true },
              on: {
                click: () => {
                  const targetProjectId = project.id;
                  const ctxGen = contextGen;
                  void apiRequest<ProjectOverviewResponse>(
                    `/api/v1/projects/${targetProjectId}/overview`,
                  ).then((res) => {
                    if (
                      destroyed ||
                      typeof document === "undefined" ||
                      ctxGen !== contextGen ||
                      project.id !== targetProjectId ||
                      !res.ok
                    ) {
                      return;
                    }
                    overview = res.data.overview;
                    descBaseVersion = res.data.overview.projectVersion;
                    descConflict = false;
                    descError = "";
                    render();
                  });
                },
              },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.discardDraft"),
              attrs: { "data-overview-desc-discard": true },
              on: {
                click: () => {
                  descEditing = false;
                  descConflict = false;
                  descDraft = overview?.description ?? "";
                  descBaseVersion = overview?.projectVersion ?? project.version;
                  render();
                },
              },
            }),
          ),
        ),
      );
    }

    if (descError) {
      card.append(
        el("div", {
          cls: "prood-overview-error-banner",
          attrs: { role: "alert" },
          text: descError,
        }),
      );
    }

    if (descEditing && ov.canManage) {
      const textarea = el("textarea", {
        cls: "prood-input prood-overview-textarea",
        val: descDraft,
        disabled: saving,
        placeholder: t("overview.descriptionPlaceholder"),
        attrs: {
          "data-overview-desc-input": true,
          maxlength: MAX_PROJECT_DESCRIPTION_LENGTH,
          "aria-label": t("overview.descriptionTitle"),
        },
        on: {
          input: () => {
            descDraft = textarea.value;
          },
        },
      });
      card.append(
        textarea,
        el(
          "div",
          { cls: "prood-overview-actions" },
          el("button", {
            type: "button",
            cls: "prood-btn-primary prood-btn-compact",
            text: t("overview.save"),
            disabled: saving,
            attrs: { "data-overview-desc-save": true },
            on: { click: () => void saveDescription() },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.cancel"),
            disabled: saving,
            attrs: { "data-overview-desc-cancel": true },
            on: {
              click: () => {
                descEditing = false;
                descConflict = false;
                descError = "";
                descDraft = ov.description;
                render();
              },
            },
          }),
        ),
      );
    } else {
      card.append(
        el("p", {
          cls: ov.description
            ? "prood-overview-description-text"
            : "prood-overview-muted",
          attrs: { "data-overview-desc-text": true },
          text: ov.description || t("overview.descriptionEmpty"),
        }),
      );
    }
    return card;
  }

  function renderMetricsCard(ov: ProjectOverviewDto): HTMLElement {
    const m = ov.metrics;
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "metrics" },
    });
    card.append(
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.metricsTitle"),
      }),
    );
    const grid = el("div", { cls: "prood-overview-metrics-grid" });

    grid.append(
      el(
        "div",
        {
          cls: "prood-overview-metric-card is-static",
          attrs: { "data-overview-metric": "completion-rate" },
        },
        el("span", {
          cls: "prood-overview-metric-label",
          text: t("overview.metricCompletion"),
        }),
        el("span", {
          cls: "prood-overview-metric-value",
          text: `${m.completionRate}%`,
        }),
      ),
      el(
        "button",
        {
          type: "button",
          cls: "prood-overview-metric-card",
          attrs: { "data-overview-metric": "completed" },
          on: {
            click: () =>
              opts.onDrilldownTasks({
                ...DEFAULT_TASK_FILTERS,
                completion: "completed",
                includeSubtasks: true,
              }),
          },
        },
        el("span", {
          cls: "prood-overview-metric-label",
          text: t("overview.metricCompleted"),
        }),
        el("span", {
          cls: "prood-overview-metric-value",
          text: String(m.completedTasks),
        }),
      ),
      el(
        "button",
        {
          type: "button",
          cls: "prood-overview-metric-card",
          attrs: { "data-overview-metric": "open" },
          on: {
            click: () =>
              opts.onDrilldownTasks({
                ...DEFAULT_TASK_FILTERS,
                completion: "incomplete",
                includeSubtasks: true,
              }),
          },
        },
        el("span", {
          cls: "prood-overview-metric-label",
          text: t("overview.metricOpen"),
        }),
        el("span", {
          cls: "prood-overview-metric-value",
          text: String(m.openTasks),
        }),
      ),
      el(
        "button",
        {
          type: "button",
          cls:
            m.overdueTasks > 0
              ? "prood-overview-metric-card is-overdue"
              : "prood-overview-metric-card",
          attrs: { "data-overview-metric": "overdue" },
          on: {
            click: () =>
              opts.onDrilldownTasks({
                ...DEFAULT_TASK_FILTERS,
                completion: "incomplete",
                dueBucket: "overdue",
                includeSubtasks: true,
              }),
          },
        },
        el("span", {
          cls: "prood-overview-metric-label",
          text: t("overview.metricOverdue"),
        }),
        el("span", {
          cls: "prood-overview-metric-value",
          text: String(m.overdueTasks),
        }),
      ),
    );
    card.append(
      grid,
      el("p", {
        cls: "prood-overview-metric-basis",
        attrs: { "data-overview-metrics-basis": true },
        text: t("overview.metricsBasis", {
          total: m.totalTasks,
          native: m.nativeTaskCount,
          placements: m.placementCount,
          subtasks: m.subtaskCount,
          date: m.asOfDate,
        }),
      }),
    );
    return card;
  }

  function renderDatesStatusCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "dates-status" },
    });
    card.append(
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.datesStatusTitle"),
      }),
    );

    const datesGrid = el("div", { cls: "prood-overview-split-grid" });
    const explicitBox = el(
      "div",
      {
        cls: "prood-overview-subbox",
        attrs: { "data-overview-explicit-dates": true },
      },
      el("span", {
        cls: "prood-overview-subbox-label",
        text: t("overview.explicitDatesLabel"),
      }),
    );
    if (ov.canManage) {
      const startInput = el("input", {
        type: "date",
        cls: "prood-input",
        val: startDateDraft,
        disabled: saving,
        attrs: {
          "data-overview-start-date": true,
          "aria-label": t("overview.startDate"),
        },
        on: {
          input: () => {
            startDateDraft = startInput.value;
            datesDirty = true;
            datesError = "";
          },
        },
      });
      const dueInput = el("input", {
        type: "date",
        cls: "prood-input",
        val: dueDateDraft,
        disabled: saving,
        attrs: {
          "data-overview-due-date": true,
          "aria-label": t("overview.dueDate"),
        },
        on: {
          input: () => {
            dueDateDraft = dueInput.value;
            datesDirty = true;
            datesError = "";
          },
        },
      });
      explicitBox.append(
        el("div", { cls: "prood-overview-date-inputs" }, startInput, dueInput),
      );
      if (datesError) {
        explicitBox.append(
          el("span", {
            cls: "prood-overview-muted",
            attrs: { role: "alert" },
            text: datesError,
          }),
        );
      }
      explicitBox.append(
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.saveDates"),
          disabled: saving,
          attrs: { "data-overview-save-dates": true },
          on: {
            click: () => {
              const s = startDateDraft || null;
              const d = dueDateDraft || null;
              if (s && d && s > d) {
                datesError = t("overview.datesRangeInvalid");
                render();
                return;
              }
              void saveOverviewContent({ startDate: s, dueDate: d });
            },
          },
        }),
      );
    } else {
      explicitBox.append(
        ov.dates.explicitStartDate || ov.dates.explicitDueDate
          ? renderDateRange(
              ov.dates.explicitStartDate,
              ov.dates.explicitDueDate,
            )
          : el("span", { text: t("overview.datesUnset") }),
      );
    }

    const inferredBox = el(
      "div",
      {
        cls: "prood-overview-subbox",
        attrs: { "data-overview-inferred-dates": true },
      },
      el("span", {
        cls: "prood-overview-subbox-label",
        text: t("overview.inferredDatesLabel"),
      }),
      ov.dates.inferredStartDate || ov.dates.inferredDueDate
        ? renderDateRange(
            ov.dates.inferredStartDate,
            ov.dates.inferredDueDate,
          )
        : el("span", { text: t("overview.datesUnset") }),
    );
    datesGrid.append(explicitBox, inferredBox);

    const statusGrid = el("div", { cls: "prood-overview-split-grid" });
    const projStatusBox = el(
      "div",
      {
        cls: "prood-overview-subbox",
        attrs: { "data-overview-project-status": true },
      },
      el("span", {
        cls: "prood-overview-subbox-label",
        text: t("overview.projectStatusLabel"),
      }),
    );
    if (ov.canManage) {
      const sel = el(
        "select",
        {
          cls: "prood-select",
          attrs: {
            "data-overview-project-status-select": true,
            "aria-label": t("overview.projectStatusLabel"),
          },
          disabled: saving,
          on: {
            change: () => {
              const val = (sel.value || null) as ProjectHealthStatus | null;
              void saveProjectStatus(val);
            },
          },
        },
        el("option", {
          val: "",
          selected: ov.statusSummary.projectStatus === null,
          text: t("overview.projectStatusUnset"),
        }),
        ...PROJECT_HEALTH_STATUSES.map((st) =>
          el("option", {
            val: st,
            selected: ov.statusSummary.projectStatus === st,
            text: t(statusLabelKey(st)),
          }),
        ),
      );
      projStatusBox.append(sel);
    } else {
      const ps = ov.statusSummary.projectStatus;
      projStatusBox.append(
        ps
          ? el("span", {
              cls: `prood-overview-badge is-${ps}`,
              text: t(statusLabelKey(ps)),
            })
          : el("span", {
              cls: "prood-overview-muted",
              text: t("overview.projectStatusUnset"),
            }),
      );
    }

    const reportHealthBox = el(
      "div",
      {
        cls: "prood-overview-subbox",
        attrs: { "data-overview-report-health": true },
      },
      el("span", {
        cls: "prood-overview-subbox-label",
        text: t("overview.reportHealthLabel"),
      }),
    );
    const rh = ov.statusSummary.latestReportHealth;
    if (rh) {
      reportHealthBox.append(
        el("span", {
          cls: `prood-overview-badge is-${rh}`,
          text: t(statusLabelKey(rh)),
        }),
        ...(ov.statusSummary.latestReportWeek
          ? [
              el("span", {
                cls: "prood-overview-muted",
                text: t("overview.reportHealthWeek", {
                  date: ov.statusSummary.latestReportWeek,
                }),
              }),
            ]
          : []),
      );
    } else {
      reportHealthBox.append(
        el("span", {
          cls: "prood-overview-muted",
          text: t("overview.reportHealthUnset"),
        }),
      );
    }
    statusGrid.append(projStatusBox, reportHealthBox);
    card.append(datesGrid, statusGrid);
    return card;
  }

  function renderGoalsCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "goals" },
    });
    card.append(
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.goalsTitle"),
      }),
      el("h3", {
        cls: "prood-overview-subgroup-title",
        text: t("overview.goalsSubheading"),
      }),
    );

    if (ov.goals.length === 0) {
      card.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.goalsEmpty"),
        }),
      );
    } else {
      const list = el("ul", {
        cls: "prood-overview-list",
        attrs: { "data-overview-goals-list": true },
      });
      for (const goal of ov.goals) {
        const row = el("li", {
          cls: "prood-overview-row",
          attrs: { "data-overview-goal-id": goal.id },
        });
        if (ov.canManage) {
          const cb = el("input", {
            type: "checkbox",
            disabled: saving,
            attrs: { checked: goal.achieved },
            on: {
              change: () => {
                const next = ov.goals.map((g) =>
                  g.id === goal.id ? { ...g, achieved: cb.checked } : g,
                );
                void saveOverviewContent({ goals: next });
              },
            },
          });
          row.append(
            el(
              "label",
              {
                cls: goal.achieved
                  ? "prood-overview-check-label is-done"
                  : "prood-overview-check-label",
              },
              cb,
              el(
                "div",
                { cls: "prood-overview-row-main" },
                el("span", { text: goal.title }),
                ...(goal.detail
                  ? [
                      el("span", {
                        cls: "prood-overview-muted",
                        text: goal.detail,
                      }),
                    ]
                  : []),
              ),
            ),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.remove"),
              disabled: saving,
              on: {
                click: () => {
                  const next = ov.goals.filter((g) => g.id !== goal.id);
                  void saveOverviewContent({ goals: next });
                },
              },
            }),
          );
        } else {
          row.append(
            el(
              "div",
              { cls: "prood-overview-row-main" },
              el("span", { text: goal.title }),
              ...(goal.detail
                ? [el("span", { cls: "prood-overview-muted", text: goal.detail })]
                : []),
            ),
            ...(goal.achieved
              ? [
                  el("span", {
                    cls: "prood-overview-badge is-ok",
                    text: t("overview.achieved"),
                  }),
                ]
              : []),
          );
        }
        list.append(row);
      }
      card.append(list);
    }

    if (ov.canManage && ov.goals.length < MAX_OVERVIEW_GOALS) {
      const titleInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: goalTitleDraft,
        placeholder: t("overview.goalTitlePlaceholder"),
        attrs: { "data-overview-goal-title": true },
        on: { input: () => { goalTitleDraft = titleInput.value; } },
      });
      const detailInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: goalDetailDraft,
        placeholder: t("overview.goalDetailPlaceholder"),
        attrs: { "data-overview-goal-detail": true },
        on: { input: () => { goalDetailDraft = detailInput.value; } },
      });
      card.append(
        el(
          "div",
          { cls: "prood-overview-form-row" },
          titleInput,
          detailInput,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.add"),
            disabled: saving,
            attrs: { "data-overview-goal-add": true },
            on: {
              click: () => {
                const submittedTitle = goalTitleDraft;
                const submittedDetail = goalDetailDraft;
                const title = submittedTitle.trim();
                if (!title) return;
                const targetProjectId = project.id;
                const ctxGen = contextGen;
                const next = [
                  ...ov.goals,
                  {
                    id: makeItemId("gol"),
                    title,
                    detail: submittedDetail.trim(),
                    achieved: false,
                  },
                ];
                void saveOverviewContent({ goals: next }).then((ok) => {
                  if (
                    !ok ||
                    destroyed ||
                    typeof document === "undefined" ||
                    ctxGen !== contextGen ||
                    project.id !== targetProjectId
                  ) {
                    return;
                  }
                  if (goalTitleDraft === submittedTitle) goalTitleDraft = "";
                  if (goalDetailDraft === submittedDetail) goalDetailDraft = "";
                  render();
                });
              },
            },
          }),
        ),
      );
    }

    card.append(
      el("h3", {
        cls: "prood-overview-subgroup-title",
        text: t("overview.criteriaSubheading"),
      }),
    );

    if (ov.successCriteria.length === 0) {
      card.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.criteriaEmpty"),
        }),
      );
    } else {
      const list = el("ul", {
        cls: "prood-overview-list",
        attrs: { "data-overview-criteria-list": true },
      });
      for (const crit of ov.successCriteria) {
        const row = el("li", {
          cls: "prood-overview-row",
          attrs: { "data-overview-criterion-id": crit.id },
        });
        if (ov.canManage) {
          const cb = el("input", {
            type: "checkbox",
            disabled: saving,
            attrs: { checked: crit.met },
            on: {
              change: () => {
                const next = ov.successCriteria.map((c) =>
                  c.id === crit.id ? { ...c, met: cb.checked } : c,
                );
                void saveOverviewContent({ successCriteria: next });
              },
            },
          });
          row.append(
            el(
              "label",
              {
                cls: crit.met
                  ? "prood-overview-check-label is-done"
                  : "prood-overview-check-label",
              },
              cb,
              el(
                "div",
                { cls: "prood-overview-row-main" },
                el("span", { text: crit.text }),
                ...(crit.target
                  ? [
                      el("span", {
                        cls: "prood-overview-muted",
                        text: crit.target,
                      }),
                    ]
                  : []),
              ),
            ),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.remove"),
              disabled: saving,
              on: {
                click: () => {
                  const next = ov.successCriteria.filter(
                    (c) => c.id !== crit.id,
                  );
                  void saveOverviewContent({ successCriteria: next });
                },
              },
            }),
          );
        } else {
          row.append(
            el(
              "div",
              { cls: "prood-overview-row-main" },
              el("span", { text: crit.text }),
              ...(crit.target
                ? [el("span", { cls: "prood-overview-muted", text: crit.target })]
                : []),
            ),
            ...(crit.met
              ? [
                  el("span", {
                    cls: "prood-overview-badge is-ok",
                    text: t("overview.met"),
                  }),
                ]
              : []),
          );
        }
        list.append(row);
      }
      card.append(list);
    }

    if (ov.canManage && ov.successCriteria.length < MAX_OVERVIEW_SUCCESS_CRITERIA) {
      const textInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: criterionTextDraft,
        placeholder: t("overview.criterionTextPlaceholder"),
        attrs: { "data-overview-criterion-text": true },
        on: { input: () => { criterionTextDraft = textInput.value; } },
      });
      const targetInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: criterionTargetDraft,
        placeholder: t("overview.criterionTargetPlaceholder"),
        attrs: { "data-overview-criterion-target": true },
        on: { input: () => { criterionTargetDraft = targetInput.value; } },
      });
      card.append(
        el(
          "div",
          { cls: "prood-overview-form-row" },
          textInput,
          targetInput,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.add"),
            disabled: saving,
            attrs: { "data-overview-criterion-add": true },
            on: {
              click: () => {
                const submittedText = criterionTextDraft;
                const submittedTarget = criterionTargetDraft;
                const text = submittedText.trim();
                if (!text) return;
                const targetProjectId = project.id;
                const ctxGen = contextGen;
                const next = [
                  ...ov.successCriteria,
                  {
                    id: makeItemId("crt"),
                    text,
                    target: submittedTarget.trim(),
                    met: false,
                  },
                ];
                void saveOverviewContent({ successCriteria: next }).then((ok) => {
                  if (
                    !ok ||
                    destroyed ||
                    typeof document === "undefined" ||
                    ctxGen !== contextGen ||
                    project.id !== targetProjectId
                  ) {
                    return;
                  }
                  if (criterionTextDraft === submittedText) {
                    criterionTextDraft = "";
                  }
                  if (criterionTargetDraft === submittedTarget) {
                    criterionTargetDraft = "";
                  }
                  render();
                });
              },
            },
          }),
        ),
      );
    }
    return card;
  }

  function renderMilestonesCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "milestones" },
    });
    card.append(
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.milestonesTitle"),
      }),
    );
    if (ov.milestones.length === 0) {
      card.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.milestonesEmpty"),
        }),
      );
      return card;
    }
    const list = el("ul", {
      cls: "prood-overview-list",
      attrs: { "data-overview-milestones-list": true },
    });
    for (const ms of ov.milestones) {
      const badgeCls = ms.completed
        ? "prood-overview-badge is-ok"
        : ms.overdue
          ? "prood-overview-badge is-danger"
          : "prood-overview-badge";
      const badgeLabel = ms.completed
        ? t("overview.milestoneCompleted")
        : ms.overdue
          ? t("overview.milestoneOverdue")
          : t("overview.milestoneOpen");
      list.append(
        el(
          "li",
          {
            cls: "prood-overview-row",
            attrs: { "data-overview-milestone-id": ms.id },
          },
          el(
            "div",
            { cls: "prood-overview-row-main" },
            el("button", {
              type: "button",
              cls: "prood-overview-link-btn",
              text: ms.title,
              attrs: { "data-overview-milestone-open": ms.id },
              on: { click: () => opts.onOpenTask(ms.id) },
            }),
            el(
              "div",
              { cls: "prood-overview-reasons" },
              el("span", { cls: badgeCls, text: badgeLabel }),
              ...(ms.dueOn
                ? [el("span", { cls: "prood-overview-muted", text: ms.dueOn })]
                : []),
              ...(ms.assigneeDisplayName
                ? [
                    el("span", {
                      cls: "prood-overview-muted",
                      text: ms.assigneeDisplayName,
                    }),
                  ]
                : []),
            ),
          ),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.openInTimeline"),
            attrs: { "data-overview-milestone-timeline": ms.id },
            on: { click: () => opts.onOpenMilestoneInTimeline(ms.id) },
          }),
        ),
      );
    }
    card.append(list);
    return card;
  }

  function renderRisksCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "risks" },
    });
    card.append(
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.risksTitle"),
      }),
    );
    if (ov.risks.length === 0) {
      card.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.risksEmpty"),
        }),
      );
      return card;
    }
    const list = el("ul", {
      cls: "prood-overview-list",
      attrs: { "data-overview-risks-list": true },
    });
    for (const risk of ov.risks) {
      const main = el("div", { cls: "prood-overview-row-main" });
      if (risk.kind === "task" && risk.taskId) {
        const tid = risk.taskId;
        main.append(
          el("button", {
            type: "button",
            cls: "prood-overview-link-btn",
            text: risk.title,
            attrs: { "data-overview-risk-task": tid },
            on: { click: () => opts.onOpenTask(tid) },
          }),
        );
      } else {
        main.append(
          el("button", {
            type: "button",
            cls: "prood-overview-link-btn",
            text: t("overview.riskReportHeading", {
              week: risk.reportWeek ?? risk.title,
            }),
            on: {
              click: () => {
                root
                  .querySelector('[data-overview-section="status-updates"]')
                  ?.scrollIntoView({ behavior: "smooth", block: "start" });
              },
            },
          }),
          el("p", {
            cls: "prood-overview-update-body",
            text: risk.detail,
          }),
        );
      }
      main.append(
        el(
          "div",
          { cls: "prood-overview-reasons" },
          ...risk.reasons.map((r) =>
            el("span", {
              cls: `prood-overview-badge ${riskReasonClass(r)}`,
              attrs: { "data-overview-risk-reason": r },
              text: t(riskReasonLabelKey(r)),
            }),
          ),
          ...(risk.dueOn
            ? [el("span", { cls: "prood-overview-muted", text: risk.dueOn })]
            : []),
        ),
      );
      if (risk.blockerCount && risk.blockerCount > 0) {
        const parts: string[] = [
          t("overview.riskBlockersCount", { count: risk.blockerCount }),
        ];
        if (risk.blockerTitles && risk.blockerTitles.length > 0) {
          parts.push(risk.blockerTitles.join(", "));
        }
        if (risk.hasRestrictedBlocker) {
          parts.push(t("overview.riskRestrictedBlocker"));
        }
        main.append(
          el("span", {
            cls: "prood-overview-muted",
            text: parts.join(" — "),
          }),
        );
      }
      list.append(
        el(
          "li",
          {
            cls: "prood-overview-row",
            attrs: { "data-overview-risk-key": risk.key },
          },
          main,
        ),
      );
    }
    card.append(list);
    return card;
  }

  function renderStatusUpdatesCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "status-updates" },
    });
    const head = el(
      "div",
      { cls: "prood-overview-card-head" },
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.statusUpdatesTitle"),
      }),
    );
    if (ov.hasStatusDraft) {
      head.append(
        el("span", {
          cls: "prood-overview-badge is-accent",
          text: t("overview.updateDraftBadge"),
        }),
      );
    }
    if (ov.canManage && !composerOpen) {
      head.append(
        el("button", {
          type: "button",
          cls: "prood-btn-primary prood-btn-compact",
          text: t("overview.newUpdateButton"),
          attrs: { "data-overview-new-update": true },
          on: { click: () => void openStatusComposer() },
        }),
      );
    }
    card.append(head);

    if (composerNotice) {
      card.append(
        el("div", {
          cls: "prood-overview-readonly-banner",
          attrs: { role: "status", "data-overview-update-notice": true },
          text: composerNotice,
        }),
      );
    }

    if (composerOpen && ov.canManage) {
      const box = el("div", {
        cls: "prood-overview-composer",
        attrs: { "data-overview-update-composer": true },
      });
      if (composerConflict) {
        box.append(
          el(
            "div",
            {
              cls: "prood-overview-conflict-banner",
              attrs: { role: "alert", "data-overview-update-conflict": true },
            },
            el("span", { text: t("overview.conflict") }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.reloadKeepDraft"),
              attrs: { "data-overview-update-reload": true },
              on: {
                click: () => {
                  const targetProjectId = project.id;
                  const ctxGen = contextGen;
                  void apiRequest<PlanningResponse>(
                    `/api/v1/projects/${targetProjectId}/planning`,
                  ).then((res) => {
                    if (
                      destroyed ||
                      typeof document === "undefined" ||
                      ctxGen !== contextGen ||
                      project.id !== targetProjectId
                    ) {
                      return;
                    }
                    if (!res.ok || !res.data.editor) {
                      composerError = t("overview.loadError");
                      render();
                      return;
                    }
                    const validHighlights = res.data.editor.draft?.highlights?.map(
                      ({ taskId, section }) => ({ taskId, section }),
                    );
                    composerRevision = res.data.editor.reportRevision;
                    composerHighlights =
                      validHighlights && validHighlights.length > 0
                        ? validHighlights
                        : undefined;
                    composerConflict = false;
                    composerError = "";
                    render();
                  });
                },
              },
            }),
          ),
        );
      }
      if (composerError) {
        box.append(
          el("div", {
            cls: "prood-overview-error-banner",
            attrs: { role: "alert" },
            text: composerError,
          }),
        );
      }
      if (composerLoading) {
        box.append(
          el("p", {
            cls: "prood-overview-muted",
            text: t("overview.loading"),
          }),
        );
      } else {
        const healthSelect = el(
          "select",
          {
            cls: "prood-select",
            disabled: composerSaving,
            attrs: { "data-overview-update-health": true },
            on: {
              change: () => {
                composerHealth = healthSelect.value as ProjectHealthStatus;
              },
            },
          },
          ...PROJECT_HEALTH_STATUSES.map((st) =>
            el("option", {
              val: st,
              selected: composerHealth === st,
              text: t(statusLabelKey(st)),
            }),
          ),
        );
        const progressArea = el("textarea", {
          cls: "prood-input prood-overview-textarea",
          val: composerProgress,
          disabled: composerSaving,
          attrs: { "data-overview-update-progress": true, maxlength: 4000 },
          on: { input: () => { composerProgress = progressArea.value; } },
        });
        const concernsArea = el("textarea", {
          cls: "prood-input prood-overview-textarea",
          val: composerConcerns,
          disabled: composerSaving,
          attrs: { "data-overview-update-concerns": true, maxlength: 4000 },
          on: { input: () => { composerConcerns = concernsArea.value; } },
        });
        const nextArea = el("textarea", {
          cls: "prood-input prood-overview-textarea",
          val: composerNext,
          disabled: composerSaving,
          attrs: { "data-overview-update-next": true, maxlength: 4000 },
          on: { input: () => { composerNext = nextArea.value; } },
        });
        const runOverviewAiDraft = async () => {
          if (aiDraftLoading || !aiNoteDraftEnabled) return;
          const targetProjectId = project.id;
          const targetWorkspaceId = workspaceId;
          const ctxGen = contextGen;
          const seq = ++aiDraftSeq;
          aiDraftLoading = true;
          aiDraftError = "";
          aiDraftBody = "";
          aiDraftEvidence = [];
          aiDraftEvidenceFailed = false;
          render();

          const tasksRes = await listProjectTasks(targetProjectId);
          if (
            destroyed ||
            ctxGen !== contextGen ||
            seq !== aiDraftSeq ||
            project.id !== targetProjectId
          ) {
            return;
          }
          const evidence: Array<{ id: TaskPublicId; issueKey: string | null; title: string }> = [];
          const seenIds = new Set<TaskPublicId>();
          const pushTask = (task: { id: TaskPublicId; issueKey: string | null; title: string }) => {
            if (seenIds.has(task.id) || evidence.length >= 10) return;
            seenIds.add(task.id);
            evidence.push({ id: task.id, issueKey: task.issueKey, title: task.title });
          };
          let evidenceFetchFailed = false;
          if (tasksRes.ok) {
            const byId = new Map(tasksRes.data.tasks.map((task) => [task.id, task]));
            for (const risk of ov.risks) {
              if (risk.taskId) {
                const match = byId.get(risk.taskId);
                if (match) pushTask(match);
              }
            }
            for (const milestone of ov.milestones) {
              const match = byId.get(milestone.id);
              if (match) pushTask(match);
            }
            const sorted = [...tasksRes.data.tasks].sort((a, b) =>
              a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0,
            );
            for (const task of sorted) pushTask(task);
          } else {
            evidenceFetchFailed = true;
          }

          const isJa = i18n.getLocale().toLowerCase().startsWith("ja");
          const prompt = isJa
            ? `プロジェクト「${project.name}」の週次ステータス更新の下書きを作成してください。以下の3見出しのみを使って簡潔に記載してください: 「進捗:」「懸念:」「次の一手:」。`
            : `Draft a concise weekly status update for project "${project.name}". Use only these three section headings: "Progress:", "Concerns:", and "Next Steps:".`;

          const res = await generateAiNoteDraft(targetWorkspaceId, {
            projectId: targetProjectId,
            title: t("ai.overview.draftTitle", { project: project.name }),
            prompt,
            ...(evidence.length > 0 ? { sourceTaskIds: evidence.map((e) => e.id) } : {}),
            saveAsNewNote: false,
          });
          if (
            destroyed ||
            ctxGen !== contextGen ||
            seq !== aiDraftSeq ||
            project.id !== targetProjectId
          ) {
            return;
          }
          aiDraftLoading = false;
          if (!res.ok) {
            aiDraftError = translateApiError(i18n, res.messageKey);
            render();
            return;
          }
          const content = res.data.proposal.content;
          aiDraftBody = typeof content.body === "string" ? content.body : "";
          aiDraftEvidence = evidence;
          aiDraftEvidenceFailed = evidenceFetchFailed;
          render();
        };

        const renderEvidenceBlock = (): HTMLElement => {
          if (aiDraftEvidenceFailed) {
            return el("p", {
              cls: "prood-auth-feedback",
              attrs: { role: "status", "data-overview-ai-evidence-warning": true },
              text: t("ai.overview.evidenceFetchWarning"),
            });
          }
          if (aiDraftEvidence.length === 0) {
            return el("p", {
              cls: "prood-count",
              attrs: { "data-overview-ai-no-evidence": true },
              text: t("ai.overview.noEvidenceNote"),
            });
          }
          return el(
            "div",
            { cls: "prood-stack", attrs: { "data-overview-ai-evidence-list": true } },
            el("span", { cls: "prood-ai-meta", text: t("ai.overview.evidenceTitle") }),
            el(
              "div",
              { cls: "prood-ai-citations" },
              ...aiDraftEvidence.map((item) =>
                el("button", {
                  type: "button",
                  cls: "prood-ai-citation-btn",
                  attrs: { "data-overview-ai-evidence-task": item.id },
                  text: item.issueKey ? `${item.issueKey} ${item.title}` : item.title,
                  on: { click: () => opts.onOpenTask(item.id) },
                }),
              ),
            ),
          );
        };

        if (aiNoteDraftEnabled) {
          box.append(
            el(
              "div",
              { cls: "prood-ai-actions" },
              el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: composerSaving || aiDraftLoading,
                attrs: { "data-overview-ai-draft-btn": true },
                text: aiDraftLoading ? t("ai.overview.generating") : t("ai.overview.button"),
                on: { click: () => void runOverviewAiDraft() },
              }),
            ),
          );
          if (aiDraftError) {
            box.append(
              el("p", {
                cls: "prood-auth-feedback",
                attrs: { role: "alert", "data-overview-ai-draft-error": true },
                text: aiDraftError,
              }),
            );
          }
          if (aiDraftBody) {
            box.append(
              el(
                "section",
                {
                  cls: "prood-ai-panel",
                  attrs: { "data-overview-ai-draft-preview": true },
                },
                el("h3", { cls: "prood-ai-title", text: t("ai.overview.previewTitle") }),
                el("p", { cls: "prood-ai-meta", text: t("ai.overview.humanPublishNote") }),
                el("div", { cls: "prood-ai-preview", text: aiDraftBody }),
                renderEvidenceBlock(),
                el(
                  "div",
                  { cls: "prood-ai-actions" },
                  el("button", {
                    type: "button",
                    cls: "prood-btn-primary prood-btn-compact",
                    disabled: composerSaving || aiDraftLoading,
                    attrs: { "data-overview-ai-draft-apply": true },
                    text: t("ai.overview.applyToForm"),
                    on: {
                      click: () => {
                        const parsed = parseStatusUpdateDraftSections(aiDraftBody);
                        if (!parsed.progress && !parsed.concerns && !parsed.next) {
                          const raw = aiDraftBody.trim();
                          if (raw) composerProgress = raw;
                        } else {
                          if (parsed.progress) composerProgress = parsed.progress;
                          if (parsed.concerns) composerConcerns = parsed.concerns;
                          if (parsed.next) composerNext = parsed.next;
                        }
                        composerNotice = t("ai.overview.appliedNotice");
                        aiDraftBody = "";
                        // Keep evidence links visible until publish, cancel, or discard.
                        render();
                      },
                    },
                  }),
                  el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact",
                    disabled: composerSaving || aiDraftLoading,
                    attrs: { "data-overview-ai-draft-discard": true },
                    text: t("ai.overview.discard"),
                    on: {
                      click: () => {
                        resetOverviewAiDraft();
                        render();
                      },
                    },
                  }),
                ),
              ),
            );
          } else if (aiDraftEvidence.length > 0 || aiDraftEvidenceFailed) {
            box.append(renderEvidenceBlock());
          }
        }

        box.append(
          el("label", { cls: "prood-overview-field" }, t("overview.updateHealth"), healthSelect),
          el("label", { cls: "prood-overview-field" }, t("overview.updateSummary"), progressArea),
          el("label", { cls: "prood-overview-field" }, t("overview.updateConcerns"), concernsArea),
          el("label", { cls: "prood-overview-field" }, t("overview.updateNext"), nextArea),
          el(
            "div",
            { cls: "prood-overview-actions" },
            el("button", {
              type: "button",
              cls: "prood-btn-primary prood-btn-compact",
              text: t("overview.publishUpdate"),
              disabled: composerSaving,
              attrs: { "data-overview-update-publish": true },
              on: { click: () => void submitStatusUpdate("publish") },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.saveDraft"),
              disabled: composerSaving,
              attrs: { "data-overview-update-draft": true },
              on: { click: () => void submitStatusUpdate("draft") },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.cancel"),
              disabled: composerSaving,
              on: {
                click: () => {
                  composerOpen = false;
                  composerError = "";
                  composerConflict = false;
                  resetOverviewAiDraft();
                  render();
                },
              },
            }),
          ),
        );
      }
      card.append(box);
    }

    if (ov.statusUpdates.length === 0) {
      card.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.statusUpdatesEmpty"),
        }),
      );
      return card;
    }

    const list = el("div", {
      cls: "prood-overview-list",
      attrs: { "data-overview-updates-list": true },
    });
    for (const upd of ov.statusUpdates) {
      const entry = el(
        "article",
        {
          cls: "prood-overview-update-card",
          attrs: { "data-overview-update-id": upd.id },
        },
        el(
          "div",
          { cls: "prood-overview-update-head" },
          el("span", {
            cls: `prood-overview-badge is-${upd.health}`,
            text: t(statusLabelKey(upd.health)),
          }),
          el("span", { text: upd.week }),
          ...(upd.authorName
            ? [
                el("span", {
                  text: t("overview.updateAuthor", { name: upd.authorName }),
                }),
              ]
            : []),
        ),
        el("p", { cls: "prood-overview-update-body", text: upd.summary }),
      );
      if (upd.concerns) {
        entry.append(
          el("p", {
            cls: "prood-overview-muted",
            text: `${t("overview.updateConcerns")}: ${upd.concerns}`,
          }),
        );
      }
      if (upd.next) {
        entry.append(
          el("p", {
            cls: "prood-overview-muted",
            text: `${t("overview.updateNext")}: ${upd.next}`,
          }),
        );
      }
      if (upd.highlights.length > 0) {
        entry.append(
          el(
            "div",
            { cls: "prood-overview-reasons" },
            ...upd.highlights.map((h) =>
              el("button", {
                type: "button",
                cls: "prood-overview-badge is-accent",
                text: h.title,
                on: { click: () => opts.onOpenTask(h.taskId) },
              }),
            ),
          ),
        );
      }
      list.append(entry);
    }
    card.append(list);
    return card;
  }

  function renderTeamCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "team" },
    });
    const head = el(
      "div",
      { cls: "prood-overview-card-head" },
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.teamTitle"),
      }),
    );
    card.append(head);

    if (members) {
      const { participants } = partitionProjectMembers(
        members.members,
        members.leadId,
      );
      const lead = members.leadId
        ? (participants.find((m) => m.userId === members!.leadId) ?? null)
        : null;
      const rest = lead
        ? participants.filter((m) => m.userId !== lead.userId)
        : participants;
      card.append(
        el("span", {
          cls: "prood-overview-subbox-label",
          text: t("overview.leadLabel"),
        }),
      );
      if (lead) {
        card.append(
          el(
            "div",
            {
              cls: "prood-overview-member-row",
              attrs: { "data-overview-lead-id": lead.userId },
            },
            el("span", {
              cls: `prood-overview-avatar prood-avatar-tone--${resolveAvatarColor(lead.avatarColor, lead.userId)}`,
              text: avatarInitials(lead.displayName),
            }),
            el(
              "div",
              { cls: "prood-overview-member-info" },
              el("span", {
                cls: "prood-overview-member-name",
                text: lead.displayName,
              }),
              ...(lead.effectiveRole
                ? [
                    el("span", {
                      cls: "prood-overview-member-meta",
                      text: t(roleLabelKey(lead.effectiveRole)),
                    }),
                  ]
                : []),
            ),
          ),
        );
      } else {
        card.append(
          el("p", {
            cls: "prood-overview-muted",
            text: t("overview.leadUnset"),
          }),
        );
      }

      card.append(
        el("span", {
          cls: "prood-overview-subbox-label",
          attrs: { "data-overview-member-count": String(participants.length) },
          text: t("overview.membersLabel", { count: participants.length }),
        }),
      );
      const list = el("div", {
        cls: "prood-overview-list",
        attrs: { "data-overview-members-list": true },
      });
      for (const m of rest.slice(0, 12)) {
        list.append(
          el(
            "div",
            {
              cls: "prood-overview-member-row",
              attrs: { "data-overview-member-id": m.userId },
            },
            el("span", {
              cls: `prood-overview-avatar prood-avatar-tone--${resolveAvatarColor(m.avatarColor, m.userId)}`,
              text: avatarInitials(m.displayName),
            }),
            el(
              "div",
              { cls: "prood-overview-member-info" },
              el("span", {
                cls: "prood-overview-member-name",
                text: m.displayName,
              }),
              ...(m.effectiveRole
                ? [
                    el("span", {
                      cls: "prood-overview-member-meta",
                      text: t(roleLabelKey(m.effectiveRole)),
                    }),
                  ]
                : []),
            ),
          ),
        );
      }
      card.append(list);
    }

    if (ov.canManage) {
      const manageBtn = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact prood-btn-full",
        text: t("overview.manageMembers"),
        attrs: { "data-overview-manage-members": true },
        on: { click: () => opts.onOpenShareDialog(manageBtn) },
      });
      card.append(manageBtn);
    }
    return card;
  }

  function renderResourcesCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "resources" },
    });
    card.append(
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.resourcesTitle"),
      }),
    );

    if (ov.resources.length === 0) {
      card.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.resourcesEmpty"),
        }),
      );
    } else {
      const list = el("ul", {
        cls: "prood-overview-list",
        attrs: { "data-overview-resources-list": true },
      });
      for (const res of ov.resources) {
        const main = el("div", { cls: "prood-overview-row-main" });
        if (res.kind === "link" && res.url && isSafeExternalHttpUrl(res.url)) {
          main.append(
            el("a", {
              cls: "prood-overview-external-link",
              text: res.title,
              attrs: {
                href: res.url,
                target: "_blank",
                rel: "noopener noreferrer",
                "data-overview-resource-link": res.id,
              },
            }),
            el("span", {
              cls: "prood-overview-muted",
              text: t("overview.linkKindExternal"),
            }),
          );
        } else if (res.kind === "note" && res.noteId) {
          const nid = res.noteId;
          const npid = res.noteProjectId ?? null;
          main.append(
            el("button", {
              type: "button",
              cls: "prood-overview-link-btn",
              text: res.title,
              attrs: { "data-overview-resource-note": nid },
              on: { click: () => opts.onOpenNote(nid, npid) },
            }),
            el("span", {
              cls: "prood-overview-muted",
              text: t("overview.linkKindNote"),
            }),
          );
        }
        const row = el(
          "li",
          {
            cls: "prood-overview-row",
            attrs: { "data-overview-resource-id": res.id },
          },
          main,
        );
        if (ov.canManage) {
          row.append(
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.remove"),
              disabled: saving,
              on: {
                click: () => {
                  const next = toResourceInputs(ov).filter(
                    (r) => r.id !== res.id,
                  );
                  void saveOverviewContent({ resources: next });
                },
              },
            }),
          );
        }
        list.append(row);
      }
      card.append(list);
    }

    if (ov.canManage && ov.resources.length < MAX_OVERVIEW_RESOURCES) {
      const titleInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: linkTitleDraft,
        placeholder: t("overview.linkTitlePlaceholder"),
        attrs: { "data-overview-link-title": true },
        on: { input: () => { linkTitleDraft = titleInput.value; } },
      });
      const urlInput = el("input", {
        type: "url",
        cls: "prood-input",
        val: linkUrlDraft,
        placeholder: t("overview.linkUrlPlaceholder"),
        attrs: { "data-overview-link-url": true },
        on: { input: () => { linkUrlDraft = urlInput.value; linkError = ""; } },
      });
      card.append(
        el(
          "div",
          { cls: "prood-overview-form-row" },
          titleInput,
          urlInput,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.add"),
            disabled: saving,
            attrs: { "data-overview-link-add": true },
            on: {
              click: () => {
                const submittedTitle = linkTitleDraft;
                const submittedUrl = linkUrlDraft;
                const title = submittedTitle.trim();
                const url = submittedUrl.trim();
                if (!title || !isSafeExternalHttpUrl(url)) {
                  linkError = t("overview.linkInvalidUrl");
                  render();
                  return;
                }
                const targetProjectId = project.id;
                const ctxGen = contextGen;
                const next: ProjectOverviewResourceInput[] = [
                  ...toResourceInputs(ov),
                  {
                    id: makeItemId("res"),
                    kind: "link",
                    title,
                    url,
                    description: "",
                  },
                ];
                void saveOverviewContent({ resources: next }).then((ok) => {
                  if (
                    !ok ||
                    destroyed ||
                    typeof document === "undefined" ||
                    ctxGen !== contextGen ||
                    project.id !== targetProjectId
                  ) {
                    return;
                  }
                  if (linkTitleDraft === submittedTitle) linkTitleDraft = "";
                  if (linkUrlDraft === submittedUrl) linkUrlDraft = "";
                  linkError = "";
                  render();
                });
              },
            },
          }),
        ),
      );
      if (linkError) {
        card.append(
          el("span", {
            cls: "prood-overview-muted",
            attrs: { role: "alert" },
            text: linkError,
          }),
        );
      }

      const linkedNoteIds = new Set(
        ov.resources
          .filter((r) => r.kind === "note" && r.noteId)
          .map((r) => r.noteId!),
      );
      const linkableNotes = availableNotes.filter(
        (n) => !linkedNoteIds.has(n.id),
      );
      const noteSearchInput = el("input", {
        type: "search",
        cls: "prood-input",
        val: noteSearchQuery,
        placeholder: t("overview.noteSearchPlaceholder"),
        attrs: {
          "data-overview-note-search": true,
          "aria-label": t("overview.noteSearchPlaceholder"),
        },
        on: {
          input: () => {
            noteSearchQuery = noteSearchInput.value;
            if (noteSearchTimer) clearTimeout(noteSearchTimer);
            const targetWsId = workspaceId;
            const targetProjectId = project.id;
            const ctxGen = contextGen;
            const query = noteSearchQuery.trim();
            const searchGen = ++noteSearchGen;
            noteSearchTimer = setTimeout(() => {
              const url = query
                ? `/api/v1/workspaces/${targetWsId}/notes?q=${encodeURIComponent(query)}&limit=50`
                : `/api/v1/workspaces/${targetWsId}/notes`;
              void apiRequest<ListNotesResponse>(url)
                .then((res) => {
                  if (
                    destroyed ||
                    typeof document === "undefined" ||
                    searchGen !== noteSearchGen ||
                    ctxGen !== contextGen ||
                    project.id !== targetProjectId ||
                    !res.ok
                  ) {
                    return;
                  }
                  availableNotes = res.data.notes;
                  if (
                    selectedNoteId &&
                    !availableNotes.some((n) => n.id === selectedNoteId)
                  ) {
                    selectedNoteId = "";
                  }
                  render();
                })
                .catch(() => {});
            }, 200);
          },
        },
      });
      card.append(
        el("div", { cls: "prood-overview-form-row" }, noteSearchInput),
      );
      if (linkableNotes.length > 0) {
        const noteSelect = el(
          "select",
          {
            cls: "prood-select",
            attrs: { "data-overview-note-picker": true },
            on: { change: () => { selectedNoteId = noteSelect.value; } },
          },
          el("option", {
            val: "",
            selected: selectedNoteId === "",
            text: t("overview.notePickerPlaceholder"),
          }),
          ...linkableNotes.map((n) =>
            el("option", {
              val: n.id,
              selected: selectedNoteId === n.id,
              text: n.title,
            }),
          ),
        );
        card.append(
          el(
            "div",
            { cls: "prood-overview-form-row" },
            noteSelect,
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              text: t("overview.linkNoteButton"),
              disabled: saving,
              attrs: { "data-overview-note-add": true },
              on: {
                click: () => {
                  const submittedNoteId = selectedNoteId;
                  const chosen = linkableNotes.find(
                    (n) => n.id === submittedNoteId,
                  );
                  if (!chosen) return;
                  const targetProjectId = project.id;
                  const ctxGen = contextGen;
                  const next: ProjectOverviewResourceInput[] = [
                    ...toResourceInputs(ov),
                    {
                      id: makeItemId("res"),
                      kind: "note",
                      title: chosen.title,
                      noteId: chosen.id,
                      description: "",
                    },
                  ];
                  void saveOverviewContent({ resources: next }).then((ok) => {
                    if (
                      !ok ||
                      destroyed ||
                      typeof document === "undefined" ||
                      ctxGen !== contextGen ||
                      project.id !== targetProjectId
                    ) {
                      return;
                    }
                    if (selectedNoteId === submittedNoteId) selectedNoteId = "";
                    render();
                  });
                },
              },
            }),
          ),
        );
      }
    }

    if (ov.recentNotes.length > 0) {
      card.append(
        el("h3", {
          cls: "prood-overview-subgroup-title",
          text: t("overview.recentNotesTitle"),
        }),
        el(
          "ul",
          {
            cls: "prood-overview-list",
            attrs: { "data-overview-recent-notes": true },
          },
          ...ov.recentNotes.slice(0, 5).map((note) =>
            el(
              "li",
              { cls: "prood-overview-row" },
              el("button", {
                type: "button",
                cls: "prood-overview-link-btn",
                text: note.title,
                on: {
                  click: () => opts.onOpenNote(note.id, note.projectId),
                },
              }),
            ),
          ),
        ),
      );
    }
    return card;
  }

  function renderInvestmentSummary(
    inv: ProjectOverviewInvestmentSummaryDto,
  ): HTMLElement {
    const unset = t("overview.invUnset");
    const fmtDays = (days: number | null, incomplete?: boolean) => {
      if (days !== null) {
        return ` / ${t("overview.invDays", { days: incomplete ? `${days}+?` : days })}`;
      }
      return incomplete ? ` / ${t("overview.invDays", { days: "?" })}` : "";
    };
    return el(
      "div",
      {
        cls: "prood-overview-investment-box",
        attrs: { "data-overview-investment-quarter": inv.quarter },
      },
      el("span", {
        cls: "prood-overview-muted",
        text: t("overview.invQuarter", {
          quarter: inv.quarter,
          stage: inv.stage,
        }),
      }),
      el(
        "div",
        { cls: "prood-overview-investment-grid" },
        el(
          "div",
          { cls: "prood-overview-inv-cell" },
          el("span", {
            cls: "prood-overview-inv-label",
            text: t("overview.invApprovedLabel"),
          }),
          el("span", {
            cls: "prood-overview-inv-val",
            text: inv.approvedRevision
              ? `${formatYen(inv.approvedCost, unset)}${fmtDays(inv.approvedDays, inv.approvedDaysIncomplete)}`
              : unset,
          }),
        ),
        el(
          "div",
          { cls: "prood-overview-inv-cell" },
          el("span", {
            cls: "prood-overview-inv-label",
            text: t("overview.invCurrentLabel"),
          }),
          el("span", {
            cls: "prood-overview-inv-val",
            text: `${formatYen(inv.currentCost, unset)}${fmtDays(inv.currentDays, inv.currentDaysIncomplete)}`,
          }),
        ),
      ),
    );
  }

  function renderPortfoliosCard(ov: ProjectOverviewDto): HTMLElement {
    const card = el("section", {
      cls: "prood-overview-card",
      attrs: { "data-overview-section": "portfolios" },
    });
    card.append(
      el("h2", {
        cls: "prood-overview-card-title",
        text: t("overview.portfoliosTitle"),
      }),
    );
    if (ov.portfolios.length === 0) {
      card.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.portfoliosEmpty"),
        }),
      );
      return card;
    }
    const list = el("ul", {
      cls: "prood-overview-list",
      attrs: { "data-overview-portfolios-list": true },
    });
    for (const p of ov.portfolios) {
      const main = el(
        "div",
        { cls: "prood-overview-row-main" },
        p.archivedAt
          ? el(
              "div",
              { cls: "prood-overview-reasons" },
              el("span", {
                cls: "prood-overview-portfolio-dot prood-project-color-dot",
                attrs: {
                  "data-project-color": p.color ?? "slate",
                  "aria-hidden": "true",
                },
              }),
              el("span", { text: p.name }),
              el("span", {
                cls: "prood-overview-badge",
                attrs: { "data-overview-portfolio-archived": p.id },
                text: t("overview.portfolioArchived"),
              }),
            )
          : el(
              "button",
              {
                type: "button",
                cls: "prood-overview-link-btn",
                attrs: { "data-overview-portfolio-open": p.id },
                on: { click: () => opts.onOpenPortfolio(p.id) },
              },
              el("span", {
                cls: "prood-overview-portfolio-dot prood-project-color-dot",
                attrs: {
                  "data-project-color": p.color ?? "slate",
                  "aria-hidden": "true",
                },
              }),
              p.name,
            ),
      );
      for (const inv of p.investments) {
        main.append(renderInvestmentSummary(inv));
      }
      list.append(
        el(
          "li",
          {
            cls: "prood-overview-row",
            attrs: { "data-overview-portfolio-id": p.id },
          },
          main,
        ),
      );
    }
    card.append(list);
    return card;
  }

  function captureFocusState(): {
    selector: string;
    selectionStart: number | null;
    selectionEnd: number | null;
  } | null {
    if (typeof document === "undefined") return null;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
    const attr = Array.from(active.attributes).find(
      (a) =>
        a.name.startsWith("data-overview-") &&
        a.name !== "data-overview-section",
    );
    if (!attr) return null;
    const selector =
      attr.value === "" || attr.value === "true"
        ? `[${attr.name}]`
        : `[${attr.name}="${attr.value.replace(/["\\]/g, "\\$&")}"]`;
    let selectionStart: number | null = null;
    let selectionEnd: number | null = null;
    if (
      active instanceof HTMLInputElement ||
      active instanceof HTMLTextAreaElement
    ) {
      try {
        selectionStart = active.selectionStart;
        selectionEnd = active.selectionEnd;
      } catch {
        // Input types such as date/checkbox do not expose selection ranges.
      }
    }
    return { selector, selectionStart, selectionEnd };
  }

  function restoreFocusState(
    saved: ReturnType<typeof captureFocusState>,
  ): void {
    if (!saved || typeof document === "undefined") return;
    const target = root.querySelector<HTMLElement>(saved.selector);
    if (!target || (target as HTMLButtonElement).disabled) return;
    target.focus({ preventScroll: true });
    if (
      saved.selectionStart !== null &&
      saved.selectionEnd !== null &&
      (target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement)
    ) {
      try {
        target.setSelectionRange(saved.selectionStart, saved.selectionEnd);
      } catch {
        // Ignore input types that reject selection restoration.
      }
    }
  }

  function render(): void {
    if (destroyed || typeof document === "undefined") return;
    const savedFocus = captureFocusState();
    root.dataset.projectId = project.id;
    root.replaceChildren();

    if (loading && !overview) {
      root.append(
        el("p", {
          cls: "prood-overview-muted",
          text: t("overview.loading"),
        }),
      );
      return;
    }
    if (loadError && !overview) {
      root.append(
        el(
          "div",
          { cls: "prood-overview-error-banner", attrs: { role: "alert" } },
          el("span", { text: loadError }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.retry"),
            on: { click: () => void fetchOverview(false) },
          }),
        ),
      );
      return;
    }
    if (!overview) return;

    if (overview.archived) {
      root.append(
        el("div", {
          cls: "prood-overview-readonly-banner",
          attrs: { "data-overview-archived": true },
          text: t("overview.archivedNotice"),
        }),
      );
    } else if (!overview.canManage) {
      root.append(
        el("div", {
          cls: "prood-overview-readonly-banner",
          attrs: { "data-overview-readonly": true },
          text: t("overview.viewerNotice"),
        }),
      );
    }

    if (overviewConflict) {
      root.append(
        el(
          "div",
          {
            cls: "prood-overview-conflict-banner",
            attrs: { role: "alert", "data-overview-conflict": true },
          },
          el("span", { text: t("overview.conflict") }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("overview.retry"),
            on: {
              click: () => {
                overviewConflict = false;
                void fetchOverview(true);
              },
            },
          }),
        ),
      );
    }

    if (saveError) {
      root.append(
        el("div", {
          cls: "prood-overview-error-banner",
          attrs: { role: "alert" },
          text: saveError,
        }),
      );
    }

    const mainCol = el(
      "div",
      { cls: "prood-overview-main" },
      renderDescriptionCard(overview),
      renderMetricsCard(overview),
      renderDatesStatusCard(overview),
      renderGoalsCard(overview),
      renderMilestonesCard(overview),
      renderRisksCard(overview),
      renderStatusUpdatesCard(overview),
    );
    const railCol = el(
      "aside",
      { cls: "prood-overview-rail" },
      renderTeamCard(overview),
      renderResourcesCard(overview),
      renderPortfoliosCard(overview),
    );
    root.append(el("div", { cls: "prood-overview-grid" }, mainCol, railCol));
    restoreFocusState(savedFocus);
  }

  const onOverviewRefresh = () => {
    void fetchOverview(true);
  };
  const onAdminRefresh = () => {
    invalidateProjectMembersCache(project.id);
    void fetchOverview(true);
  };

  if (typeof window !== "undefined") {
    window.addEventListener("prood:overview-refresh", onOverviewRefresh);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("prood:admin-refresh", onAdminRefresh);
  }

  void fetchOverview(false);

  return {
    element: root,
    setContext(ctx) {
      const changedProject = ctx.project.id !== project.id;
      const changedWorkspace = ctx.workspaceId !== workspaceId;
      const nextAiEnabled =
        ctx.aiNoteDraftEnabled !== undefined
          ? Boolean(ctx.aiNoteDraftEnabled)
          : aiNoteDraftEnabled;
      const changedAi = nextAiEnabled !== aiNoteDraftEnabled;
      workspaceId = ctx.workspaceId;
      project = ctx.project;
      aiNoteDraftEnabled = nextAiEnabled;
      if (changedProject || changedWorkspace) {
        resetOverviewAiDraft();
        contextGen += 1;
        saving = false;
        saveError = "";
        overviewConflict = false;
        overview = null;
        members = null;
        availableNotes = [];
        noteSearchQuery = "";
        noteSearchGen += 1;
        if (noteSearchTimer) clearTimeout(noteSearchTimer);
        selectedNoteId = "";
        descEditing = false;
        descConflict = false;
        datesDirty = false;
        composerOpen = false;
        composerLoading = false;
        composerSaving = false;
        composerConflict = false;
        composerHighlights = undefined;
        void fetchOverview(false);
      } else if (changedAi) {
        if (!nextAiEnabled) {
          resetOverviewAiDraft();
        }
        render();
      }
    },
    setI18n(nextI18n) {
      const nextLocale = nextI18n.getLocale();
      if (nextI18n === i18n && nextLocale === renderedLocale) return;
      i18n = nextI18n;
      renderedLocale = nextLocale;
      render();
    },
    refresh() {
      void fetchOverview(true);
    },
    destroy() {
      destroyed = true;
      loadGen += 1;
      contextGen += 1;
      noteSearchGen += 1;
      if (noteSearchTimer) clearTimeout(noteSearchTimer);
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:overview-refresh", onOverviewRefresh);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("prood:admin-refresh", onAdminRefresh);
      }
    },
  };
}
