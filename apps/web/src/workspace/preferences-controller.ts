import type {
  UpdateUserUiPreferencesRequest,
  UserUiPreferencesDto,
} from "@prood/contracts";
import {
  DEFAULT_SIDEBAR_WIDTH,
  DEFAULT_UI_THEME,
  clampSidebarWidth,
  type SupportedUiLocale,
} from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { createNavIcon } from "../nav-icons.js";
import {
  getStoredUiPreferences,
  getUserPreferences,
  patchUserPreferences,
  resetStoredUiPreferences,
  storeLocale,
  storeSidebarCollapsed,
  storeSidebarWidth,
} from "../preferences-api.js";
import {
  applySidebarCollapsed,
  applySidebarWidth,
} from "../sidebar-style.js";
import { DEFAULT_THEME, getTheme, setTheme, toggleTheme } from "../theme.js";
import { isSupportedLocaleValue } from "./routing.js";

export interface PreferencesControllerDeps {
  getAuthState: () => "loading" | "authenticated" | "unauthenticated";
  getI18n: () => I18nInstance;
  setLocale: (locale: SupportedUiLocale) => Promise<void>;
  syncDocumentLocale: () => void;
  ensureMountNodes: () => HTMLElement | null;
  render: () => void;
}

/**
 * Manages persisted UI preferences (theme, locale, sidebar width/collapse)
 * and keeps toggle button attributes synchronized with active state.
 */
export class PreferencesController {
  sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
  sidebarCollapsed = false;
  localeExplicitlySet = false;
  private version: string | null = null;
  private session = 0;
  private writes = Promise.resolve();
  private pendingLocalPreferences: UpdateUserUiPreferencesRequest | null = null;
  private readonly deps: PreferencesControllerDeps;

  constructor(deps: PreferencesControllerDeps) {
    this.deps = deps;
  }

  async applySessionPreferences(
    prefs: UserUiPreferencesDto | undefined,
  ): Promise<void> {
    this.version = prefs?.updatedAt ?? null;
    this.session++;
    // `updatedAt === null` means the server returned defaults because no row
    // exists. Only a row with a timestamp (or clearly non-default values, which
    // build/contract tests may construct without a timestamp) is authoritative;
    // otherwise the local mirror is used so a first visit keeps its theme.
    const saved =
      prefs &&
      (prefs.updatedAt !== null ||
        prefs.theme !== DEFAULT_UI_THEME ||
        prefs.sidebarWidth !== DEFAULT_SIDEBAR_WIDTH ||
        prefs.sidebarCollapsed ||
        prefs.locale !== null)
        ? prefs
        : null;
    const stored = getStoredUiPreferences();
    if (saved) {
      this.pendingLocalPreferences = null;
    } else {
      const pending: UpdateUserUiPreferencesRequest = {};
      if (stored.theme !== null) pending.theme = stored.theme;
      if (stored.sidebarWidth !== null) {
        pending.sidebarWidth = clampSidebarWidth(stored.sidebarWidth);
      }
      if (stored.sidebarCollapsed !== null) {
        pending.sidebarCollapsed = stored.sidebarCollapsed;
      }
      if (stored.locale !== null) pending.locale = stored.locale;
      this.pendingLocalPreferences =
        Object.keys(pending).length > 0 ? pending : null;
    }
    const theme = saved?.theme ?? stored.theme ?? DEFAULT_UI_THEME;
    const width = clampSidebarWidth(
      saved?.sidebarWidth ?? stored.sidebarWidth ?? DEFAULT_SIDEBAR_WIDTH,
    );
    const collapsed =
      saved?.sidebarCollapsed ?? stored.sidebarCollapsed ?? false;
    setTheme(theme);
    this.sidebarWidth = width;
    this.sidebarCollapsed = collapsed;
    applySidebarWidth(width);
    applySidebarCollapsed(collapsed);
    if (saved) {
      storeSidebarWidth(saved.sidebarWidth);
      storeSidebarCollapsed(saved.sidebarCollapsed);
    }
    const locale = saved
      ? saved.locale
      : (stored.locale ?? null);
    if (isSupportedLocaleValue(locale)) {
      this.localeExplicitlySet = true;
      if (locale !== this.deps.getI18n().getLocale()) {
        await this.deps.setLocale(locale);
      }
    } else {
      this.localeExplicitlySet = false;
    }
  }

  reset(options: { clearPreferences: boolean }): void {
    this.session++;
    this.version = null;
    if (options.clearPreferences) {
      resetStoredUiPreferences();
      setTheme(DEFAULT_THEME, false);
      this.sidebarWidth = DEFAULT_SIDEBAR_WIDTH;
      this.sidebarCollapsed = false;
      applySidebarWidth(this.sidebarWidth);
      applySidebarCollapsed(this.sidebarCollapsed);
      this.deps.getI18n().setLocale("en");
      this.deps.syncDocumentLocale();
      this.localeExplicitlySet = false;
    }
    this.pendingLocalPreferences = null;
  }

