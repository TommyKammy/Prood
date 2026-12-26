import type { ProjectDto, ProjectOverviewDto } from "@prood/contracts";
import type { TaskPublicId, WorkspaceId } from "@prood/domain";
import { generateAiNoteDraft } from "../ai-api.js";
import { listProjectTasks } from "../api.js";
import { translateApiError, type I18nInstance } from "../i18n/messages.js";
import type { StatusDraft } from "./drafts.js";
import type { Translate } from "./shared.js";

export function createStatusAi(options: {
  workspaceId: WorkspaceId;
  project: () => Pick<ProjectDto, "id" | "name">;
  enabled: () => boolean;
  i18n: () => I18nInstance;
  draft: StatusDraft;
  t: Translate;
  render: () => void;
}) {
  const { draft, render, t } = options;
  let destroyed = false;
  let aiDraftSeq = 0;

  function resetOverviewAiDraft(): void {
    aiDraftSeq += 1;
    draft.aiDraftLoading = false;
    draft.aiDraftError = "";
    draft.aiDraftBody = "";
    draft.aiDraftEvidence = [];
    draft.aiDraftEvidenceFailed = false;
  }

  async function runOverviewAiDraft(ov: Pick<ProjectOverviewDto, "risks" | "milestones">): Promise<void> {
    if (draft.aiDraftLoading || !options.enabled() || destroyed) return;
    const project = options.project();
    const targetProjectId = project.id;

    const seq = ++aiDraftSeq;
    draft.aiDraftLoading = true;
    draft.aiDraftError = "";
    draft.aiDraftBody = "";
    draft.aiDraftEvidence = [];
    draft.aiDraftEvidenceFailed = false;
    render();

    const tasksRes = await listProjectTasks(targetProjectId);
    if (destroyed || seq !== aiDraftSeq || !options.enabled()) return;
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

    const isJa = options.i18n().getLocale().toLowerCase().startsWith("ja");
    const prompt = isJa
      ? `プロジェクト「${project.name}」の週次ステータス更新の下書きを作成してください。以下の3見出しのみを使って簡潔に記載してください: 「進捗:」「懸念:」「次の一手:」。`
      : `Draft a concise weekly status update for project "${project.name}". Use only these three section headings: "Progress:", "Concerns:", and "Next Steps:".`;

    const res = await generateAiNoteDraft(options.workspaceId, {
      projectId: targetProjectId,
      title: t("ai.overview.draftTitle", { project: project.name }),
      prompt,
      ...(evidence.length > 0 ? { sourceTaskIds: evidence.map((e) => e.id) } : {}),
      saveAsNewNote: false,
    });
    if (destroyed || seq !== aiDraftSeq || !options.enabled()) return;
    draft.aiDraftLoading = false;
    if (!res.ok) {
      draft.aiDraftError = translateApiError(options.i18n(), res.messageKey);
      render();
      return;
    }
    const content = res.data.proposal.content;
    draft.aiDraftBody = typeof content.body === "string" ? content.body : "";
    draft.aiDraftEvidence = evidence;
    draft.aiDraftEvidenceFailed = evidenceFetchFailed;
    render();
  }

  return {
    runOverviewAiDraft, resetOverviewAiDraft,
    destroy() {
      destroyed = true;
      resetOverviewAiDraft();
    },
  };
}
