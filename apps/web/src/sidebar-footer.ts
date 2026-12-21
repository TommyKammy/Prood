import { el } from "./dom.js";
import { createNavIcon } from "./nav-icons.js";
import type { ProjectSidebarOptions } from "./project-sidebar.js";

function initials(name: string): string {
  const [first = "", second] = name.split(/\s+/);
  return (second ? first.slice(0, 1) + second[0] : name.slice(0, 2)).toUpperCase();
}

export function renderSidebarFooter(opts: ProjectSidebarOptions): HTMLElement | null {
  const { t } = opts.i18n;
  const collapsed = opts.sidebarCollapsed;
  const displayName = opts.userDisplayName?.trim() || opts.userEmail;
  const invite = opts.role === "admin" && opts.onOpenInvite;
  if (!opts.onSelectView && !invite && !opts.onSignOut && !opts.themeToggle && !opts.localeToggle) {
    return null;
  }

  function navigation(view: "trash" | "settings" | "audit") {
    const selected = opts.activeView === view;
    const iconOnly = collapsed && view !== "audit";
    const label = t(`nav.${view}`);
    return el(
      "button",
      {
        cls: selected ? "prood-sidebar-nav-btn is-active" : "prood-sidebar-nav-btn",
        attrs: {
          "data-nav-view": view,
          "aria-current": selected ? "page" : null,
          ...(iconOnly ? { "aria-label": label, title: label } : {}),
        },
        on: { click: () => opts.onSelectView?.(view) },
      },
      createNavIcon(view),
      !iconOnly && label,
    );
  }

  const accountLabel = t("sidebar.accountMenu");
  const trigger = el(
    "button",
    {
      cls: "prood-sidebar-nav-btn prood-sidebar-account",
      attrs: {
        "data-sidebar-account-toggle": true,
        "aria-label": displayName ? `${accountLabel} · ${displayName}` : accountLabel,
        title: displayName || accountLabel,
        popovertarget: "prood-sidebar-account-menu",
        "aria-expanded": "false",
      },
    },
    el("span", {
      cls: "prood-avatar-circle",
      attrs: { "aria-hidden": true },
      text: initials(displayName || "?"),
    }),
    !collapsed && el("span", {
      cls: "prood-sidebar-nav-label",
      text: displayName || accountLabel,
    }),
    !collapsed && el("span", { attrs: { "aria-hidden": true }, text: "⋯" }),
  );

  // The shell updates the icon and localized aria-label in place on theme changes.
  opts.themeToggle?.classList.remove("prood-btn-secondary", "prood-theme-icon-btn");
  opts.themeToggle?.classList.add("prood-sidebar-nav-btn");
  const menu = el(
    "div",
    {
      id: "prood-sidebar-account-menu",
      cls: "prood-sidebar-account-menu",
      attrs: {
        "data-sidebar-account-menu": true,
        popover: "auto",
        role: "group",
        "aria-label": accountLabel,
      },
    },
    displayName && el(
      "div",
      { cls: "prood-sidebar-account-info" },
      el("strong", { text: displayName }),
      opts.userEmail && opts.userEmail !== displayName && el("span", { text: opts.userEmail }),
    ),
    invite && el(
      "button",
      {
        cls: "prood-sidebar-nav-btn",
        attrs: { "data-open-invite-modal": true },
        on: { click: invite },
      },
      createNavIcon("invite"),
      t("sidebar.inviteMember"),
    ),
    opts.onSelectView && navigation("audit"),
    opts.localeToggle,
    opts.onSignOut && el(
      "button",
      {
        cls: "prood-sidebar-nav-btn",
        disabled: opts.signingOut,
        attrs: { "data-sidebar-signout": true },
        on: { click: opts.onSignOut },
      },
      createNavIcon("signout"),
      t(opts.signingOut ? "auth.signingOut" : "auth.signOutButton"),
    ),
  );

  bindSidebarPopover(trigger, menu);

  return el(
    "div",
    { cls: "prood-sidebar-footer", attrs: { "data-sidebar-footer": true } },
    (opts.onSelectView || opts.themeToggle) && el(
      "nav",
      { cls: "prood-sidebar-utility-nav", attrs: { "aria-label": t("sidebar.utilities") } },
      opts.onSelectView && navigation("trash"),
      opts.onSelectView && navigation("settings"),
      opts.themeToggle,
    ),
    trigger,
    menu,
  );
}

export function bindSidebarPopover(trigger: HTMLButtonElement, menu: HTMLElement): void {
  menu.addEventListener("beforetoggle", (event) => {
    trigger.setAttribute("aria-expanded", String((event as ToggleEvent).newState === "open"));
  });
  const first = menu.querySelector("button:enabled");
  first?.setAttribute("autofocus", "");
  // Dismiss before navigation to distinguish selection from a background refresh.
  menu.addEventListener("click", (event) => {
    if (trigger.ariaExpanded === "true" && (event.target as Element).closest("button:not([data-project-favorite-toggle])")) {
      menu.hidePopover();
    }
  }, true);
  menu.addEventListener("keydown", (event) => {
    // Workspace shortcuts must not navigate behind an open popup.
    event.stopPropagation();
    if (event.key === "Escape" || (event.key === "Tab" && event.shiftKey && event.target === first)) {
      event.preventDefault();
      menu.hidePopover();
      trigger.focus();
    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const buttons = [...menu.querySelectorAll<HTMLButtonElement>("button:enabled")];
      const index = buttons.indexOf(event.target as HTMLButtonElement);
      const delta = event.key === "ArrowDown" ? 1 : -1;
      buttons[(index + delta + buttons.length) % buttons.length]?.focus();
    }
  });
  menu.addEventListener("focusout", (event) => {
    const next = event.relatedTarget as Node | null;
    if (next && next !== trigger && !menu.contains(next) && trigger.ariaExpanded === "true") {
      menu.hidePopover();
    }
  });
}
