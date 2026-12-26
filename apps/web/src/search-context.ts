import type { ProjectDto } from "@prood/contracts";
import type { ProjectId, WorkspaceId } from "@prood/domain";
import type { I18nInstance } from "./i18n/messages.js";
import type { PersonalSync } from "./workspace/personal-sync.js";

export interface SearchContext {
  personal?: Pick<PersonalSync, "read" | "write">;
  workspaceId: WorkspaceId | null;
  activeProjectId: ProjectId | null;
  projects: ProjectDto[];
  userId?: string | null;
  aiSearchAssistEnabled?: boolean;
  i18n: I18nInstance;
}
