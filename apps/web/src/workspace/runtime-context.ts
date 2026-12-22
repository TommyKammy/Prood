import { el } from "../dom.js";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";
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

export function translateApiError(i18n: I18nInstance, messageKey: string): string {
  const translated = i18n.t(messageKey as MessageKey);
  return translated === messageKey ? i18n.t("error.generic") : translated;
}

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
    });
  }
}
