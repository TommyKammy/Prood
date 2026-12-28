import { checkDeployment, showDeploymentNotice } from "./deployment-notice.js";
import { syncBusinessClock } from "./business-clock.js";
import type { MeResponse } from "@prood/contracts";
import type {
  LocaleCode,
  ProjectId,
  TaskPublicId,
  WorkspaceId,
} from "@prood/domain";
import type { I18nInstance } from "./i18n/messages.js";
import {
  createShellI18n,
  resolveDocumentLocale,
  type ShellI18nInstance,
} from "./i18n/shell-i18n.js";
import { applyStoredTheme } from "./theme.js";
import type { ShellWorkspaceRuntime } from "./shell-workspace.js";
import type { ShellView } from "./shell-views.js";

export { SHELL_VIEWS, type ShellView } from "./shell-views.js";

const BaseElement =
  typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as typeof HTMLElement);

export type ShellAuthState = "loading" | "authenticated" | "unauthenticated";

/**
 * Eager shell host. Authentication, theme bootstrapping, and the lightweight
 * header/loading state live here; all authenticated workspace state and DOM are
 * delegated to the dynamically imported `shell-workspace.ts` runtime so the
 * initial critical path stays inside the Stage 3 gzip target.
 *
 * The public interface (`ShellAuthState`, `ShellView`, getters, `refreshSession`,
 * `signOut`, `setLocale`, `setI18n`, `openSearch`, `submitConsent`) is unchanged.
 */
export class ProodShellElement extends BaseElement {
  i18n: I18nInstance;
  shellI18n: ShellI18nInstance | null = null;
  sessionProfile: MeResponse | null = null;
  authState: ShellAuthState = "loading";
  signingOut = false;
  signOutError = "";
  consentError = "";
  consentSubmitting = false;
  consentClientName: string | null = null;
  consentClientFetchedFor: string | null = null;
  sessionRequestSeq = 0;
  listenersController: AbortController | null = null;
  shellRoot: HTMLDivElement | null = null;

  loginFormMod: typeof import("./login-form.js") | null = null;
  loginFormEl: import("./login-form.js").ProodLoginFormElement | null = null;
  consentViewMod: typeof import("./consent-view.js") | null = null;

  viewsCatalogReady = false;
  viewsCatalogPromise: Promise<void> | null = null;
  consentViewPromise: Promise<typeof import("./consent-view.js") | null> | null =
    null;

  runtime: ShellWorkspaceRuntime | null = null;
  private runtimePromise: Promise<ShellWorkspaceRuntime> | null = null;

  constructor() {
    super();
    const shellI18n = createShellI18n({ locale: resolveDocumentLocale() });
    this.shellI18n = shellI18n;
    this.i18n = shellI18n;
  }

  connectedCallback(): void {
    this.listenersController?.abort();
    const controller = new AbortController();
    this.listenersController = controller;

    applyStoredTheme();
    this.syncDocumentLocale();

    this.addEventListener(
      "prood-authenticated",
      () => void this.refreshSession(),
      { signal: controller.signal },
    );

    if (typeof window !== "undefined") {
      window.addEventListener(
        "pageshow",
        (event) => {
          if ((event as PageTransitionEvent).persisted) void this.refreshSession();
        },
        { signal: controller.signal },
      );
    }

    void this.ensureRuntime().then((runtime) => {
      runtime.attach(controller.signal);
      runtime.render();
    });
    this.render();
    void this.refreshSession();
    if (this.shellI18n) {
      void this.shellI18n.ready().then(() => {
        this.syncDocumentLocale();
        this.render();
      });
    }
  }

  disconnectedCallback(): void {
    this.listenersController?.abort();
    this.listenersController = null;
    this.runtime?.detach();
    this.loginFormEl = null;
    this.shellRoot = null;
  }

