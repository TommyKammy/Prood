import type { ProjectOverviewDto } from "@prood/contracts";
import type { ProjectId } from "@prood/domain";
import { el } from "../dom.js";
import type { Translate } from "./shared.js";

function captureFocusState(root: HTMLElement): {
  selector: string;
  selectionStart: number | null;
  selectionEnd: number | null;
} | null {
  if (typeof document === "undefined") return null;
  const active = document.activeElement;
  if (!(active instanceof HTMLElement) || !root.contains(active)) return null;
  const attr = Array.from(active.attributes).find(
    (a) =>
      a.name.startsWith("data-overview-") &&
      a.name !== "data-overview-section",
  );
  if (!attr) return null;
  const selector =
    attr.value === "" || attr.value === "true"
      ? `[${attr.name}]`
      : `[${attr.name}="${attr.value.replace(/["\\]/g, "\\$&")}"]`;
  let selectionStart: number | null = null;
  let selectionEnd: number | null = null;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement
  ) {
    try {
      selectionStart = active.selectionStart;
      selectionEnd = active.selectionEnd;
    } catch {
      // Input types such as date/checkbox do not expose selection ranges.
    }
  }
  return { selector, selectionStart, selectionEnd };
}

function restoreFocusState(
  root: HTMLElement,
  saved: ReturnType<typeof captureFocusState>,
): void {
  if (!saved || typeof document === "undefined") return;
  const target = root.querySelector<HTMLElement>(saved.selector);
  if (!target || (target as HTMLButtonElement).disabled) return;
  target.focus({ preventScroll: true });
  if (
    saved.selectionStart !== null &&
    saved.selectionEnd !== null &&
    (target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement)
  ) {
    try {
      target.setSelectionRange(saved.selectionStart, saved.selectionEnd);
    } catch {
      // Ignore input types that reject selection restoration.
    }
  }
}

export function renderOverview(root: HTMLElement, state: {
  projectId: ProjectId;
  t: Translate;
  overview: ProjectOverviewDto | null;
  loading: boolean;
  loadError: string;
  saveError: string;
  overviewConflict: boolean;
  retry: (silent: boolean) => void;
  cards: (overview: ProjectOverviewDto) => { main: HTMLElement[]; rail: HTMLElement[] };
}): void {
  const { t, overview, loading, loadError, saveError, overviewConflict } = state;
  const savedFocus = captureFocusState(root);
  root.dataset.projectId = state.projectId;
  root.replaceChildren();

  if (loading && !overview) {
    root.append(
      el("p", {
        cls: "prood-overview-muted",
        text: t("overview.loading"),
      }),
    );
    return;
  }
  if (loadError && !overview) {
    root.append(
      el(
        "div",
        { cls: "prood-overview-error-banner", attrs: { role: "alert" } },
        el("span", { text: loadError }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.retry"),
          on: { click: () => state.retry(false) },
        }),
      ),
    );
    return;
  }
  if (!overview) return;

  if (overview.archived) {
    root.append(
      el("div", {
        cls: "prood-overview-readonly-banner",
        attrs: { "data-overview-archived": true },
        text: t("overview.archivedNotice"),
      }),
    );
  } else if (!overview.canManage) {
    root.append(
      el("div", {
        cls: "prood-overview-readonly-banner",
        attrs: { "data-overview-readonly": true },
        text: t("overview.viewerNotice"),
      }),
    );
  }

  if (overviewConflict) {
    root.append(
      el(
        "div",
        {
          cls: "prood-overview-conflict-banner",
          attrs: { role: "alert", "data-overview-conflict": true },
        },
        el("span", { text: t("overview.conflict") }),
        el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          text: t("overview.retry"),
          on: {
            click: () => state.retry(true),
          },
        }),
      ),
    );
  }

  if (saveError) {
    root.append(
      el("div", {
        cls: "prood-overview-error-banner",
        attrs: { role: "alert" },
        text: saveError,
      }),
    );
  }

  const { main, rail } = state.cards(overview);
  const mainCol = el("div", { cls: "prood-overview-main" }, ...main);
  const railCol = el("aside", { cls: "prood-overview-rail" }, ...rail);
  root.append(el("div", { cls: "prood-overview-grid" }, mainCol, railCol));
  restoreFocusState(root, savedFocus);
}
