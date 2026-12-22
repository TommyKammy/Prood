import type {
  ProjectDto,
  ProjectTemplateDto,
  TaskTemplateDto,
} from "@prood/contracts";
import type {
  ProjectId,
  ProjectTemplateId,
  ProjectTemplateVisibility,
  TaskPublicId,
  TaskTemplateId,
  WorkspaceId,
} from "@prood/domain";
import {
  applyTaskTemplate,
  createProjectTemplate,
  createTaskTemplate,
  deleteProjectTemplate,
  deleteTaskTemplate,
  listProjectTemplates,
  listTaskTemplates,
} from "../api.js";
import type { I18nInstance } from "../i18n/messages.js";
import type { ShellView } from "../shell-views.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";
import { translateApiError } from "./runtime-context.js";

export interface TemplatesControllerDeps {
  guard: WorkspaceGenerationGuard;
  getI18n: () => I18nInstance;
  ensureMountNodes: () => HTMLElement | null;
  getActiveWorkspaceId: () => WorkspaceId | null;
  getActiveProjectId: () => ProjectId | null;
  getActiveView: () => ShellView;
  getProjects: () => ProjectDto[];
  getNewProjectOpen: () => boolean;
  getNewProjectTemplateId: () => ProjectTemplateId | "";
  clearNewProjectTemplateDraft: () => void;
  clearFeedback: () => void;
  setTaskCreateError: (error: string) => void;
  setTaskCreateNotice: (notice: string) => void;
  setHighlightedTaskId: (taskId: TaskPublicId | null) => void;
  loadProjectData: (projectId: ProjectId) => Promise<void>;
  refreshSidebar: () => void;
  render: () => void;
}

/**
 * Owns task and project template catalog loading, application, creation,
 * deletion, and settings form drafts.
 */
export class TemplatesController {
  taskTemplates: TaskTemplateDto[] = [];
  projectTemplates: ProjectTemplateDto[] = [];
  selectedTaskTemplateId: TaskTemplateId | "" = "";
  applyingTaskTemplate = false;
  savingTemplate = false;
  templateNotice = "";
  templateError = "";
  taskTemplateNameDraft = "";
  taskTemplateTitleDraft = "";
  projectTemplateNameDraft = "";
  projectTemplateVisibilityDraft: ProjectTemplateVisibility = "workspace";
  projectTemplateChangeNoteDraft = "";

  private readonly deps: TemplatesControllerDeps;

  constructor(deps: TemplatesControllerDeps) {
    this.deps = deps;
  }

  clearFeedback(): void {
    this.templateError = "";
    this.templateNotice = "";
  }

  clearPendingMutations(): void {
    this.applyingTaskTemplate = false;
    this.savingTemplate = false;
  }

  clearDraftsOnAuthorityChange(): void {
    this.clearPendingMutations();
    this.taskTemplateNameDraft = "";
    this.taskTemplateTitleDraft = "";
    this.projectTemplateNameDraft = "";
    this.projectTemplateVisibilityDraft = "workspace";
    this.projectTemplateChangeNoteDraft = "";
    this.selectedTaskTemplateId = "";
    this.templateNotice = "";
    this.templateError = "";
  }

  clearWorkspaceData(): void {
    this.taskTemplates = [];
    this.projectTemplates = [];
    this.selectedTaskTemplateId = "";
    this.taskTemplateNameDraft = "";
    this.taskTemplateTitleDraft = "";
    this.projectTemplateNameDraft = "";
  }

