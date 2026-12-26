import type { ProjectHealthStatus, TaskPublicId } from "@prood/domain";

export class DescriptionDraft {
  editing = false;
  text = "";
  constructor(public baseVersion: number) {}
  conflict = false;
  error = "";
}

export class DatesDraft {
  startDate = "";
  dueDate = "";
  dirty = false;
  error = "";
}

export class GoalsDraft {
  goalTitle = "";
  goalDetail = "";
  criterionText = "";
  criterionTarget = "";
}

export class StatusDraft {
  open = false;
  loading = false;
  revision = 0;
  health: ProjectHealthStatus = "on_track";
  progress = "";
  concerns = "";
  next = "";
  highlights:
    | Array<{ taskId: TaskPublicId; section: "progress" | "concerns" | "next" }>
    | undefined = undefined;
  error = "";
  conflict = false;
  notice = "";
  saving = false;
  aiDraftLoading = false;
  aiDraftError = "";
  aiDraftBody = "";
  aiDraftEvidence: Array<{ id: TaskPublicId; issueKey: string | null; title: string }> = [];
  aiDraftEvidenceFailed = false;
}

export class ResourcesDraft {
  linkTitle = "";
  linkUrl = "";
  linkError = "";
  selectedNoteId = "";
}

export function createDrafts(version: number) {
  return {
    description: new DescriptionDraft(version),
    dates: new DatesDraft(),
    goals: new GoalsDraft(),
    resources: new ResourcesDraft(),
    status: new StatusDraft(),
  };
}
