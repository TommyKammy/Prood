import type { I18nInstance } from "./i18n/messages.js";

// Compare lifetime hours, never a single week's share of the estimate.
export function actualSummary(i18n: I18nInstance, estimate?: number | null, actual?: number | null, showActual = true) {
  if (actual == null || !Number.isFinite(actual)) return showActual ? i18n.t("planning.unrecorded") : "";
  const hours = new Intl.NumberFormat(i18n.getLocale(), { maximumFractionDigits: 2 });
  const recorded = showActual ? i18n.t("planning.recorded", { hours: hours.format(actual) }) + " · " : "";
  if (estimate == null || !Number.isFinite(estimate)) return recorded + i18n.t("planning.noEstimate");
  const delta = Math.round(actual * 100) - Math.round(estimate * 100);
  const diff = new Intl.NumberFormat(i18n.getLocale(), { maximumFractionDigits: 2, signDisplay: "exceptZero" });
  return recorded + i18n.t("planning.variance", { hours: diff.format(delta / 100) });
}
