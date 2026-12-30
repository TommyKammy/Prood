import { holdRender } from "../render-session.js";
import { alertBanner, el } from "../dom.js";
import { createNavIcon, type NavIconName } from "../nav-icons.js";
import type { SettingsPanelOptions } from "./options.js";

type LayoutOptions = Pick<SettingsPanelOptions,
  "workspaceId" | "userId" | "category" | "onCategoryChange" | "i18n" | "workspaceError" | "projectError" | "projectNotice"> & Partial<Pick<SettingsPanelOptions, "project">>;

interface SettingsSections {
  general: HTMLElement;
  actions: HTMLElement;
  lifecycle: HTMLElement | null;
  projSection: HTMLElement;
  createCustomFields: (() => HTMLElement) | undefined;
  wsSection: HTMLElement;
  templatesSection: HTMLElement;
  profileOooSection: HTMLElement;
  languageSection: HTMLElement | null;
  delegationsSection: HTMLElement | null;
  createBusinessApps: (() => HTMLElement) | null;
  createAiSection: (() => HTMLElement) | null;
  adminSection: HTMLElement | null;
}

export function renderSettingsLayout(opts: LayoutOptions, sections: SettingsSections): HTMLElement {
  const { t } = opts.i18n;
  const {
    general, actions, lifecycle, projSection, createCustomFields, wsSection,
    templatesSection, profileOooSection, languageSection, delegationsSection,
    createAiSection, createBusinessApps, adminSection,
  } = sections;
  const nav = el("nav", {
    cls: "prood-settings-nav",
    attrs: { "aria-label": t("nav.settings") },
  });
  nav.dataset.settingsWorkspace = opts.workspaceId ?? "";
  nav.dataset.settingsProject = opts.project?.id ?? "";
  nav.dataset.settingsUser = opts.userId ?? "";
  nav.addEventListener("pointerdown", (event) => {
    if (event.button === 0 && (event.target as Element).closest("[data-settings-category]"))
      holdRender(nav, "press");
  });
  const picker = el("select", {
    cls: "prood-select prood-settings-picker",
    attrs: { "aria-label": t("settings.category") },
    on: { change: () => navigate(picker.value) },
  });
  const body = el("div", { cls: "prood-settings-body" });
  const pages = new Map<string, {
    button: HTMLButtonElement;
    panel: HTMLElement;
    mount?: () => HTMLElement;
  }>();

  // Keep mounted forms alive across category changes, including the two
  // pages whose first render starts a request.
  function select(id: string) {
    const selected = pages.get(id);
    if (!selected) return;
    if (selected.mount) {
      selected.panel.appendChild(selected.mount());
      delete selected.mount;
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
    if (!pages.has(id) || pages.get(id)?.button.hasAttribute("aria-current")) return;
    // A long admin page may have scrolled the next category's heading out of view.
    const root = body.closest(".prood-settings-stack");
    if (root && root.getBoundingClientRect().top < 0) root.scrollIntoView();
    select(id);
    opts.onCategoryChange?.(id);
  }

  type PageContent = HTMLElement | HTMLElement[] | (() => HTMLElement);
  type AddPage = (id: string, title: string, icon: NavIconName, content: PageContent) => void;

  function scope(
    scopeId: "project" | "personal" | "workspace",
    label: string,
    addPages: (page: AddPage) => void,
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
    function page(id: string, title: string, icon: NavIconName, content: PageContent) {
      const panel = el(
        "section",
        { id: "settings-" + id, cls: "prood-settings-page", attrs: { "aria-label": title } },
        ...(typeof content === "function" ? [] : Array.isArray(content) ? content : [content]),
      );
      const button = el(
        "button",
        {
          attrs: { "data-settings-category": id, "aria-controls": panel.id },
          on: { click: () => navigate(id) },
        },
        createNavIcon(icon),
        el("span", { text: title }),
      );
      pages.set(id, { button, panel, ...(typeof content === "function" ? { mount: content } : {}) });
      group.appendChild(button);
      optgroup.appendChild(el("option", { val: id, text: title }));
      body.appendChild(panel);
    }

    addPages(page);
    if (group.querySelector("button")) {
      nav.appendChild(group);
      picker.appendChild(optgroup);
    }
  }

  scope("project", t("settings.scope.project"), (page) => {
    page("general", t("settings.general"), "settings", general);
    if (createCustomFields) page("fields", t("settings.customFieldsTitle"), "list", createCustomFields);
    page("templates", t("settings.templatesTitle"), "notes", templatesSection);
    page("development", t("settings.development"), "dev-flow", [wsSection, projSection]);
    if (lifecycle) page("actions", t("settings.actions"), "portfolios", lifecycle);
  });
  scope("personal", t("settings.scope.personal"), (page) => {
    page(
      "profile",
      t("settings.profileNav"),
      "calendar",
      languageSection ? [profileOooSection, languageSection] : profileOooSection,
    );
    if (delegationsSection) page("approvals", t("settings.approvalsNav"), "audit", delegationsSection);
  });
  scope("workspace", t("settings.scope.workspace"), (page) => {
    if (createAiSection) page("ai", t("settings.aiNav"), "automation", createAiSection);
    if (createBusinessApps) page("business-apps", t("apps.title"), "automation", createBusinessApps);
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