  /** Lazily loads the authenticated workspace runtime exactly once. */
  private ensureRuntime(): Promise<ShellWorkspaceRuntime> {
    if (this.runtime) return Promise.resolve(this.runtime);
    if (!this.runtimePromise) {
      this.runtimePromise = import("./shell-workspace.js")
        .catch((error: unknown) => {
          showDeploymentNotice();
          throw error;
        })
        .then((mod) => {
          const runtime = new mod.ShellWorkspaceRuntime(this);
          this.runtime = runtime;
          return runtime;
        })
        .finally(() => {
          this.runtimePromise = null;
        });
    }
    return this.runtimePromise;
  }

  syncDocumentLocale(): void {
    if (typeof document !== "undefined") {
      document.documentElement.lang = this.i18n.getLocale();
    }
  }

  /** Requests a render without forcing callers to know about the lazy runtime. */
  render(): void {
    if (this.runtime) {
      this.runtime.render();
      return;
    }
    void this.ensureRuntime().then((runtime) => runtime.render());
  }

  ensureMountNodes(): HTMLDivElement | null {
    if (typeof document === "undefined") return null;
    if (!this.shellRoot || this.shellRoot.parentNode !== this) {
      this.shellRoot = document.createElement("div");
      this.shellRoot.className = "prood-shell-root";
      this.appendChild(this.shellRoot);
    }
    const palette = this.runtime?.getSearchPalette();
    if (palette && palette.element.parentNode !== this) {
      this.appendChild(palette.element);
    }
    return this.shellRoot;
  }

  async ensureViewMessages(locale: LocaleCode = this.i18n.getLocale()): Promise<void> {
    if (locale !== "en" && await this.shellI18n?.preloadCompleteCatalog?.(locale)) return;
    // Keep the English view catalog for English sessions and incomplete locales.
    if (this.viewsCatalogReady) return Promise.resolve();
    if (!this.viewsCatalogPromise) {
      this.viewsCatalogPromise = import("./i18n/views-en.js")
        .then((mod) => {
          this.shellI18n?.registerCatalog("en", mod.viewsEnMessages);
          this.shellI18n?.markLocaleComplete("en");
          this.viewsCatalogReady = true;
        })
        .catch(() => {
          // View copy is supplementary; shell messages keep working.
        })
        .finally(() => {
          this.viewsCatalogPromise = null;
        });
    }
    return this.viewsCatalogPromise;
  }

  ensureConsentView(): Promise<typeof import("./consent-view.js") | null> {
    if (this.consentViewMod) return Promise.resolve(this.consentViewMod);
    if (!this.consentViewPromise) {
      this.consentViewPromise = Promise.all([
        import("./consent-view.js"),
        this.ensureViewMessages(),
      ])
        .then(([mod]) => {
          this.consentViewMod = mod;
          return mod;
        })
        .catch(() => null)
        .finally(() => {
          this.consentViewPromise = null;
        });
    }
    return this.consentViewPromise;
  }

  setI18n(i18n: I18nInstance): void {
    this.i18n = i18n;
    const candidate = i18n as Partial<ShellI18nInstance>;
    this.shellI18n =
      typeof candidate.registerCatalog === "function" &&
      typeof candidate.loadLocale === "function"
        ? (i18n as ShellI18nInstance)
        : null;
    this.syncDocumentLocale();
    this.runtime?.onTranslationsChanged();
    this.render();
  }

  /**
   * Switches locale, loading the Japanese catalog on demand when the shell is
   * using its lightweight translator.
   */
  async setLocale(locale: LocaleCode): Promise<void> {
    this.i18n.setLocale(locale);
    if (this.shellI18n) {
      await this.shellI18n.loadLocale(locale);
      await this.ensureViewMessages(locale);
    }
    this.syncDocumentLocale();
    const runtime = await this.ensureRuntime();
    runtime.onTranslationsChanged();
    runtime.render();
  }

  getAuthState(): ShellAuthState {
    return this.authState;
  }
  getSignOutError(): string {
    return this.signOutError;
  }
  getConsentError(): string {
    return this.consentError;
  }
  getActiveWorkspaceId(): WorkspaceId | null {
    return this.runtime?.getActiveWorkspaceId() ?? null;
  }
  getActiveProjectId(): ProjectId | null {
    return this.runtime?.getActiveProjectId() ?? null;
  }
  getActiveView(): ShellView {
    return this.runtime?.getActiveView() ?? "list";
  }

