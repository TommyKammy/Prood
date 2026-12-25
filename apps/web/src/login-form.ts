import {
  acceptInvitation,
  bootstrapAdmin,
  completePasswordReset,
} from "./admin-api.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import {
  createI18n,
  translateApiError,
  type I18nInstance,
  type MessageKey,
} from "./i18n/messages.js";
import {
  extractSignedOAuthQuery,
  isSafeRedirectUrl,
} from "./oauth-utils.js";

export { extractSignedOAuthQuery, isSafeRedirectUrl } from "./oauth-utils.js";

export interface LoginAuthProfile {
  profile: "standalone" | "enterprise";
  localPasswordLoginEnabled: boolean;
  oidcLoginPath: string | null;
  breakGlassEnabled: boolean;
  bootstrapRequired?: boolean;
}

const BaseElement =
  typeof HTMLElement !== "undefined" ? HTMLElement : (class {} as typeof HTMLElement);

let nextLoginFormId = 0;

type AuthMode = "sign-in" | "bootstrap" | "invite" | "reset";

const AUTH_MODES: AuthMode[] = ["sign-in", "bootstrap", "invite", "reset"];
const MODE_LABEL_KEYS: Record<AuthMode, MessageKey> = {
  "sign-in": "auth.mode.signIn",
  bootstrap: "auth.mode.bootstrap",
  invite: "auth.mode.invite",
  reset: "auth.mode.reset",
};
const MODE_TITLE_KEYS: Record<AuthMode, MessageKey> = {
  "sign-in": "auth.signInTitle",
  bootstrap: "auth.bootstrap.title",
  invite: "auth.invite.title",
  reset: "auth.reset.title",
};
const MODE_SUBTITLE_KEYS: Record<AuthMode, MessageKey> = {
  "sign-in": "auth.signInSubtitle",
  bootstrap: "auth.bootstrap.subtitle",
  invite: "auth.invite.subtitle",
  reset: "auth.reset.subtitle",
};

export class ProodLoginFormElement extends BaseElement {
  private readonly instanceId = ++nextLoginFormId;
  private i18n: I18nInstance = createI18n();
  private mode: AuthMode = "sign-in";
  private modeInitialized = false;
  private email = "";
  private password = "";
  private token = "";
  private displayName = "";
  private newPassword = "";
  private errorMessage = "";
  private noticeMessage = "";
  private busy = false;
  private inFlight = false;
  private authProfile: LoginAuthProfile | null = null;
  private profileFetchStarted = false;
  private breakGlassOpen = false;
  private searchOverride?: string;
  private redirectHandler?: (url: string) => void;
  private emailInputEl: HTMLInputElement | null = null;
  private passwordInputEl: HTMLInputElement | null = null;
  private tokenInputEl: HTMLInputElement | null = null;
  private displayNameInputEl: HTMLInputElement | null = null;
  private newPasswordInputEl: HTMLInputElement | null = null;

  connectedCallback(): void {
    this.render();
    void this.loadAuthProfile();
  }

  setAuthProfile(profile: LoginAuthProfile): void {
    this.authProfile = profile;
    this.profileFetchStarted = true;
    this.render();
  }

  private async loadAuthProfile(): Promise<void> {
    if (this.profileFetchStarted || typeof fetch === "undefined") {
      return;
    }
    this.profileFetchStarted = true;
    try {
      const res = await fetch("/api/v1/auth/profile", {
        credentials: "same-origin",
        headers: { accept: "application/json" },
      });
      if (!res.ok) return;
      const data = (await res.json().catch(() => null)) as Partial<LoginAuthProfile> | null;
      if (
        data &&
        (data.profile === "standalone" || data.profile === "enterprise") &&
        typeof data.localPasswordLoginEnabled === "boolean" &&
        typeof data.breakGlassEnabled === "boolean"
      ) {
        // An explicit profile supplied while the probe was in flight takes precedence.
        if (this.authProfile) return;
        this.authProfile = {
          profile: data.profile,
          localPasswordLoginEnabled: data.localPasswordLoginEnabled,
          oidcLoginPath:
            typeof data.oidcLoginPath === "string" ? data.oidcLoginPath : null,
          breakGlassEnabled: data.breakGlassEnabled,
          ...(typeof data.bootstrapRequired === "boolean"
            ? { bootstrapRequired: data.bootstrapRequired }
            : {}),
        };
        // Standalone is already rendered while the probe runs. Replacing the
        // form here can detach the focused input between keydown and input.
        if (data.profile === "enterprise" ||
            (this.mode === "bootstrap" && data.bootstrapRequired === false)) {
          this.render();
        } else if (data.bootstrapRequired === false) {
          this.querySelector('[data-auth-mode-tab="bootstrap"]')?.remove();
        }
      }
    } catch {
      // Ignore profile probe network errors so Standalone fallback keeps working.
    }
  }

