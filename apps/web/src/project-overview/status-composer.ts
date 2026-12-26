import type { PlanningResponse, ProjectOverviewDto } from "@prood/contracts";
import type { ProjectId } from "@prood/domain";
import { apiRequest } from "../api.js";
import type { StatusDraft } from "./drafts.js";
import type { Translate } from "./shared.js";

export function createStatusComposer(options: {
  projectId: ProjectId;
  draft: StatusDraft;
  overview: () => ProjectOverviewDto | null;
  t: Translate;
  render: () => void;
  refresh: () => void;
  resetOverviewAiDraft: () => void;
}) {
  const { projectId, draft, t, render, resetOverviewAiDraft } = options;
  let destroyed = false;
  let requestSeq = 0;

  function openStatusComposer() {
    return loadStatus(false);
  }

  function reloadStatus() {
    return loadStatus(true);
  }

  async function loadStatus(keepText: boolean): Promise<void> {
    if (destroyed || draft.saving) return;
    const seq = ++requestSeq;
    if (!keepText) {
      draft.open = true;
      draft.loading = true;
      draft.error = "";
      draft.conflict = false;
      draft.notice = "";
      resetOverviewAiDraft();
      render();
    }
    const res = await apiRequest<PlanningResponse>(
      `/api/v1/projects/${projectId}/planning`,
    );
    if (destroyed || seq !== requestSeq) return;
    draft.loading = false;
    if (!res.ok || !res.data.editor) {
      draft.error = t("overview.loadError");
      render();
      return;
    }
    const ed = res.data.editor;
    draft.revision = ed.reportRevision;
    const highlights = ed.draft?.highlights?.map(({ taskId, section }) => ({ taskId, section }));
    draft.highlights = highlights?.length ? highlights : undefined;
    if (keepText) {
      draft.conflict = false;
      draft.error = "";
    } else if (ed.draft) {
      draft.health = ed.draft.health;
      draft.progress = ed.draft.progress;
      draft.concerns = ed.draft.concerns;
      draft.next = ed.draft.next;
    } else {
      draft.health = options.overview()?.statusSummary.projectStatus ?? "on_track";
      draft.progress = "";
      draft.concerns = "";
      draft.next = "";
    }
    render();
  }

  async function submitStatusUpdate(action: "draft" | "publish"): Promise<void> {
    if (destroyed || draft.saving || draft.loading) return;
    if (action === "publish" && draft.progress.trim().length === 0) {
      draft.error = t("overview.updateSummaryRequired");
      render();
      return;
    }
    const seq = ++requestSeq;
    const submittedHealth = draft.health;
    const submittedProgress = draft.progress;
    const submittedConcerns = draft.concerns;
    const submittedNext = draft.next;
    draft.saving = true;
    draft.error = "";
    draft.conflict = false;
    draft.notice = "";
    resetOverviewAiDraft();
    render();
    const res = await apiRequest<PlanningResponse>(
      `/api/v1/projects/${projectId}/planning`,
      "PUT",
      {
        action,
        revision: draft.revision,
        health: submittedHealth,
        progress: submittedProgress,
        concerns: submittedConcerns,
        next: submittedNext,
        ...(draft.highlights && draft.highlights.length > 0
          ? { highlights: draft.highlights }
          : {}),
      },
    );
    if (destroyed || seq !== requestSeq) return;
    draft.saving = false;
    if (!res.ok) {
      if (res.status === 409) {
        draft.conflict = true;
        draft.error = "";
      } else {
        draft.error = t("overview.saveError");
      }
      render();
      return;
    }
    draft.notice =
      action === "publish"
        ? t("overview.updatePublishedNotice")
        : t("overview.updateDraftSavedNotice");
    if (res.data.editor) {
      draft.revision = res.data.editor.reportRevision;
    }
    if (action === "publish") {
      const unchanged =
        draft.health === submittedHealth &&
        draft.progress === submittedProgress &&
        draft.concerns === submittedConcerns &&
        draft.next === submittedNext;
      if (unchanged) {
        draft.open = false;
        draft.progress = "";
        draft.concerns = "";
        draft.next = "";
        draft.highlights = undefined;
        resetOverviewAiDraft();
      }
    }
    render();
    options.refresh();
  }

  return {
    openStatusComposer, reloadStatus, submitStatusUpdate,
    destroy() { destroyed = true; },
  };
}
