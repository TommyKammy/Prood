import type { WorkspaceId } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { createNavIcon } from "../nav-icons.js";
import type { ProjectSidebarOptions } from "../project-sidebar.js";
import type { ProodShellElement } from "../shell.js";
import { SIDEBAR_UTILITY_VIEWS, SIDEBAR_WORKBENCH_VIEWS } from "./routing.js";
import { loadingEl } from "./runtime-context.js";

type SidebarPlaceholder = Required<Pick<ProjectSidebarOptions,
  "i18n" | "role" | "workspaceSelect" | "workspaceName" | "hasMultipleWorkspaces" |
  "activeProjectId" | "activeProjectListNav" | "activeView" | "sidebarWidth" |
  "sidebarCollapsed" | "themeToggle" | "onSelectView" | "onSelectProject" | "onOpenInvite"
>>;

export interface ShortcutsDialogDeps {
  host: ProodShellElement;
  isSpecialRoute: () => boolean;
  getActiveWorkspaceId: () => WorkspaceId | null;
}

/**
 * Renders shared workspace shell chrome: workspace selector, non-workspace header,
 * sidebar placeholder, and keyboard shortcuts dialog.
 */
export class ShellChromeRenderer {
  private shortcutsDialogEl: HTMLDialogElement | null = null;
  private shortcutsBackdropPointerDown = false;

  buildWorkspaceSelect(
    host: ProodShellElement,
    activeWorkspaceId: WorkspaceId | null,
    onSelectWorkspace: (workspaceId: WorkspaceId) => void,
  ): HTMLSelectElement {
    const t = host.i18n.t;
    const memberships = host.sessionProfile?.memberships ?? [];
    const activeMembership =
      memberships.find((m) => m.workspaceId === activeWorkspaceId) ?? null;
    const isMultiWorkspace = memberships.length > 1;
    const workspaceNameCounts = new Map<string, number>();
    for (const membership of memberships) {
      workspaceNameCounts.set(
        membership.workspaceName,
        (workspaceNameCounts.get(membership.workspaceName) ?? 0) + 1,
      );
    }
    return el(
      "select",
      {
        cls: "prood-ws-heading-select",
        attrs: {
          "aria-label": t("aria.workspaceSelect"),
          "data-workspace-select": true,
          "data-ws-multi": String(isMultiWorkspace),
          title: isMultiWorkspace
            ? t("aria.workspaceSelect")
            : (activeMembership?.workspaceName ?? t("app.name")),
        },
        on: {
          change: (event) =>
            onSelectWorkspace(
              (event.target as HTMLSelectElement).value as WorkspaceId,
            ),
        },
      },
      ...memberships.map((membership) => {
        const hasDuplicateName =
          (workspaceNameCounts.get(membership.workspaceName) ?? 0) > 1;
        return el("option", {
          val: membership.workspaceId,
          selected: membership.workspaceId === activeWorkspaceId,
          text: hasDuplicateName
            ? `${membership.workspaceName} (${membership.workspaceSlug})`
            : membership.workspaceName,
        });
      }),
    );
  }

  buildNonWorkspaceHeader(options: {
    host: ProodShellElement;
    hasSession: boolean;
    onSignOut: () => void;
    createThemeToggle: (variant: "text" | "icon") => HTMLButtonElement;
    createLocaleToggle: () => HTMLButtonElement;
    onResetChrome: () => void;
  }): HTMLElement {
    const { host, hasSession } = options;
    const t = host.i18n.t;
    options.onResetChrome();
    const nav = el("nav", {
      cls: "prood-nav",
      attrs: { "aria-label": t("aria.mainNavigation") },
    });
    const actions = el(
      "div",
      { cls: "prood-actions" },
      hasSession
        ? el("button", {
            cls: "prood-btn-secondary",
            disabled: host.signingOut,
            text: host.signingOut
              ? t("auth.signingOut")
              : t("auth.signOutButton"),
            on: { click: options.onSignOut },
          })
        : null,
      options.createThemeToggle("text"),
      options.createLocaleToggle(),
    );
    return el(
      "header",
      { cls: "prood-header" },
      el(
        "div",
        { cls: "prood-brand-group" },
        el("div", { cls: "prood-brand", text: t("app.name") }),
      ),
      nav,
      actions,
    );
  }