  async saveUiPreferences(
    patch: UpdateUserUiPreferencesRequest,
  ): Promise<void> {
    if (this.deps.getAuthState() !== "authenticated") return;
    const pending = this.pendingLocalPreferences;
    let payload: UpdateUserUiPreferencesRequest = patch;
    if (pending) {
      payload = { ...pending, ...patch };
      // Prune fields explicitly overwritten by this patch so a concurrent
      // second partial save never resurrects an outdated local value.
      const remaining: UpdateUserUiPreferencesRequest = { ...pending };
      if (patch.theme !== undefined) delete remaining.theme;
      if (patch.sidebarWidth !== undefined) delete remaining.sidebarWidth;
      if (patch.sidebarCollapsed !== undefined) delete remaining.sidebarCollapsed;
      if (patch.locale !== undefined) delete remaining.locale;
      this.pendingLocalPreferences =
        Object.keys(remaining).length > 0 ? remaining : null;
    }
    const session = this.session;
    this.writes = this.writes.then(async () => {
      if (session !== this.session) return;
      const res = await patchUserPreferences({ ...payload, expectedUpdatedAt: this.version });
      if (session !== this.session) return;
      if (res.ok) {
        this.version = res.data.preferences.updatedAt;
        if (pending) this.pendingLocalPreferences = null;
      } else if (res.status === 409) {
        await this.refreshUiPreferences();
      }
    });
    await this.writes;
  }

  async refreshUiPreferences(): Promise<void> {
    const response = await getUserPreferences();
    if (!response.ok) return;
    await this.applySessionPreferences(response.data.preferences);
    this.deps.render();
  }

  applyThemeToggle(): void {
    const next = toggleTheme();
    this.syncThemeToggles();
    void this.saveUiPreferences({ theme: next });
  }

  async applyLocaleChange(next: SupportedUiLocale): Promise<void> {
    this.localeExplicitlySet = true;
    storeLocale(next);
    void this.saveUiPreferences({ locale: next });
    await this.deps.setLocale(next);
    this.syncLocaleToggles();
  }

  async applyLocaleToggle(): Promise<void> {
    const next: SupportedUiLocale = this.deps
      .getI18n()
      .getLocale()
      .toLowerCase()
      .startsWith("ja")
      ? "en"
      : "ja";
    await this.applyLocaleChange(next);
  }

  toggleSidebar(): void {
    this.sidebarCollapsed = !this.sidebarCollapsed;
    applySidebarCollapsed(this.sidebarCollapsed);
    storeSidebarCollapsed(this.sidebarCollapsed);
    void this.saveUiPreferences({ sidebarCollapsed: this.sidebarCollapsed });
    this.deps.render();
  }

  applySidebarWidthChange(width: number): void {
    this.sidebarWidth = applySidebarWidth(width);
  }

  commitSidebarWidth(width: number): void {
    this.sidebarWidth = applySidebarWidth(width);
    storeSidebarWidth(this.sidebarWidth);
    void this.saveUiPreferences({ sidebarWidth: this.sidebarWidth });
  }

  createThemeToggle(variant: "text" | "icon" = "text"): HTMLButtonElement {
    const button = el("button", {
      type: "button",
      cls:
        variant === "icon"
          ? "prood-btn-secondary prood-theme-toggle prood-theme-icon-btn"
          : "prood-btn-secondary prood-theme-toggle",
      attrs:
        variant === "icon"
          ? { "data-theme-toggle": true, "data-theme-toggle-variant": "icon" }
          : { "data-theme-toggle": true },
    });
    button.addEventListener("click", () => this.applyThemeToggle());
    this.updateThemeToggle(button);
    return button;
  }

  private updateThemeToggle(button: HTMLButtonElement): void {
    const theme = getTheme();
    const t = this.deps.getI18n().t;
    const tooltip = t(
      theme === "dark" ? "theme.toggleToLight" : "theme.toggleToDark",
    );
    button.setAttribute("data-theme-state", theme);
    button.setAttribute("aria-pressed", String(theme === "dark"));
    button.setAttribute("aria-label", tooltip);
    button.setAttribute("title", tooltip);
    const label = t(theme === "dark" ? "theme.dark" : "theme.light");
    if (button.getAttribute("data-theme-toggle-variant") === "icon") {
      const icon = createNavIcon(theme === "dark" ? "sun" : "moon", 14);
      const srLabel = el("span", { cls: "prood-sr-only", text: label });
      if (icon) {
        button.replaceChildren(icon, srLabel);
      } else {
        button.textContent = label;
      }
      return;
    }
    button.textContent = label;
  }

  syncThemeToggles(): void {
    const root = this.deps.ensureMountNodes();
    if (!root) return;
    root
      .querySelectorAll<HTMLButtonElement>("[data-theme-toggle]")
      .forEach((button) => this.updateThemeToggle(button));
  }

  createLocaleToggle(): HTMLButtonElement {
    const button = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-locale-toggle",
      attrs: { "data-locale-toggle": true },
    });
    button.addEventListener("click", () => void this.applyLocaleToggle());
    this.updateLocaleToggle(button);
    return button;
  }

  private updateLocaleToggle(button: HTMLButtonElement): void {
    if (button.hasAttribute("data-locale-option")) return;
    const isJapanese = this.deps
      .getI18n()
      .getLocale()
      .toLowerCase()
      .startsWith("ja");
    const target = isJapanese ? "en" : "ja";
    button.textContent = isJapanese ? "EN" : "JA";
    button.setAttribute(
      "aria-label",
      this.deps.getI18n().t(
        target === "ja" ? "locale.switchToJapanese" : "locale.switchToEnglish",
      ),
    );
    button.setAttribute("data-locale-state", this.deps.getI18n().getLocale());
  }

  syncLocaleToggles(): void {
    const root = this.deps.ensureMountNodes();
    if (!root) return;
    root
      .querySelectorAll<HTMLButtonElement>("[data-locale-toggle]")
      .forEach((button) => this.updateLocaleToggle(button));
  }
}
