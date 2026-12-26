import type { I18nInstance, MessageKey } from "./messages.js";

// Use the active catalog without importing the full English catalog.
// Unknown keys echo in the shell and may be undefined in standalone views.
export function translateApiError(i18n: I18nInstance, messageKey: string): string {
  const translated = i18n.t(messageKey as MessageKey);
  return typeof translated === "string" && translated !== messageKey
    ? translated
    : i18n.t("error.generic");
}
