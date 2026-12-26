import type {
  ListNotesResponse, NoteSummaryDto, ProjectDto, ProjectMemberListResponse,
  ProjectOverviewDto, ProjectOverviewResponse,
} from "@prood/contracts";
import {
  MAX_PROJECT_DESCRIPTION_LENGTH, type ProjectHealthStatus, type ProjectId, type WorkspaceId,
} from "@prood/domain";
import { apiRequest, updateProject } from "../api.js";
import { loadProjectMembersSnapshotCached } from "../task-api.js";
import { type OverviewPatch, type Translate, toResourceInputs } from "./shared.js";
import type { createDrafts } from "./drafts.js";

// Each project/workspace context owns its requests and drafts, even when returning to the same ID.
export function createOverviewData(options: {
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  draft: ReturnType<typeof createDrafts>;
  t: Translate;
  render: () => void;
  onProjectUpdated: (project: ProjectDto) => void;
}) {
  const { workspaceId, projectId, draft, t, render, onProjectUpdated } = options;
  let destroyed = false;
  let descriptionGen = 0;
  // A successful write invalidates reads started before the write completed.
  let loadGen = 0;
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

  function loadNotes(query: string) {
    const suffix = query ? `?q=${encodeURIComponent(query)}&limit=50` : "";
    return apiRequest<ListNotesResponse>(`/api/v1/workspaces/${workspaceId}/notes${suffix}`);
  }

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
    if (destroyed) return;
    const gen = ++loadGen;
    if (!silent && !overview) {
      loading = true;
      loadError = "";
      render();
    }
    const capturedNoteSearchGen = noteSearchGen;
    const capturedNoteQuery = noteSearchQuery.trim();
    const [ovRes, memSnap, notesRes] = await Promise.all([
      apiRequest<ProjectOverviewResponse>(
        `/api/v1/projects/${projectId}/overview`,
      ),
      loadProjectMembersSnapshotCached(projectId).catch(() => null),
      loadNotes(capturedNoteQuery).catch(() => null),
    ]);
    if (destroyed || gen !== loadGen) {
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
    if (destroyed || !overview || !overview.canManage || saving) return false;
    const savedDates =
      patch.startDate !== undefined || patch.dueDate !== undefined;
    saving = true;
    saveError = "";
    overviewConflict = false;
    render();
    const res = await apiRequest<ProjectOverviewResponse>(
      `/api/v1/projects/${projectId}/overview`,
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
    if (destroyed) {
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
    loadGen++;
    descriptionGen++;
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
    if (destroyed || !overview || !overview.canManage || saving) return;
    const submittedDraft = draft.description.text.slice(0, MAX_PROJECT_DESCRIPTION_LENGTH);
    saving = true;
    draft.description.error = "";
    render();
    const res = await updateProject(projectId, {
      expectedVersion: draft.description.baseVersion,
      description: submittedDraft,
    });
    if (destroyed) {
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
    loadGen++;
    descriptionGen++;
    const project = res.data.project;
    draft.description.baseVersion = project.version;
    if (draft.description.text.slice(0, MAX_PROJECT_DESCRIPTION_LENGTH) === submittedDraft) {
      draft.description.editing = false;
      draft.description.conflict = false;
      draft.description.text = project.description;
    } else {
      draft.description.conflict = true;
    }
    if (overview) {
      overview = {
        ...overview,
        description: project.description,
        projectVersion: project.version,
      };
    }
    onProjectUpdated(project);
    render();
  }

  async function saveProjectStatus(nextStatus: ProjectHealthStatus | null): Promise<void> {
    if (destroyed || !overview || !overview.canManage || saving) return;
    saving = true;
    saveError = "";
    render();
    const res = await updateProject(projectId, {
      expectedVersion: overview.projectVersion,
      projectStatus: nextStatus,
    });
    if (destroyed) {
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
    loadGen++;
    descriptionGen++;
    const project = res.data.project;
    if (overview) {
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
    onProjectUpdated(project);
    render();
  }

  function reloadDescription(): void {
    const gen = ++descriptionGen;
    if (destroyed) return;
    void apiRequest<ProjectOverviewResponse>(
      `/api/v1/projects/${projectId}/overview`,
    ).then((res) => {
      if (destroyed || gen !== descriptionGen || !res.ok) return;
      const next = res.data.overview;
      if (overview && (next.projectVersion < overview.projectVersion || next.revision < overview.revision)) return;
      loadGen++;
      overview = next;
      draft.description.baseVersion = res.data.overview.projectVersion;
      draft.description.conflict = false;
      draft.description.error = "";
      render();
    });
  }

  function discardDescription(): void {
    descriptionGen++;
    draft.description.editing = false;
    draft.description.conflict = false;
    draft.description.text = overview?.description ?? "";
    draft.description.baseVersion = overview?.projectVersion ?? draft.description.baseVersion;
    render();
  }

  function searchNotes(value: string): void {
    if (destroyed) return;
    noteSearchQuery = value;
    if (noteSearchTimer) clearTimeout(noteSearchTimer);
    const query = noteSearchQuery.trim();
    const searchGen = ++noteSearchGen;
    noteSearchTimer = setTimeout(() => {
      void loadNotes(query)
        .then((res) => {
          if (
            destroyed ||
            searchGen !== noteSearchGen ||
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

  return {
    get overview() { return overview; },
    snapshot: () => ({
      overview, members, availableNotes, noteSearchQuery, loading, loadError,
      saving, saveError, overviewConflict,
    }),
    fetchOverview, searchNotes, saveOverviewContent, saveDescription,
    reloadDescription, discardDescription, saveProjectStatus,
    retry(silent: boolean) {
      if (silent) overviewConflict = false;
      void fetchOverview(silent);
    },
    destroy() {
      destroyed = true;
      clearTimeout(noteSearchTimer);
    },
  };
}
