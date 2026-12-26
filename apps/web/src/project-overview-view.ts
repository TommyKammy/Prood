import type { ProjectDto } from "@prood/contracts";
import {
  type NoteId,
  type PortfolioId,
  type ProjectId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import { createStatusAi } from "./project-overview/status-ai.js";
import { createStatusComposer } from "./project-overview/status-composer.js";
import type { TaskFilterState } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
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
  let draft = createDrafts(project.version);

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

  function createStatus(dataSource: typeof data) {
    const ai = createStatusAi({
      workspaceId, project: () => project, enabled: () => aiNoteDraftEnabled,
      i18n: () => i18n, draft: draft.status, t, render,
    });
    const composer = createStatusComposer({
      projectId: project.id, draft: draft.status, t, render,
      overview: () => dataSource.overview,
      refresh: () => void dataSource.fetchOverview(true),
      resetOverviewAiDraft: ai.resetOverviewAiDraft,
    });
    return {
      ai, composer,
      destroy() {
        composer.destroy();
        ai.destroy();
      },
    };
  }
  let status = createStatus(data);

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
            openStatusComposer: status.composer.openStatusComposer,
            submitStatusUpdate: status.composer.submitStatusUpdate,
            reloadStatus: status.composer.reloadStatus,
            resetOverviewAiDraft: status.ai.resetOverviewAiDraft,
            runOverviewAiDraft: () => status.ai.runOverviewAiDraft(ov),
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
        status.destroy();
        data.destroy();
        draft = createDrafts(project.version);
        data = createData();
        status = createStatus(data);
        void data.fetchOverview(false);
      } else if (changedAi) {
        if (!nextAiEnabled) {
          status.ai.resetOverviewAiDraft();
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
      status.destroy();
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
