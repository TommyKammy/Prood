import type { ProjectMemberDto } from "@prood/contracts";
import type { ProjectId } from "@prood/domain";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";

export type Translate = (key: MessageKey, params?: Record<string, string | number>) => string;

export interface MessageContext {
  readonly projectId: ProjectId;
  readonly i18n: I18nInstance;
  t: Translate;
  canWrite: () => boolean;
  getMembers: () => ProjectMemberDto[];
  buildMarkdownBox: (body: string) => HTMLElement;
  feedback: {
    clear: () => void;
    error: (text: string) => void;
    notice: (text: string) => void;
  };
}

export function formatDateTime(i18n: I18nInstance, iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16).replace("T", " ");
  try {
    return new Intl.DateTimeFormat(i18n.getLocale(), {
      dateStyle: "medium",
      timeStyle: "short",
    }).format(d);
  } catch {
    return iso.slice(0, 16).replace("T", " ");
  }
}

export function summarizePlainText(markdown: string): string {
  return markdown
    .replace(/[#>*_`~[\]]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}