  setI18n(i18n: I18nInstance): void {
    this.i18n = i18n;
    this.render();
  }

  setCredentials(email: string, password: string): void {
    this.email = email;
    this.password = password;
  }

  getErrorMessage(): string {
    return this.errorMessage;
  }

  getAuthMode(): AuthMode {
    this.initMode();
    return this.mode;
  }

  setAuthMode(mode: AuthMode): void {
    this.mode = mode;
    this.modeInitialized = true;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();
  }

  setOAuthContext(context: {
    search?: string;
    onRedirect?: (url: string) => void;
  }): void {
    this.searchOverride = context.search;
    this.redirectHandler = context.onRedirect;
  }

  private initMode(): void {
    if (this.modeInitialized) return;
    this.modeInitialized = true;
    if (typeof window === "undefined") return;
    const path = window.location.pathname;
    this.mode = path.startsWith("/bootstrap")
      ? "bootstrap"
      : path.startsWith("/invite")
        ? "invite"
        : path.startsWith("/reset-password")
          ? "reset"
          : "sign-in";
    const token = new URLSearchParams(window.location.search).get("token");
    if (token) this.token = token;
  }

  private syncInputs(): void {
    if (this.emailInputEl) this.email = this.emailInputEl.value;
    if (this.passwordInputEl) this.password = this.passwordInputEl.value;
    if (this.tokenInputEl) this.token = this.tokenInputEl.value;
    if (this.displayNameInputEl) this.displayName = this.displayNameInputEl.value;
    if (this.newPasswordInputEl) this.newPassword = this.newPasswordInputEl.value;
  }

  private switchMode(mode: AuthMode): void {
    if (this.mode === mode) return;
    this.mode = mode;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.password = "";
    this.newPassword = "";
    this.render();
  }

