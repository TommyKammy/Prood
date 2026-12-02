import {
  DEFAULT_SIDEBAR_WIDTH,
  clampSidebarWidth,
} from "@prood/domain";

/**
 * Applies the user's sidebar width through a Constructable Stylesheet so the
 * strict CSP (`style-src 'self'`) never needs inline `style` attributes or
 * `<style>` tags. Environments without Constructable Stylesheet support (for
 * example happy-dom in unit tests) safely no-op while the width remains
 * observable through `data-sidebar-width` on `<html>` and the sidebar itself.
 */

type AdoptableDocument = Document & {
  adoptedStyleSheets?: CSSStyleSheet[];
};

let sidebarSheet: CSSStyleSheet | null = null;
let currentSidebarWidth = DEFAULT_SIDEBAR_WIDTH;

function supportsConstructableStylesheets(doc: Document): boolean {
  return (
    typeof CSSStyleSheet !== "undefined" &&
    typeof CSSStyleSheet.prototype.replaceSync === "function" &&
    Array.isArray((doc as AdoptableDocument).adoptedStyleSheets)
  );
}

export function getAppliedSidebarWidth(): number {
  return currentSidebarWidth;
}

export function applySidebarWidth(width: number): number {
  const next = clampSidebarWidth(width);
  currentSidebarWidth = next;
  if (typeof document === "undefined") {
    return next;
  }
  const root = document.documentElement;
  if (!root) return next;
  root.setAttribute("data-sidebar-width", String(next));
  if (!supportsConstructableStylesheets(document)) {
    return next;
  }
  try {
    const doc = document as AdoptableDocument;
    if (!sidebarSheet) {
      sidebarSheet = new CSSStyleSheet();
      doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets ?? []), sidebarSheet];
    }
    sidebarSheet.replaceSync(
      `:root { --prood-sidebar-width: ${next}px; }`,
    );
  } catch {
    // A locked-down DOM can reject adoption; the data attribute still records
    // state and the CSS default remains usable.
    sidebarSheet = null;
  }
  return next;
}

export function applySidebarCollapsed(collapsed: boolean): void {
  if (typeof document === "undefined") return;
  document.documentElement?.setAttribute(
    "data-sidebar-collapsed",
    String(collapsed),
  );
}
