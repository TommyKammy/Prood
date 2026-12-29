import { showDeploymentNotice } from "../deployment-notice.js";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import type { WorkspaceGenerationGuard } from "./generation-guard.js";

declare const __PROOD_VIEWS_CSS_PATH__: string;

/** Injects the hashed view stylesheet once per document, on demand (CSP-safe). */
export function ensureViewsStylesheet(): void {
  if (
    typeof document === "undefined" ||
    document.querySelector("link[data-prood-views-css]")
  ) {
    return;
  }
  const href =
    typeof __PROOD_VIEWS_CSS_PATH__ !== "undefined"
      ? __PROOD_VIEWS_CSS_PATH__
      : "/assets/views.css";
  const link = document.createElement("link");
  link.rel = "stylesheet";
  link.href = href;
  link.setAttribute("data-prood-views-css", "");
  (document.head ?? document.documentElement)?.appendChild(link);
}

export { translateApiError } from "../i18n/api-error.js";

export function loadingEl(t: I18nInstance["t"]): HTMLElement {
  return el("p", { cls: "prood-count", text: t("auth.loading") });
}

export type ColumnSave = { saved: () => void; tabVersion: number };

/**
 * Deduplicates dynamic module imports and suppresses stale post-load renders
 * when the session generation changes while a chunk is in flight.
 */
export class LazyModuleLoader {
  private readonly pending = new Map<string, Promise<void>>();
  private readonly guard: WorkspaceGenerationGuard;
  private readonly onReady: () => void;

  constructor(guard: WorkspaceGenerationGuard, onReady: () => void) {
    this.guard = guard;
    this.onReady = onReady;
  }

  load(key: string, loader: () => Promise<void>): Promise<void> {
    const startSession = this.guard.getSessionGeneration();
    let inflight = this.pending.get(key);
    if (!inflight) {
      const created = loader().finally(() => {
        if (this.pending.get(key) === created) {
          this.pending.delete(key);
        }
      });
      inflight = created;
      this.pending.set(key, created);
    }
    return inflight.then(() => {
      if (this.guard.getSessionGeneration() !== startSession) {
        return;
      }
      this.onReady();
    }, (error: unknown) => {
      if (this.guard.getSessionGeneration() === startSession) showDeploymentNotice();
      throw error;
    });
  }
}

type StyledFeature = "knowledge" | "schedule" | "portfolio" | "board" | "messages";
declare const __PROOD_FEATURE_CSS__: Record<StyledFeature, string>;
const styles = new WeakMap<Document, Map<StyledFeature, Promise<void>>>();

/** Share concurrent loads, keeping feature order independent of navigation order. */
export function ensureFeatureStylesheet(feature: StyledFeature): Promise<void> {
  if (typeof document === "undefined" || typeof __PROOD_FEATURE_CSS__ === "undefined") {
    return Promise.resolve();
  }
  ensureViewsStylesheet();
  const doc = document;
  const pending = styles.get(doc) ?? new Map<StyledFeature, Promise<void>>();
  styles.set(doc, pending);
  const existing = pending.get(feature);
  if (existing) return existing;

  const order: StyledFeature[] = ["knowledge", "schedule", "portfolio", "board", "messages"];
  const load = (retry: boolean): Promise<void> => new Promise(resolve => {
    const link = doc.createElement("link");
    link.rel = "stylesheet";
    link.href = __PROOD_FEATURE_CSS__[feature];
    link.dataset.proodFeatureCss = feature;
    link.onload = () => resolve();
    link.onerror = () => {
      link.remove();
      if (retry) return resolve(load(false));
      // Keep the view usable after a repeated asset failure.
      pending.delete(feature);
      resolve();
    };
    const next = order.slice(order.indexOf(feature) + 1)
      .map(key => doc.head.querySelector(`link[data-prood-feature-css="${key}"]`))
      .find(Boolean);
    doc.head.insertBefore(link, next ?? null);
  });
  const result = load(true);
  pending.set(feature, result);
  return result;
}
