import type { I18nInstance } from "./i18n/messages.js";
import { el } from "./dom.js";

/**
 * Zero-membership empty state. Kept in its own lazy chunk because it is only
 * shown to authenticated users without workspace access.
 */
export function renderEmptyWorkspaceView(i18n: I18nInstance): HTMLElement[] {
  const { t, formatTaskCount } = i18n;
  return [
    el(
      "section",
      {
        cls: "prood-workspaces",
        attrs: { "aria-label": t("aria.workspaces") },
      },
      el("h2", { cls: "prood-section-heading", text: t("auth.workspacesHeading") }),
      el("p", { cls: "prood-count", text: t("auth.noWorkspaces") }),
    ),
    el("p", { cls: "prood-count", text: formatTaskCount(0) }),
    el(
      "section",
      { cls: "prood-empty" },
      el("h1", { text: t("empty.tasks.title") }),
      el("p", { text: t("empty.tasks.description") }),
    ),
  ];
}
