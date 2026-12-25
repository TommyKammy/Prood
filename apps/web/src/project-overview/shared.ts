import type {
  ProjectOverviewCriterionDto,
  ProjectOverviewGoalDto,
  ProjectOverviewDto,
  ProjectOverviewResourceInput,
} from "@prood/contracts";
import type { ProjectHealthStatus } from "@prood/domain";
import type { MessageKey } from "../i18n/messages.js";

export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export interface OverviewEditor {
  saving: boolean;
  render: () => void;
  saveOverviewContent: (patch: OverviewPatch, onSaved?: () => void) => Promise<boolean>;
}

export interface OverviewPatch {
  startDate?: string | null;
  dueDate?: string | null;
  goals?: ProjectOverviewGoalDto[];
  successCriteria?: ProjectOverviewCriterionDto[];
  resources?: ProjectOverviewResourceInput[];
}

export function makeItemId(prefix: string): string {
  const rand =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().replace(/-/g, "").slice(0, 12)
      : Math.random().toString(36).slice(2, 14);
  return `${prefix}_${rand}`;
}

export function statusLabelKey(status: ProjectHealthStatus): MessageKey {
  return `overview.status.${status}` as MessageKey;
}

export function toResourceInputs(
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
