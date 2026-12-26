import { renderAdminSettingsSection } from "./admin-settings-section.js";
import { renderAiSettingsSection } from "./ai-settings-section.js";
import { renderApprovalDelegationsSection } from "./approval-delegations-section.js";
import { alertBanner, el } from "./dom.js";
import { createNavIcon, type NavIconName } from "./nav-icons.js";
import { renderProfileOooSection } from "./profile-ooo-section.js";
import type { SettingsPanelOptions } from "./settings/options.js";
import { renderTemplateSettings } from "./settings/templates.js";
import { renderProjectSettings } from "./settings/project.js";
import { renderLanguageSettings } from "./settings/language.js";
import { renderWorkspaceSettings } from "./settings/workspace.js";

export type { SettingsPanelOptions } from "./settings/options.js";

export function renderSettingsPanel(opts: SettingsPanelOptions): HTMLElement {
  const { t } = opts.i18n;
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
  const { general, actions, lifecycle, projSection, createCustomFields } = renderProjectSettings(opts);

  function layout() {
    const nav = el("nav", {
      cls: "prood-settings-nav",
      attrs: { "aria-label": t("nav.settings") },
    });
    const picker = el("select", {
      cls: "prood-select prood-settings-picker",
      attrs: { "aria-label": t("settings.category") },
      on: { change: () => navigate(picker.value) },
    });
    const body = el("div", { cls: "prood-settings-body" });
    const pages = new Map<string, { button: HTMLButtonElement; panel: HTMLElement }>();
    let currentNavContainer: HTMLElement = nav;
    let currentPickerContainer: HTMLElement = picker;

    // Keep forms mounted across category changes so switching never submits or drops a draft.
    function select(id: string) {
      // Loading the hidden fields page can race with archiving or deleting this project.
      const panel = pages.get(id)?.panel;
      if (id === "fields" && panel && !panel.hasChildNodes() && createCustomFields) {
        panel.appendChild(createCustomFields());
      }
      if (id === "ai" && panel && !panel.hasChildNodes() && createAiSection) {
        panel.appendChild(createAiSection());
      }
      for (const [key, { button, panel }] of pages) {
        panel.hidden = key !== id;
        if (key === id) button.setAttribute("aria-current", "page");
        else button.removeAttribute("aria-current");
      }
      actions.hidden = id !== "general";
      picker.value = id;
    }

    function navigate(id: string) {
      // A long admin page may have scrolled the next category's heading out of view.
      const root = body.closest(".prood-settings-stack");
      if (root && root.getBoundingClientRect().top < 0) root.scrollIntoView();
      select(id);
      opts.onCategoryChange?.(id);
    }

    function page(id: string, title: string, icon: NavIconName, ...sections: HTMLElement[]) {
      const panel = el(
        "section",
        { id: "settings-" + id, cls: "prood-settings-page", attrs: { "aria-label": title } },
        ...sections,
      );
      const button = el(
        "button",
        {
          attrs: { "data-settings-category": id, "aria-controls": panel.id },
          on: {
            click: () => {
              if (button.hasAttribute("aria-current")) return;
              navigate(id);
            },
          },
        },
        createNavIcon(icon),
        el("span", { text: title }),
      );
      pages.set(id, { button, panel });
      currentNavContainer.appendChild(button);
      currentPickerContainer.appendChild(el("option", { val: id, text: title }));
      body.appendChild(panel);
    }

    function scope(
      scopeId: "project" | "personal" | "workspace",
      label: string,
      addPages: () => void,
    ) {
      const headingId = `prood-settings-scope-${scopeId}`;
      const group = el(
        "div",
        {
          cls: "prood-settings-nav-group",
          attrs: {
            role: "group",
            "aria-labelledby": headingId,
            "data-settings-scope": scopeId,
          },
        },
        el("p", { id: headingId, cls: "prood-settings-scope-label", text: label }),
      );
      const optgroup = el("optgroup", { attrs: { label } });
      const prevNav = currentNavContainer;
      const prevPicker = currentPickerContainer;
      currentNavContainer = group;
      currentPickerContainer = optgroup;
      addPages();
      currentNavContainer = prevNav;
      currentPickerContainer = prevPicker;
      if (group.querySelector("button")) {
        nav.appendChild(group);
        picker.appendChild(optgroup);
      }
    }

    scope("project", t("settings.scope.project"), () => {
      page("general", t("settings.general"), "settings", general);
      if (createCustomFields) page("fields", t("settings.customFieldsTitle"), "list");
      page("templates", t("settings.templatesTitle"), "notes", templatesSection);
      page("development", t("settings.development"), "dev-flow", wsSection, projSection);
      if (lifecycle) page("actions", t("settings.actions"), "portfolios", lifecycle);
    });
    scope("personal", t("settings.scope.personal"), () => {
      page(
        "profile",
        t("settings.profileNav"),
        "calendar",
        profileOooSection,
        ...(languageSection ? [languageSection] : []),
      );
      if (delegationsSection) page("approvals", t("settings.approvalsNav"), "audit", delegationsSection);
    });
    scope("workspace", t("settings.scope.workspace"), () => {
      if (createAiSection) page("ai", t("settings.aiNav"), "automation");
      if (adminSection) page("admin", t("settings.management"), "invite", adminSection);
    });
    select(opts.category && pages.has(opts.category) ? opts.category : "general");

    return el(
      "section",
      { cls: "prood-settings-stack", attrs: { "aria-label": t("nav.settings") } },
      el(
        "header",
        { cls: "prood-settings-header" },
        el(
          "div",
          {},
          el("h1", { cls: "prood-view-title", text: t("nav.settings") }),
          el("p", { cls: "prood-count", text: t("settings.subtitle") }),
        ),
        actions,
      ),
      alertBanner(opts.workspaceError),
      alertBanner(opts.projectError, opts.projectNotice),
      el("div", { cls: "prood-settings-layout" }, nav, picker, body),
    );
  }

  return layout();
}
