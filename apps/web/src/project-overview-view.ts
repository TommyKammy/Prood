import type {
  PlanningResponse,
  ProjectDto,
  ProjectOverviewDto,
} from "@prood/contracts";
import {
  type NoteId,
  type PortfolioId,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { generateAiNoteDraft } from "./ai-api.js";
import { apiRequest, listProjectTasks, type TaskFilterState } from "./api.js";
import { el } from "./dom.js";
import { translateApiError, type I18nInstance, type MessageKey } from "./i18n/messages.js";
import { invalidateProjectMembersCache } from "./task-api.js";
import { createOverviewData } from "./project-overview/data.js";
import { createDrafts } from "./project-overview/drafts.js";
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

export function renderProjectOverviewView(
  opts: ProjectOverviewViewOptions,
): ProjectOverviewViewController {
  let workspaceId = opts.workspaceId;
  let project = opts.project;
  let aiNoteDraftEnabled = Boolean(opts.aiNoteDraftEnabled);
  let i18n = opts.i18n;
  let renderedLocale = i18n.getLocale();
  let destroyed = false;
  let contextGen = 0;
  let draft = createDrafts(project.version);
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

  function createData() {
    return createOverviewData({
      workspaceId, projectId: project.id, draft, t, render,
      onProjectUpdated(updated) {
        project = updated;
        opts.onProjectUpdated();
      },
    });
  }
  let data = createData();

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
      draft.status.health = data.overview?.statusSummary.projectStatus ?? "on_track";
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
    void data.fetchOverview(true);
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
    const {
      overview, members, availableNotes, noteSearchQuery, loading, loadError,
      saving, saveError, overviewConflict,
    } = data.snapshot();
    const { saveDescription, reloadDescription, discardDescription, saveProjectStatus, searchNotes } = data;
    const editor = { saving, render, saveOverviewContent: data.saveOverviewContent };
    renderOverview(root, {
      projectId: project.id, t, overview, loading, loadError, saveError, overviewConflict,
      retry: data.retry,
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
    void data.fetchOverview(true);
  };
  const onAdminRefresh = () => {
    invalidateProjectMembersCache(project.id);
    void data.fetchOverview(true);
  };

  if (typeof window !== "undefined") {
    window.addEventListener("prood:overview-refresh", onOverviewRefresh);
  }
  if (typeof document !== "undefined") {
    document.addEventListener("prood:admin-refresh", onAdminRefresh);
  }

  void data.fetchOverview(false);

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
        data.destroy();
        draft = createDrafts(project.version);
        data = createData();
        void data.fetchOverview(false);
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
      void data.fetchOverview(true);
    },
    destroy() {
      destroyed = true;
      data.destroy();
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:overview-refresh", onOverviewRefresh);
      }
      if (typeof document !== "undefined") {
        document.removeEventListener("prood:admin-refresh", onAdminRefresh);
      }
    },
  };
}