  async openSearch(): Promise<void> {
    if (
      this.authState !== "authenticated" ||
      !this.getActiveWorkspaceId()
    ) {
      return;
    }
    const runtime = await this.ensureRuntime();
    await runtime.openSearch();
  }

  async refreshSession(): Promise<void> {
    if (typeof fetch === "undefined") return;
    const seq = ++this.sessionRequestSeq;
    const wasAuthenticated = this.authState === "authenticated";
    try {
      const res = await fetch("/api/v1/me", { credentials: "same-origin" });
      syncBusinessClock(res);
      checkDeployment(res);
      if (seq !== this.sessionRequestSeq) return;
      if (res.ok) {
        this.sessionProfile = (await res.json()) as MeResponse;
        this.authState = "authenticated";
        this.signOutError = "";
      } else {
        this.sessionProfile = null;
        this.authState = "unauthenticated";
        const runtime = await this.ensureRuntime();
        if (seq !== this.sessionRequestSeq) return;
        runtime.resetSession({ clearPreferences: wasAuthenticated });
        return;
      }
    } catch {
      if (seq !== this.sessionRequestSeq) return;
      this.sessionProfile = null;
      this.authState = "unauthenticated";
      const runtime = await this.ensureRuntime();
      if (seq !== this.sessionRequestSeq) return;
      runtime.resetSession({ clearPreferences: wasAuthenticated });
      return;
    }

    if (seq !== this.sessionRequestSeq) return;
    const runtime = await this.ensureRuntime();
    if (seq !== this.sessionRequestSeq) return;
    await runtime.applySession(this.sessionProfile!);
  }

  async signOut(): Promise<boolean> {
    if (typeof fetch === "undefined" || this.signingOut) return false;
    this.signingOut = true;
    this.signOutError = "";
    this.render();

    try {
      const res = await fetch("/api/auth/sign-out", {
        method: "POST",
        credentials: "same-origin",
        // Bound the time editors remain blocked if the server stops responding.
        signal: AbortSignal.timeout(30_000),
      });
      if (res.ok || res.status === 401) {
        this.sessionRequestSeq += 1;
        this.sessionProfile = null;
        this.authState = "unauthenticated";
        this.signOutError = "";
        const runtime = await this.ensureRuntime();
        runtime.resetSession({ clearPreferences: true });
        return true;
      }
      this.signOutError = this.i18n.t("auth.signOutFailed");
      return false;
    } catch {
      this.signOutError = this.i18n.t("auth.signOutFailed");
      return false;
    } finally {
      this.signingOut = false;
      this.render();
    }
  }

  async submitConsent(accept: boolean): Promise<void> {
    if (
      typeof fetch === "undefined" ||
      typeof window === "undefined" ||
      this.consentSubmitting
    ) {
      return;
    }
    const { extractSignedOAuthQuery } = await import("./oauth-utils.js");
    const signedQuery = extractSignedOAuthQuery(window.location.search);
    if (!signedQuery) {
      await this.ensureViewMessages();
      this.consentError = this.i18n.t("oauth.consentInvalid");
      this.render();
      return;
    }

    this.consentSubmitting = true;
    this.consentError = "";
    this.render();

    const mod = await this.ensureConsentView();
    if (!mod) {
      this.consentSubmitting = false;
      this.consentError = this.i18n.t("oauth.consentError");
      this.render();
      return;
    }

    const result = await mod.submitConsentDecision({
      accept,
      signedQuery,
      i18n: this.i18n,
    });
    if (result.ok) {
      window.location.assign(result.redirectUrl);
      return;
    }
    this.consentSubmitting = false;
    this.consentError = result.message;
    this.render();
  }

  async openTaskPane(taskId: TaskPublicId): Promise<void> {
    const runtime = await this.ensureRuntime();
    await runtime.openTaskPane(taskId);
  }
}

export function registerProodShell(): void {
  if (typeof customElements !== "undefined" && !customElements.get("prood-shell")) {
    customElements.define("prood-shell", ProodShellElement);
  }
}