  private render(): void {
    if (typeof document === "undefined") return;
    this.initMode();
    const { t } = this.i18n;
    if (this.authProfile?.bootstrapRequired === false && this.mode === "bootstrap") {
      this.mode = "sign-in";
      this.noticeMessage = t("error.bootstrapAlreadyInitialized");
    }
    this.replaceChildren();
    this.emailInputEl = null;
    this.passwordInputEl = null;
    this.tokenInputEl = null;
    this.displayNameInputEl = null;
    this.newPasswordInputEl = null;

    const feedback = alertBanner(this.errorMessage, this.noticeMessage);
    if (feedback) {
      feedback.setAttribute(
        this.errorMessage ? "data-auth-feedback" : "data-auth-notice",
        "",
      );
    }

    if (this.authProfile?.profile === "enterprise") {
      this.renderEnterpriseLogin(feedback);
      return;
    }

    const visibleModes =
      this.authProfile?.bootstrapRequired === false && this.mode !== "bootstrap"
        ? AUTH_MODES.filter((mode) => mode !== "bootstrap")
        : AUTH_MODES;
    const tabs = el(
      "div",
      {
        cls: "prood-auth-mode-tabs",
        attrs: { role: "tablist", "aria-label": t("auth.modeLabel") },
      },
      ...visibleModes.map((mode) =>
        el("button", {
          type: "button",
          cls:
            this.mode === mode
              ? "prood-auth-mode-tab is-active"
              : "prood-auth-mode-tab",
          attrs: {
            "data-auth-mode-tab": mode,
            "aria-pressed": String(this.mode === mode),
          },
          text: t(MODE_LABEL_KEYS[mode]),
          on: { click: () => this.switchMode(mode) },
        }),
      ),
    );

    const fields: (Node | null)[] = [];
    if (this.mode === "sign-in") {
      const emailId = `prood-login-email-${this.instanceId}`;
      const emailInput = el("input", {
        id: emailId,
        type: "email",
        required: true,
        cls: "prood-input",
        placeholder: t("auth.emailPlaceholder"),
        val: this.email,
        attrs: { name: "email", autocomplete: "email" },
        on: { input: () => (this.email = emailInput.value) },
      });
      this.emailInputEl = emailInput;

      const passwordId = `prood-login-password-${this.instanceId}`;
      const passwordInput = el("input", {
        id: passwordId,
        type: "password",
        required: true,
        cls: "prood-input",
        placeholder: t("auth.passwordPlaceholder"),
        val: this.password,
        attrs: { name: "password", autocomplete: "current-password" },
        on: { input: () => (this.password = passwordInput.value) },
      });
      this.passwordInputEl = passwordInput;

      fields.push(
        fieldGroup(emailId, t("auth.emailLabel"), emailInput),
        fieldGroup(passwordId, t("auth.passwordLabel"), passwordInput),
      );
    } else {
      const tokenId = `prood-login-token-${this.instanceId}`;
      const tokenInput = el("input", {
        id: tokenId,
        type: "password",
        required: true,
        cls: "prood-input prood-mono",
        placeholder: t("auth.tokenPlaceholder"),
        val: this.token,
        attrs: { name: "token", autocomplete: "off" },
        on: { input: () => (this.token = tokenInput.value) },
      });
      this.tokenInputEl = tokenInput;
      fields.push(fieldGroup(tokenId, t(this.tokenLabelKey()), tokenInput));

      if (this.mode === "bootstrap") {
        const emailId = `prood-login-email-${this.instanceId}`;
        const emailInput = el("input", {
          id: emailId,
          type: "email",
          required: true,
          cls: "prood-input",
          placeholder: t("auth.emailPlaceholder"),
          val: this.email,
          attrs: { name: "email", autocomplete: "email" },
          on: { input: () => (this.email = emailInput.value) },
        });
        this.emailInputEl = emailInput;
        fields.push(fieldGroup(emailId, t("auth.emailLabel"), emailInput));
      }

      if (this.mode !== "reset") {
        const nameId = `prood-login-name-${this.instanceId}`;
        const nameInput = el("input", {
          id: nameId,
          type: "text",
          required: true,
          cls: "prood-input",
          placeholder: t("auth.displayNamePlaceholder"),
          val: this.displayName,
          attrs: { name: "displayName", autocomplete: "name" },
          on: { input: () => (this.displayName = nameInput.value) },
        });
        this.displayNameInputEl = nameInput;
        fields.push(
          fieldGroup(nameId, t("auth.displayNameLabel"), nameInput),
        );
      }

      const passwordId = `prood-login-new-password-${this.instanceId}`;
      const passwordInput = el("input", {
        id: passwordId,
        type: "password",
        required: true,
        cls: "prood-input",
        placeholder:
          this.mode === "reset"
            ? t("auth.reset.newPasswordPlaceholder")
            : t("auth.passwordPlaceholder"),
        val: this.newPassword,
        attrs: {
          name: "password",
          autocomplete: "new-password",
          minlength: 8,
        },
        on: { input: () => (this.newPassword = passwordInput.value) },
      });
      this.newPasswordInputEl = passwordInput;
      fields.push(
        fieldGroup(
          passwordId,
          this.mode === "reset"
            ? t("auth.reset.newPassword")
            : t("auth.passwordLabel"),
          passwordInput,
        ),
      );
    }

    const submitText =
      this.mode === "sign-in"
        ? this.busy
          ? t("auth.signingIn")
          : t("auth.signInButton")
        : this.busy
          ? t(this.submittingKey())
          : t(this.submitKey());

    const form = el(
      "form",
      {
        cls: "prood-login-form",
        attrs: {
          "data-login-form": true,
          "data-auth-mode-form": this.mode,
          "aria-label":
            this.mode === "sign-in" ? t("aria.signInForm") : t("aria.authForm"),
          "aria-busy": String(this.busy),
        },
        on: {
          submit: (event) => {
            event.preventDefault();
            this.syncInputs();
            void this.submit();
          },
        },
      },
      tabs,
      el(
        "div",
        {},
        el("h1", {
          cls: "prood-login-title",
          text: t(MODE_TITLE_KEYS[this.mode]),
        }),
        el("p", {
          cls: "prood-login-subtitle",
          text: t(MODE_SUBTITLE_KEYS[this.mode]),
        }),
      ),
      ...fields,
      feedback,
      el("button", {
        type: "submit",
        disabled: this.busy,
        cls: "prood-btn-primary prood-btn-full",
        text: submitText,
      }),
    );

    this.appendChild(el("div", { cls: "prood-login-wrap" }, form));
  }