  async refreshTemplates(
    workspaceId: WorkspaceId,
    projectId: ProjectId | null,
  ): Promise<void> {
    const d = this.deps;
    const token = d.guard.begin("templatesLoad", "workspace");
    const [taskRes, projectRes] = await Promise.all([
      listTaskTemplates(workspaceId, projectId ?? undefined),
      listProjectTemplates(workspaceId),
    ]);
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId ||
      (projectId !== null && d.getActiveProjectId() !== projectId)
    ) {
      return;
    }
    // The closed composer reads current templates on demand. A background
    // response should never replace unrelated task rows or an open cell editor.
    const composerOpen =
      d.getActiveView() === "list" &&
      d.ensureMountNodes()?.querySelector("[data-create-task-form]");
    if (taskRes.ok && Array.isArray(taskRes.data?.templates)) {
      this.taskTemplates = taskRes.data.templates;
      if (
        this.selectedTaskTemplateId &&
        !this.taskTemplates.some((t) => t.id === this.selectedTaskTemplateId)
      ) {
        this.selectedTaskTemplateId = "";
      }
    }
    if (projectRes.ok && Array.isArray(projectRes.data?.templates)) {
      this.projectTemplates = projectRes.data.templates;
      const newProjectTemplateId = d.getNewProjectTemplateId();
      if (
        newProjectTemplateId &&
        !this.projectTemplates.some((t) => t.id === newProjectTemplateId)
      ) {
        d.clearNewProjectTemplateDraft();
      }
    }
    if (d.getActiveView() === "settings" || (composerOpen && taskRes.ok)) {
      d.render();
    } else if (d.getNewProjectOpen() && projectRes.ok) {
      d.refreshSidebar();
    }
  }

  async handleApplyTaskTemplate(templateId: TaskTemplateId): Promise<void> {
    const d = this.deps;
    const project = d
      .getProjects()
      .find((p) => p.id === d.getActiveProjectId());
    const workspaceId = d.getActiveWorkspaceId();
    if (!project || !workspaceId || this.applyingTaskTemplate) return;
    const token = d.guard.begin("applyTaskTemplate", "authority");
    this.applyingTaskTemplate = true;
    d.clearFeedback();
    d.render();

    const res = await applyTaskTemplate(project.id, templateId, {});
    if (!d.guard.isCurrent(token) || d.getActiveProjectId() !== project.id) {
      return;
    }
    this.applyingTaskTemplate = false;
    if (!res.ok) {
      d.setTaskCreateError(translateApiError(d.getI18n(), res.messageKey));
      d.render();
      return;
    }
    d.setTaskCreateNotice(d.getI18n().t("tasks.templateApplied"));
    d.setHighlightedTaskId(res.data.task.id);
    await d.loadProjectData(project.id);
  }

  async handleCreateTaskTemplate(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (!workspaceId || this.savingTemplate) return;
    const name = this.taskTemplateNameDraft.trim();
    const title = this.taskTemplateTitleDraft.trim();
    if (!name || !title) {
      this.templateError = d.getI18n().t("error.validation");
      d.render();
      return;
    }
    const token = d.guard.begin("templateMutation", "workspaceAuthority");
    d.guard.bumpOp("templatesLoad");
    this.savingTemplate = true;
    d.clearFeedback();
    d.render();

    const activeProjectId = d.getActiveProjectId();
    const res = await createTaskTemplate(workspaceId, {
      name,
      ...(activeProjectId ? { projectId: activeProjectId } : {}),
      payload: {
        title,
        description: "",
        taskKind: "task",
        progress: 0,
        statusCategory: null,
        startOffsetDays: null,
        dueOffsetDays: null,
        subtasks: [],
      },
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    this.savingTemplate = false;
    if (!res.ok) {
      this.templateError = translateApiError(d.getI18n(), res.messageKey);
      d.render();
      return;
    }
    this.taskTemplateNameDraft = "";
    this.taskTemplateTitleDraft = "";
    this.templateNotice = d.getI18n().t("settings.taskTemplateSaved");
    await this.refreshTemplates(workspaceId, d.getActiveProjectId());
  }

  async handleDeleteTaskTemplate(
    templateId: TaskTemplateId,
    expectedVersion: number,
  ): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (!workspaceId || this.savingTemplate) return;
    const token = d.guard.begin("templateMutation", "workspaceAuthority");
    d.guard.bumpOp("templatesLoad");
    this.savingTemplate = true;
    d.clearFeedback();
    d.render();

    const res = await deleteTaskTemplate(templateId, expectedVersion);
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    this.savingTemplate = false;
    if (!res.ok) {
      this.templateError = translateApiError(d.getI18n(), res.messageKey);
      d.render();
      return;
    }
    d.guard.bumpOp("templatesLoad");
    this.taskTemplates = this.taskTemplates.filter((t) => t.id !== templateId);
    if (this.selectedTaskTemplateId === templateId) {
      this.selectedTaskTemplateId = "";
    }
    this.templateNotice = d.getI18n().t("settings.taskTemplateDeleted");
    d.render();
  }

  async handleCreateProjectTemplateFromActive(): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    const project = d
      .getProjects()
      .find((p) => p.id === d.getActiveProjectId());
    if (!workspaceId || !project || this.savingTemplate) return;
    const name = this.projectTemplateNameDraft.trim();
    if (!name) {
      this.templateError = d.getI18n().t("error.validation");
      d.render();
      return;
    }
    const token = d.guard.begin("templateMutation", "workspaceAuthority");
    d.guard.bumpOp("templatesLoad");
    this.savingTemplate = true;
    d.clearFeedback();
    d.render();

    const changeNote = this.projectTemplateChangeNoteDraft.trim();
    const res = await createProjectTemplate(workspaceId, {
      name,
      visibility: this.projectTemplateVisibilityDraft,
      sourceProjectId: project.id,
      includeTasks: true,
      ...(changeNote ? { changeNote } : {}),
    });
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    this.savingTemplate = false;
    if (!res.ok) {
      this.templateError = translateApiError(d.getI18n(), res.messageKey);
      d.render();
      return;
    }
    this.projectTemplateNameDraft = "";
    this.projectTemplateVisibilityDraft = "workspace";
    this.projectTemplateChangeNoteDraft = "";
    this.templateNotice = d.getI18n().t("settings.projectTemplateSaved");
    await this.refreshTemplates(workspaceId, d.getActiveProjectId());
  }

  async handleDeleteProjectTemplate(
    templateId: ProjectTemplateId,
    expectedVersion: number,
  ): Promise<void> {
    const d = this.deps;
    const workspaceId = d.getActiveWorkspaceId();
    if (!workspaceId || this.savingTemplate) return;
    const token = d.guard.begin("templateMutation", "workspaceAuthority");
    d.guard.bumpOp("templatesLoad");
    this.savingTemplate = true;
    d.clearFeedback();
    d.render();

    const res = await deleteProjectTemplate(templateId, expectedVersion);
    if (
      !d.guard.isCurrent(token) ||
      d.getActiveWorkspaceId() !== workspaceId
    ) {
      return;
    }
    this.savingTemplate = false;
    if (!res.ok) {
      this.templateError = translateApiError(d.getI18n(), res.messageKey);
      d.render();
      return;
    }
    d.guard.bumpOp("templatesLoad");
    this.projectTemplates = this.projectTemplates.filter(
      (t) => t.id !== templateId,
    );
    if (d.getNewProjectTemplateId() === templateId) {
      d.clearNewProjectTemplateDraft();
    }
    this.templateNotice = d.getI18n().t("settings.projectTemplateDeleted");
    d.render();
  }
}