  renderSidebarPlaceholder(input: SidebarPlaceholder, activeProjectName?: string): HTMLElement {
    const t = input.i18n.t;
    const { workspaceName, hasMultipleWorkspaces } = input;
    return el(
      "aside",
      {
        cls: "prood-sidebar",
        attrs: {
          "aria-label": t("aria.projectList"),
          "data-sidebar-width": input.sidebarWidth,
          "data-sidebar-collapsed": String(input.sidebarCollapsed),
        },
      },
      el(
        "div",
        { cls: "prood-sidebar-head" },
        input.workspaceSelect
          ? el(
              "div",
              {
                cls: hasMultipleWorkspaces
                  ? "prood-sidebar-ws-heading is-multi"
                  : "prood-sidebar-ws-heading",
              },
              el("span", {
                cls: "prood-ws-monogram",
                attrs: { "aria-hidden": "true" },
                text: workspaceName.trim().slice(0, 1).toUpperCase(),
              }),
              el(
                "div",
                { cls: "prood-ws-select-wrap" },
                input.workspaceSelect,
                hasMultipleWorkspaces ? createNavIcon("chevron-down", 13) : null,
              ),
            )
          : el("span", { cls: "prood-brand prood-sidebar-brand", text: t("app.name") }),
      ),
      el(
        "div",
        { cls: "prood-sidebar-body" },
        el(
          "nav",
          { cls: "prood-sidebar-nav" },
          ...SIDEBAR_WORKBENCH_VIEWS.map((view) =>
            el("button", {
              type: "button",
              cls:
                input.activeView === view
                  ? "prood-sidebar-nav-btn is-active"
                  : "prood-sidebar-nav-btn",
              attrs: {
                "data-nav-view": view,
                ...(input.activeView === view ? { "aria-current": "page" } : {}),
              },
              text: t(`nav.${view}`),
              on: { click: () => input.onSelectView(view) },
            }),
          ),
        ),
        input.activeProjectListNav && input.activeProjectId
          ? el("button", {
              type: "button",
              cls: "prood-project-btn is-active",
              attrs: {
                "data-project-id": input.activeProjectId,
                "data-nav-view": "list",
              },
              text: activeProjectName ?? t("nav.list"),
              on: {
                click: () => {
                  if (input.activeProjectId) {
                    input.onSelectProject(input.activeProjectId);
                  }
                },
              },
            })
          : null,
        loadingEl(t),
      ),
      el(
        "div",
        { cls: "prood-sidebar-footer", attrs: { "data-sidebar-footer": true } },
        el(
          "div",
          { cls: "prood-sidebar-utility-row" },
          ...SIDEBAR_UTILITY_VIEWS.map((view) =>
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: {
                "data-nav-view": view,
                ...(input.activeView === view ? { "aria-current": "page" } : {}),
              },
              text: t(`nav.${view}`),
              on: { click: () => input.onSelectView(view) },
            }),
          ),
          input.role === "admin"
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: { "data-open-invite-modal": true },
                text: t("sidebar.inviteMember"),
                on: { click: () => input.onOpenInvite() },
              })
            : null,
          input.themeToggle,
        ),
      ),
    );
  }

  closeShortcutsDialog(): void {
    if (this.shortcutsDialogEl?.open) {
      this.shortcutsDialogEl.close();
    }
  }

  removeShortcutsDialog(): void {
    this.closeShortcutsDialog();
    this.shortcutsDialogEl?.remove();
    this.shortcutsDialogEl = null;
  }

  openShortcutsDialog(deps: ShortcutsDialogDeps): void {
    const { host } = deps;
    if (
      typeof document === "undefined" ||
      host.authState !== "authenticated" ||
      deps.isSpecialRoute() ||
      !deps.getActiveWorkspaceId()
    ) {
      return;
    }
    const t = host.i18n.t;
    if (!this.shortcutsDialogEl) {
      const dialog = document.createElement("dialog");
      dialog.className = "prood-shortcuts-dialog";
      dialog.setAttribute("closedby", "any");
      dialog.setAttribute("data-shortcuts-dialog", "true");
      dialog.addEventListener("pointerdown", (event) => {
        this.shortcutsBackdropPointerDown = event.target === dialog;
      });
      dialog.addEventListener("click", (event) => {
        if (this.shortcutsBackdropPointerDown && event.target === dialog) {
          dialog.close();
        }
        this.shortcutsBackdropPointerDown = false;
      });
      this.shortcutsDialogEl = dialog;
      host.appendChild(dialog);
    }
    const dialog = this.shortcutsDialogEl;
    if (dialog.parentNode !== host) {
      host.appendChild(dialog);
    }
    dialog.setAttribute("aria-label", t("shortcuts.title"));
    const rows: Array<[string, MessageKey]> = [
      ["/ / ⌘K", "shortcuts.search"],
      ["L", "shortcuts.list"],
      ["B", "shortcuts.board"],
      ["D", "shortcuts.dashboard"],
      ["J / K", "shortcuts.moveSelection"],
      ["Space / Tab + Enter", "shortcuts.openTask"],
      ["Enter / Shift + Enter", "shortcuts.insertRow"],
      ["Tab + S", "taskPane.addSubtask"],
      ["Tab + N", "sections.add"],
      ["Shift + ↑ / ↓", "shortcuts.selectRows"],
      ["⌘ / Ctrl + Enter", "bulk.complete"],
      ["Esc", "shortcuts.closePane"],
      ["?", "shortcuts.help"],
    ];
    dialog.replaceChildren(
      el(
        "header",
        { cls: "prood-shortcuts-head" },
        el("h2", { cls: "prood-view-subtitle", text: t("shortcuts.title") }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: { "data-shortcuts-close": true },
          text: t("shortcuts.close"),
          on: { click: () => dialog.close() },
        }),
      ),
      el(
        "dl",
        { cls: "prood-shortcuts-list" },
        ...rows.flatMap(([kbd, labelKey]) => [
          el("dt", {}, el("kbd", { cls: "prood-kbd", text: kbd })),
          el("dd", { text: t(labelKey) }),
        ]),
      ),
    );
    dialog.returnValue = "";
    if (!dialog.open) {
      if (typeof dialog.showModal === "function") dialog.showModal();
      else dialog.setAttribute("open", "");
    }
  }
}