  private resolveSafeReturnTo(): string {
    if (typeof window === "undefined") {
      return "/";
    }
    const candidate = `${window.location.pathname}${window.location.search}`;
    const pathOnly = candidate.split(/[?#]/)[0] ?? "";
    if (
      !candidate.startsWith("/") ||
      candidate.startsWith("//") ||
      pathOnly === "/login" ||
      pathOnly === "/login/"
    ) {
      return "/";
    }
    return candidate;
  }

  private renderEnterpriseLogin(feedback: HTMLElement | null): void {
    const { t } = this.i18n;
    const basePath = this.authProfile?.oidcLoginPath || "/api/auth/enterprise/login";
    const ssoHref = `${basePath}?return_to=${encodeURIComponent(this.resolveSafeReturnTo())}`;

    const ssoLink = el("a", {
      cls: "prood-btn-primary prood-btn-full",
      attrs: {
        href: ssoHref,
        "data-enterprise-sso-link": "true",
      },
      text: t("auth.enterprise.ssoButton"),
    });

    const cardChildren: Array<Node | null> = [
      el(
        "div",
        {},
        el("h1", {
          cls: "prood-login-title",
          text: t("auth.enterprise.title"),
        }),
        el("p", {
          cls: "prood-login-subtitle",
          text: t("auth.enterprise.subtitle"),
        }),
      ),
      feedback,
      ssoLink,
    ];

    if (this.authProfile?.breakGlassEnabled) {
      const toggleBtn = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-full",
        attrs: {
          "data-break-glass-toggle": "true",
          "aria-expanded": String(this.breakGlassOpen),
        },
        text: t("auth.enterprise.breakGlassToggle"),
        on: {
          click: () => {
            this.breakGlassOpen = !this.breakGlassOpen;
            this.errorMessage = "";
            this.noticeMessage = "";
            this.render();
          },
        },
      });
      cardChildren.push(toggleBtn);

      if (this.breakGlassOpen) {
        const emailId = `prood-bg-email-${this.instanceId}`;
        const emailInput = el("input", {
          id: emailId,
          type: "email",
          required: true,
          cls: "prood-input",
          placeholder: t("auth.emailPlaceholder"),
          val: this.email,
          attrs: { name: "email", autocomplete: "email" },
          on: { input: () => (this.email = emailInput.value) },
        });
        this.emailInputEl = emailInput;

        const passwordId = `prood-bg-password-${this.instanceId}`;
        const passwordInput = el("input", {
          id: passwordId,
          type: "password",
          required: true,
          cls: "prood-input",
          placeholder: t("auth.passwordPlaceholder"),
          val: this.password,
          attrs: { name: "password", autocomplete: "current-password" },
          on: { input: () => (this.password = passwordInput.value) },
        });
        this.passwordInputEl = passwordInput;

        const bgForm = el(
          "form",
          {
            cls: "prood-break-glass-form",
            attrs: {
              "data-break-glass-form": "true",
              "aria-busy": String(this.busy),
            },
            on: {
              submit: (event) => {
                event.preventDefault();
                this.syncInputs();
                void this.submitBreakGlass();
              },
            },
          },
          el("p", {
            cls: "prood-login-subtitle",
            text: t("auth.enterprise.breakGlassHint"),
          }),
          fieldGroup(emailId, t("auth.emailLabel"), emailInput),
          fieldGroup(passwordId, t("auth.passwordLabel"), passwordInput),
          el("button", {
            type: "submit",
            disabled: this.busy,
            cls: "prood-btn-primary prood-btn-full",
            text: this.busy
              ? t("auth.signingIn")
              : t("auth.enterprise.breakGlassButton"),
          }),
        );
        cardChildren.push(bgForm);
      }
    }

    const container = el(
      "div",
      {
        cls: "prood-login-form",
        attrs: {
          "data-login-form": true,
          "data-auth-profile": "enterprise",
        },
      },
      ...cardChildren,
    );
    this.appendChild(el("div", { cls: "prood-login-wrap" }, container));
  }

