import { renderAdminSettingsSection } from "./admin-settings-section.js";
import { renderAiSettingsSection } from "./ai-settings-section.js";
import { renderApprovalDelegationsSection } from "./approval-delegations-section.js";
import { renderSettingsLayout } from "./settings/layout.js";
import { renderProfileOooSection } from "./profile-ooo-section.js";
import type { SettingsPanelOptions } from "./settings/options.js";
import { renderTemplateSettings } from "./settings/templates.js";
import { renderProjectSettings } from "./settings/project.js";
import { renderLanguageSettings } from "./settings/language.js";
import { renderWorkspaceSettings } from "./settings/workspace.js";

import { renderBusinessApps } from "./settings/business-apps.js";

export type { SettingsPanelOptions } from "./settings/options.js";

export function renderSettingsPanel(opts: SettingsPanelOptions): HTMLElement {
  const adminSection = opts.workspaceId
    ? renderAdminSettingsSection({
        userId: opts.userId,
        workspaceId: opts.workspaceId,
        workspaceRole: opts.workspaceRole,
        project: opts.project,
        isInstanceAdmin: opts.isInstanceAdmin === true,
        i18n: opts.i18n,
        onRefreshSession: opts.onRefreshSession,
        onReloadWorkspace: opts.onReloadWorkspace,
        manageStatuses: opts.manageStatuses,
      })
    : null;
  const createAiSection = opts.workspaceId
    ? () =>
        renderAiSettingsSection({
          ...(opts.userId ? { userId: opts.userId } : {}),
          workspaceId: opts.workspaceId!,
          workspaceRole: opts.workspaceRole,
          i18n: opts.i18n,
          onAvailabilityChanged: opts.onAiAvailabilityChanged,
        })
    : null;
  const delegationsSection = opts.workspaceId
    ? renderApprovalDelegationsSection({
        userId: opts.userId,
        workspaceId: opts.workspaceId,
        i18n: opts.i18n,
      })
    : null;
  const profileOooSection = renderProfileOooSection({
    userId: opts.userId,
    workspaceId: opts.workspaceId,
    i18n: opts.i18n,
    onRefreshSession: opts.onRefreshSession,
  });

  const languageSection = renderLanguageSettings(opts);
  const wsSection = renderWorkspaceSettings(opts);
  const templatesSection = renderTemplateSettings(opts);
  return renderSettingsLayout(opts, {
    ...renderProjectSettings(opts),
    wsSection,
    templatesSection,
    profileOooSection,
    languageSection,
    delegationsSection,
    createAiSection,
    createBusinessApps: opts.workspaceId && opts.workspaceRole === "admin"
      ? () => renderBusinessApps(opts.workspaceId!, opts.userId, opts.i18n, opts.projects) : null,
    adminSection,
  });
}
