import { alertBanner, el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { isSafeRedirectUrl } from "./oauth-utils.js";

export interface ConsentQueryParams {
  clientId: string;
  resource: string | null;
  scopes: string | null;
}

export interface ConsentViewParams {
  i18n: I18nInstance;
  signedQuery: string;
  clientName: string | null;
  error: string;
  submitting: boolean;
  onApprove: () => void;
  onDeny: () => void;
}

export type ConsentSubmitResult =
  | { ok: true; redirectUrl: string }
  | { ok: false; message: string };

export function parseConsentQuery(signedQuery: string): ConsentQueryParams {
  const params = new URLSearchParams(signedQuery);
  return {
    clientId: params.get("client_id") ?? "",
    resource: params.get("resource"),
    scopes: params.get("scope"),
  };
}

/**
 * Renders the OAuth consent screen. Loaded only when the shell visits
 * `/oauth/consent`, keeping consent copy/markup out of the eager shell bundle.
 */
export function renderConsentView(params: ConsentViewParams): HTMLElement {
  const { t } = params.i18n;
  const card = el(
    "div",
    { cls: "prood-login-form", attrs: { "aria-label": t("aria.consentForm") } },
    el("h1", { cls: "prood-login-title", text: t("oauth.consentTitle") }),
  );

  if (!params.signedQuery) {
    card.append(
      alertBanner(t("oauth.consentInvalid"))!,
      el("a", {
        cls: "prood-btn-secondary",
        attrs: { href: "/" },
        text: t("oauth.backHome"),
      }),
    );
    return el("section", { cls: "prood-login-wrap" }, card);
  }

  const { clientId, resource, scopes } = parseConsentQuery(params.signedQuery);
  const consentItems = [
    el("p", { cls: "prood-login-subtitle", text: t("oauth.consentDescription") }),
    el("p", {
      cls: "prood-count",
      text: t("oauth.consentClient", {
        client: params.clientName ?? clientId,
      }),
    }),
    resource
      ? el("p", {
          cls: "prood-count",
          text: t("oauth.consentResource", { resource }),
        })
      : null,
    scopes
      ? el("p", {
          cls: "prood-count",
          text: t("oauth.consentScopes", { scopes }),
        })
      : null,
    alertBanner(params.error),
    el(
      "div",
      { cls: "prood-actions" },
      el("button", {
        type: "button",
        cls: "prood-btn-primary",
        disabled: params.submitting,
        text: t("oauth.consentApprove"),
        on: { click: params.onApprove },
      }),
      el("button", {
        type: "button",
        cls: "prood-btn-secondary",
        disabled: params.submitting,
        text: t("oauth.consentDeny"),
        on: { click: params.onDeny },
      }),
    ),
  ].filter((node): node is NonNullable<typeof node> => node !== null);

  card.append(...consentItems);
  return el("section", { cls: "prood-login-wrap" }, card);
}

/**
 * Fetches a public client display name, returning null when unavailable.
 */
export async function fetchConsentClientName(
  clientId: string,
): Promise<string | null> {
  if (typeof fetch === "undefined" || !clientId) return null;
  try {
    const res = await fetch(
      `/api/auth/oauth2/public-client?client_id=${encodeURIComponent(clientId)}`,
      { credentials: "same-origin" },
    );
    if (!res.ok) return null;
    const data = (await res.json().catch(() => null)) as {
      client_name?: string;
      name?: string;
    } | null;
    const name = data?.client_name ?? data?.name;
    return typeof name === "string" && name.trim() ? name.trim() : null;
  } catch {
    return null;
  }
}

/**
 * Submits the accept/deny decision. The caller is responsible for navigating
 * to `redirectUrl` on success so redirect handling stays testable.
 */
export async function submitConsentDecision(input: {
  accept: boolean;
  signedQuery: string;
  i18n: I18nInstance;
}): Promise<ConsentSubmitResult> {
  if (typeof fetch === "undefined") {
    return { ok: false, message: input.i18n.t("oauth.consentError") };
  }
  try {
    const res = await fetch("/api/auth/oauth2/consent", {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accept: input.accept, oauth_query: input.signedQuery }),
    });
    if (!res.ok) {
      return { ok: false, message: input.i18n.t("oauth.consentError") };
    }
    const data = (await res.json().catch(() => null)) as {
      redirect_uri?: string;
      url?: string;
    } | null;
    const target = data?.redirect_uri ?? data?.url;
    if (typeof target === "string" && isSafeRedirectUrl(target)) {
      return { ok: true, redirectUrl: target };
    }
    return { ok: false, message: input.i18n.t("oauth.consentError") };
  } catch {
    return { ok: false, message: input.i18n.t("oauth.consentError") };
  }
}