  async submitBreakGlass(): Promise<void> {
    if (typeof fetch === "undefined" || this.inFlight) return;
    this.syncInputs();
    this.inFlight = true;
    this.busy = true;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();

    try {
      const res = await fetch("/api/auth/enterprise/break-glass", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: this.email,
          password: this.password,
        }),
      });
      if (res.ok) {
        this.password = "";
        if (
          typeof this.dispatchEvent === "function" &&
          typeof CustomEvent !== "undefined"
        ) {
          this.dispatchEvent(
            new CustomEvent("prood-authenticated", { bubbles: true }),
          );
        }
        return;
      }
      const errData = (await res.json().catch(() => null)) as {
        error?: { messageKey?: unknown };
      } | null;
      const messageKey =
        typeof errData?.error?.messageKey === "string"
          ? errData.error.messageKey
          : null;
      if (res.status >= 500) {
        this.errorMessage = this.i18n.t("auth.serverError");
      } else if (messageKey) {
        this.errorMessage = translateApiError(this.i18n, messageKey);
      } else {
        this.errorMessage = this.i18n.t("auth.invalidCredentials");
      }
    } catch {
      this.errorMessage = this.i18n.t("auth.networkError");
    } finally {
      this.inFlight = false;
      this.busy = false;
      this.render();
    }
  }

  private tokenLabelKey(): MessageKey {
    return this.mode === "bootstrap"
      ? "auth.bootstrap.token"
      : this.mode === "invite"
        ? "auth.invite.token"
        : "auth.reset.token";
  }

  private submitKey(): MessageKey {
    return this.mode === "bootstrap"
      ? "auth.bootstrap.submit"
      : this.mode === "invite"
        ? "auth.invite.submit"
        : "auth.reset.submit";
  }

  private submittingKey(): MessageKey {
    return this.mode === "bootstrap"
      ? "auth.bootstrap.submitting"
      : this.mode === "invite"
        ? "auth.invite.submitting"
        : "auth.reset.submitting";
  }

  async submit(): Promise<void> {
    if (typeof fetch === "undefined" || this.inFlight) return;
    if (this.mode !== "sign-in") {
      await this.submitTokenFlow();
      return;
    }
    this.syncInputs();
    this.inFlight = true;
    this.busy = true;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();

    let redirecting = false;
    try {
      const search =
        this.searchOverride ??
        (typeof window !== "undefined" ? window.location.search : "");
      const oauthQuery = extractSignedOAuthQuery(search);

      const res = await fetch("/api/auth/sign-in/email", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: this.email,
          password: this.password,
          ...(oauthQuery ? { oauth_query: oauthQuery } : {}),
        }),
      });

      if (res.ok) {
        this.password = "";
        const data = (await res.json().catch(() => null)) as {
          redirect?: boolean;
          url?: string;
        } | null;
        if (data?.redirect === true && typeof data.url === "string") {
          if (!isSafeRedirectUrl(data.url)) {
            this.errorMessage = this.i18n.t("error.generic");
            return;
          }
          redirecting = true;
          if (this.redirectHandler) {
            this.redirectHandler(data.url);
          } else if (typeof window !== "undefined") {
            window.location.assign(data.url);
          }
          return;
        }
        if (
          typeof this.dispatchEvent === "function" &&
          typeof CustomEvent !== "undefined"
        ) {
          this.dispatchEvent(new CustomEvent("prood-authenticated", { bubbles: true }));
        }
        return;
      }

      const errData = (await res.json().catch(() => null)) as {
        error?: string | { messageKey?: unknown; code?: unknown };
        code?: string;
      } | null;
      const structuredMessageKey =
        errData?.error &&
        typeof errData.error === "object" &&
        typeof errData.error.messageKey === "string"
          ? errData.error.messageKey
          : null;
      if (
        res.status === 400 &&
        (errData?.error === "invalid_signature" || errData?.code === "invalid_signature")
      ) {
        this.errorMessage = this.i18n.t("auth.oauthQueryExpired");
      } else if (structuredMessageKey) {
        this.errorMessage = translateApiError(this.i18n, structuredMessageKey);
      } else if (res.status >= 500) {
        this.errorMessage = this.i18n.t("auth.serverError");
      } else {
        this.errorMessage = this.i18n.t("auth.invalidCredentials");
      }
    } catch {
      this.errorMessage = this.i18n.t("auth.networkError");
    } finally {
      this.inFlight = false;
      if (!redirecting) this.busy = false;
      this.render();
    }
  }

  private async submitTokenFlow(): Promise<void> {
    this.syncInputs();
    const mode = this.mode;
    const token = this.token.trim();
    const email = this.email.trim();
    const displayName = this.displayName.trim();
    if (!token) {
      this.errorMessage = this.i18n.t("error.validation");
      this.noticeMessage = "";
      this.render();
      return;
    }
    if (
      (mode === "bootstrap" && (!email || !displayName || !this.newPassword)) ||
      (mode === "invite" && (!displayName || !this.newPassword)) ||
      (mode === "reset" && !this.newPassword)
    ) {
      this.errorMessage = this.i18n.t("error.validation");
      this.noticeMessage = "";
      this.render();
      return;
    }

    this.inFlight = true;
    this.busy = true;
    this.errorMessage = "";
    this.noticeMessage = "";
    this.render();

    try {
      if (mode === "bootstrap") {
        const result = await bootstrapAdmin({
          token,
          email,
          displayName,
          password: this.newPassword,
        });
        if (!result.ok) {
          this.errorMessage = translateApiError(this.i18n, result.messageKey);
          return;
        }
        this.email = result.data.user.email;
        this.noticeMessage = this.i18n.t("auth.bootstrap.success");
        this.token = "";
        this.newPassword = "";
        this.mode = "sign-in";
        return;
      }
      if (mode === "invite") {
        const result = await acceptInvitation({
          token,
          displayName,
          password: this.newPassword,
        });
        if (!result.ok) {
          this.errorMessage = translateApiError(this.i18n, result.messageKey);
          return;
        }
        this.email = result.data.user.email;
        this.noticeMessage = this.i18n.t("auth.invite.success");
        this.token = "";
        this.newPassword = "";
        this.mode = "sign-in";
        if (
          typeof window !== "undefined" &&
          (window.location.pathname === "/invite" ||
            window.location.pathname === "/invite/")
        ) {
          window.history?.replaceState?.(null, "", "/");
        }
        return;
      }
      const result = await completePasswordReset({
        token,
        newPassword: this.newPassword,
      });
      if (!result.ok) {
        this.errorMessage = translateApiError(this.i18n, result.messageKey);
        return;
      }
      this.noticeMessage = this.i18n.t("auth.reset.success");
      this.token = "";
      this.newPassword = "";
      this.mode = "sign-in";
    } catch {
      this.errorMessage = this.i18n.t("auth.networkError");
    } finally {
      this.inFlight = false;
      this.busy = false;
      this.render();
    }
  }
}

export function registerProodLoginForm(): void {
  if (typeof customElements !== "undefined" && !customElements.get("prood-login-form")) {
    customElements.define("prood-login-form", ProodLoginFormElement);
  }
}
