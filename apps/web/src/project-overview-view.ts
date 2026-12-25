import type {
  ListNotesResponse,
  NoteSummaryDto,
  PlanningResponse,
  ProjectDto,
  ProjectMemberListResponse,
  ProjectOverviewDto,
  ProjectOverviewResponse,
} from "@prood/contracts";
import {
  MAX_PROJECT_DESCRIPTION_LENGTH,
  type NoteId,
  type PortfolioId,
  type ProjectHealthStatus,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { generateAiNoteDraft } from "./ai-api.js";
import { apiRequest, listProjectTasks, updateProject, type TaskFilterState } from "./api.js";
import { el } from "./dom.js";
import { translateApiError, type I18nInstance, type MessageKey } from "./i18n/messages.js";
import { invalidateProjectMembersCache, loadProjectMembersSnapshotCached } from "./task-api.js";
import { type OverviewPatch, toResourceInputs } from "./project-overview/shared.js";
import {
  DescriptionDraft,
  DatesDraft,
  GoalsDraft,
  StatusDraft,
  ResourcesDraft,
} from "./project-overview/drafts.js";
import { renderOverview } from "./project-overview/layout.js";
import {
  renderMetricsCard,
  renderMilestonesCard,
  renderRisksCard,
} from "./project-overview/progress.js";
import { renderDescriptionCard } from "./project-overview/description.js";
import { renderDatesStatusCard } from "./project-overview/dates.js";
import { renderGoalsCard } from "./project-overview/goals.js";
import { renderResourcesCard } from "./project-overview/resources.js";
import { renderStatusUpdatesCard } from "./project-overview/status-updates.js";
import { renderTeamCard } from "./project-overview/team.js";
import { renderPortfoliosCard } from "./project-overview/portfolios.js";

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

function createDrafts(project: ProjectDto) {
  return {
    description: new DescriptionDraft(project.version),
    dates: new DatesDraft(),
    goals: new GoalsDraft(),
    resources: new ResourcesDraft(),
    status: new StatusDraft(),
  };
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

  let draft = createDrafts(project);
  let aiDraftSeq = 0;

  function resetOverviewAiDraft(): void {
    aiDraftSeq += 1;
    draft.status.aiDraftLoading = false;
    draft.status.aiDraftError = "";
    draft.status.aiDraftBody = "";
    draft.status.aiDraftEvidence = [];
    draft.status.aiDraftEvidenceFailed = false;
  }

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
    if (!draft.dates.dirty) {
      draft.dates.startDate = next.dates.explicitStartDate ?? "";
      draft.dates.dueDate = next.dates.explicitDueDate ?? "";
    }
    if (!draft.description.editing) {
      draft.description.text = next.description;
      draft.description.baseVersion = next.projectVersion;
      draft.description.conflict = false;
      draft.description.error = "";
    } else if (next.projectVersion !== draft.description.baseVersion) {
      draft.description.conflict = true;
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

  async function saveOverviewContent(
    patch: OverviewPatch,
    onSaved?: () => void,
  ): Promise<boolean> {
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
      draft.dates.startDate === (patch.startDate ?? "") &&
      draft.dates.dueDate === (patch.dueDate ?? "")
    ) {
      draft.dates.dirty = false;
    }
    syncDraftsFromOverview(overview);
    onSaved?.();
    render();
    return true;
  }

  async function saveDescription(): Promise<void> {
    if (!overview || !overview.canManage || saving) return;
    const targetProjectId = project.id;
    const ctxGen = contextGen;
    const submittedDraft = draft.description.text.slice(0, MAX_PROJECT_DESCRIPTION_LENGTH);
    saving = true;
    draft.description.error = "";
    render();
    const res = await updateProject(targetProjectId, {
      expectedVersion: draft.description.baseVersion,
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
        draft.description.conflict = true;
      } else {
        draft.description.error = t("overview.saveError");
      }
      render();
      return;
    }
    project = res.data.project;
    draft.description.baseVersion = project.version;
    if (draft.description.text.slice(0, MAX_PROJECT_DESCRIPTION_LENGTH) === submittedDraft) {
      draft.description.editing = false;
      draft.description.conflict = false;
      draft.description.text = project.description;
    } else {
      draft.description.conflict = true;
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
    if (!draft.description.editing) {
      draft.description.baseVersion = project.version;
    }
    opts.onProjectUpdated();
    render();
  }

  async function openStatusComposer(): Promise<void> {
    const targetProjectId = project.id;
    const ctxGen = contextGen;
    draft.status.open = true;
    draft.status.loading = true;
    draft.status.error = "";
    draft.status.conflict = false;
    draft.status.notice = "";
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
    draft.status.loading = false;
    if (!res.ok || !res.data.editor) {
      draft.status.error = t("overview.loadError");
      render();
      return;
    }
    const ed = res.data.editor;
    draft.status.revision = ed.reportRevision;
    if (ed.draft) {
      draft.status.health = ed.draft.health;
      draft.status.progress = ed.draft.progress;
      draft.status.concerns = ed.draft.concerns;
      draft.status.next = ed.draft.next;
      draft.status.highlights = ed.draft.highlights?.map(({ taskId, section }) => ({
        taskId,
        section,
      }));
    } else {
      draft.status.health = overview?.statusSummary.projectStatus ?? "on_track";
      draft.status.progress = "";
      draft.status.concerns = "";
      draft.status.next = "";
      draft.status.highlights = undefined;
    }
    render();
  }

  async function submitStatusUpdate(action: "draft" | "publish"): Promise<void> {
    if (draft.status.saving) return;
    if (action === "publish" && draft.status.progress.trim().length === 0) {
      draft.status.error = t("overview.updateSummaryRequired");
      render();
      return;
    }
    const targetProjectId = project.id;
    const ctxGen = contextGen;
    const submittedHealth = draft.status.health;
    const submittedProgress = draft.status.progress;
    const submittedConcerns = draft.status.concerns;
    const submittedNext = draft.status.next;
    draft.status.saving = true;
    draft.status.error = "";
    draft.status.conflict = false;
    draft.status.notice = "";
    resetOverviewAiDraft();
    render();
    const res = await apiRequest<PlanningResponse>(
      `/api/v1/projects/${targetProjectId}/planning`,
      "PUT",
      {
        action,
        revision: draft.status.revision,
        health: submittedHealth,
        progress: submittedProgress,
        concerns: submittedConcerns,
        next: submittedNext,
        ...(draft.status.highlights && draft.status.highlights.length > 0
          ? { highlights: draft.status.highlights }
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
    draft.status.saving = false;
    if (!res.ok) {
      if (res.status === 409) {
        draft.status.conflict = true;
        draft.status.error = "";
      } else {
        draft.status.error = t("overview.saveError");
      }
      render();
      return;
    }
    draft.status.notice =
      action === "publish"
        ? t("overview.updatePublishedNotice")
        : t("overview.updateDraftSavedNotice");
    if (res.data.editor) {
      draft.status.revision = res.data.editor.reportRevision;
    }
    if (action === "publish") {
      const unchanged =
        draft.status.health === submittedHealth &&
        draft.status.progress === submittedProgress &&
        draft.status.concerns === submittedConcerns &&
        draft.status.next === submittedNext;
      if (unchanged) {
        draft.status.open = false;
        draft.status.progress = "";
        draft.status.concerns = "";
        draft.status.next = "";
        draft.status.highlights = undefined;
        resetOverviewAiDraft();
      }
    }
    void fetchOverview(true);
  }

  function reloadDescription(): void {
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
      draft.description.baseVersion = res.data.overview.projectVersion;
      draft.description.conflict = false;
      draft.description.error = "";
      render();
    });
  }

  function discardDescription(): void {
    draft.description.editing = false;
    draft.description.conflict = false;
    draft.description.text = overview?.description ?? "";
    draft.description.baseVersion = overview?.projectVersion ?? project.version;
    render();
  }

  function reloadStatus(): void {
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
        draft.status.error = t("overview.loadError");
        render();
        return;
      }
      const validHighlights = res.data.editor.draft?.highlights?.map(
        ({ taskId, section }) => ({ taskId, section }),
      );
      draft.status.revision = res.data.editor.reportRevision;
      draft.status.highlights =
        validHighlights && validHighlights.length > 0
          ? validHighlights
          : undefined;
      draft.status.conflict = false;
      draft.status.error = "";
      render();
    });
  }

  function searchNotes(value: string): void {
    noteSearchQuery = value;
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
            draft.resources.selectedNoteId &&
            !availableNotes.some((n) => n.id === draft.resources.selectedNoteId)
          ) {
            draft.resources.selectedNoteId = "";
          }
          render();
        })
        .catch(() => {});
    }, 200);
  }

  async function runOverviewAiDraft(ov: ProjectOverviewDto): Promise<void> {
    if (draft.status.aiDraftLoading || !aiNoteDraftEnabled) return;
    const targetProjectId = project.id;
    const targetWorkspaceId = workspaceId;
    const ctxGen = contextGen;
    const seq = ++aiDraftSeq;
    draft.status.aiDraftLoading = true;
    draft.status.aiDraftError = "";
    draft.status.aiDraftBody = "";
    draft.status.aiDraftEvidence = [];
    draft.status.aiDraftEvidenceFailed = false;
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
    draft.status.aiDraftLoading = false;
    if (!res.ok) {
      draft.status.aiDraftError = translateApiError(i18n, res.messageKey);
      render();
      return;
    }
    const content = res.data.proposal.content;
    draft.status.aiDraftBody = typeof content.body === "string" ? content.body : "";
    draft.status.aiDraftEvidence = evidence;
    draft.status.aiDraftEvidenceFailed = evidenceFetchFailed;
    render();
  }

  function render(): void {
    if (destroyed || typeof document === "undefined") return;
    const editor = { saving, render, saveOverviewContent };
    renderOverview(root, {
      projectId: project.id, t, overview, loading, loadError, saveError, overviewConflict,
      retry(silent) {
        if (silent) overviewConflict = false;
        void fetchOverview(silent);
      },
      cards: (ov) => ({
        main: [
          renderDescriptionCard(ov, t, draft.description, {
            saving, render, saveDescription, reloadDescription, discardDescription,
          }),
          renderMetricsCard(ov, t, opts),
          renderDatesStatusCard(ov, t, draft.dates, editor, saveProjectStatus),
          renderGoalsCard(ov, t, draft.goals, editor),
          renderMilestonesCard(ov, t, opts),
          renderRisksCard(ov, t, opts, root),
          renderStatusUpdatesCard(ov, t, draft.status, {
            aiNoteDraftEnabled, render, onOpenTask: opts.onOpenTask,
            openStatusComposer, submitStatusUpdate, reloadStatus, resetOverviewAiDraft,
            runOverviewAiDraft: () => runOverviewAiDraft(ov),
          }),
        ],
        rail: [
          renderTeamCard(ov, t, opts, members),
          renderResourcesCard(ov, t, draft.resources, editor, {
            onOpenNote: opts.onOpenNote, noteSearchQuery, availableNotes, searchNotes,
          }),
          renderPortfoliosCard(ov, t, opts),
        ],
      }),
    });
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
        draft = createDrafts(project);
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
