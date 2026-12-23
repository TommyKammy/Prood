import type { AttachmentDto } from "@prood/contracts";
import type { AttachmentOwnerType } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";

export interface PreviewModalItem {
  attachment: AttachmentDto;
  ownerType?: AttachmentOwnerType;
  ownerId?: string;
  ownerTitle?: string;
  ownerIssueKey?: string | null;
}

export interface AttachmentPreviewModalOptions {
  items: readonly PreviewModalItem[];
  initialIndex: number;
  i18n: I18nInstance;
  opener?: HTMLElement | null;
  onOpenOwner?: (item: PreviewModalItem) => void;
}

export interface AttachmentPreviewModalHandle {
  close: () => void;
}

const OPENER_ATTRS = [
  "data-file-preview",
  "data-file-preview-thumb",
  "data-attachment-preview",
  "data-attachment-preview-thumb",
] as const;

function escapeAttr(val: string): string {
  return val.replace(/["\\]/g, "\\$&");
}

function captureOpenerSelector(opener?: HTMLElement | null): string | null {
  if (!opener) return null;
  for (const attr of OPENER_ATTRS) {
    const val = opener.getAttribute(attr);
    if (val !== null) {
      return `[${attr}="${escapeAttr(val)}"]`;
    }
  }
  return null;
}

function formatFileSize(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function isImeEvent(ev: KeyboardEvent): boolean {
  return ev.isComposing || ev.keyCode === 229;
}

function pdfPreviewUrl(url: string): string {
  return url.includes("?") ? `${url}&preview=inline` : `${url}?preview=inline`;
}

function focusEl(node: HTMLElement | null | undefined): void {
  if (!node || typeof node.focus !== "function") return;
  try {
    node.focus({ preventScroll: true });
  } catch {
    node.focus();
  }
}

const FOCUS_TRACK_ATTRS = [
  "data-preview-prev",
  "data-preview-next",
  "data-preview-zoom",
  "data-preview-open-owner",
  "data-preview-close",
] as const;

/**
 * Shared CSP-safe native `<dialog>` preview modal for verified inline images
 * and same-origin `application/pdf` (`?preview=inline`) attachments.
 * Zero inline `style` attributes are written.
 */
export function openAttachmentPreviewModal(
  options: AttachmentPreviewModalOptions,
): AttachmentPreviewModalHandle {
  const { items, i18n, opener, onOpenOwner } = options;
  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    i18n.t(key, params);

  if (items.length === 0 || typeof document === "undefined") {
    return { close: () => {} };
  }

  let index = Math.max(0, Math.min(items.length - 1, options.initialIndex));
  let zoomed = false;
  let closed = false;
  const openerSelector = captureOpenerSelector(opener);
  const events = new AbortController();
  const { signal } = events;

  const titleId = `prood-preview-title-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const dialog = el("dialog", {
    cls: "prood-attachment-preview-dialog",
    attrs: {
      "aria-modal": "true",
      "aria-labelledby": titleId,
      tabindex: "-1",
      "data-attachment-preview-dialog": true,
    },
  }) as HTMLDialogElement;

  const header = el("header", { cls: "prood-preview-header" });
  const body = el("div", { cls: "prood-preview-body" });
  const footer = el("footer", { cls: "prood-preview-nav" });
  const liveRegion = el("div", {
    cls: "prood-sr-only",
    attrs: {
      role: "status",
      "aria-live": "polite",
      "data-preview-live": true,
    },
  });
  dialog.append(header, body, footer, liveRegion);

  const close = (): void => {
    if (closed) return;
    closed = true;
    events.abort();
    try {
      if (dialog.open && typeof dialog.close === "function") {
        dialog.close();
      }
    } catch {
      // Ignore close errors in synthetic DOM environments.
    }
    dialog.remove();
    const returnTarget =
      opener && opener.isConnected
        ? opener
        : openerSelector
          ? document.querySelector<HTMLElement>(openerSelector)
          : null;
    focusEl(returnTarget);
  };

  const captureFocusedAttr = (): (typeof FOCUS_TRACK_ATTRS)[number] | null => {
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !dialog.contains(active)) {
      return null;
    }
    for (const attr of FOCUS_TRACK_ATTRS) {
      if (active.hasAttribute(attr)) return attr;
    }
    return null;
  };

  const restoreDialogFocus = (prevAttr: (typeof FOCUS_TRACK_ATTRS)[number] | null): void => {
    if (prevAttr) {
      const same = dialog.querySelector<HTMLButtonElement>(`[${prevAttr}]`);
      if (same && !same.disabled) {
        focusEl(same);
        return;
      }
      if (prevAttr === "data-preview-next") {
        const prev = dialog.querySelector<HTMLButtonElement>("[data-preview-prev]");
        if (prev && !prev.disabled) {
          focusEl(prev);
          return;
        }
      } else if (prevAttr === "data-preview-prev") {
        const next = dialog.querySelector<HTMLButtonElement>("[data-preview-next]");
        if (next && !next.disabled) {
          focusEl(next);
          return;
        }
      }
    }
    focusEl(dialog.querySelector<HTMLButtonElement>("[data-preview-close]") ?? dialog);
  };

  const renderCurrent = (announce = false): void => {
    const prevFocusAttr = captureFocusedAttr();
    const item = items[index]!;
    const att = item.attachment;
    const isPdf = att.mimeType === "application/pdf";
    const isImg = att.isInlineImage;

    const metaBits = [formatFileSize(att.sizeBytes), att.mimeType];
    if (item.ownerTitle) {
      metaBits.push(
        item.ownerIssueKey ? `${item.ownerIssueKey} ${item.ownerTitle}` : item.ownerTitle,
      );
    }

    const titleGroup = el(
      "div",
      { cls: "prood-preview-title-group" },
      el("h2", {
        cls: "prood-preview-title",
        attrs: { id: titleId },
        text: att.filename,
      }),
      el("span", { cls: "prood-preview-meta", text: metaBits.join(" · ") }),
    );

    const actions = el("div", { cls: "prood-preview-actions" });
    if (onOpenOwner && item.ownerType && item.ownerId) {
      const ownerBtn = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: { "data-preview-open-owner": item.ownerId },
        text: t("attachmentPreview.openOwner"),
        on: {
          click: () => {
            close();
            onOpenOwner(item);
          },
        },
      });
      actions.append(ownerBtn);
    }
    if (isImg) {
      const zoomBtn = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: {
          "data-preview-zoom": true,
          "aria-pressed": String(zoomed),
        },
        text: zoomed
          ? t("attachmentPreview.zoomOut")
          : t("attachmentPreview.zoomIn"),
        on: {
          click: () => {
            zoomed = !zoomed;
            const img = body.querySelector(".prood-preview-image");
            img?.classList.toggle("is-zoomed", zoomed);
            zoomBtn.setAttribute("aria-pressed", String(zoomed));
            zoomBtn.textContent = zoomed
              ? t("attachmentPreview.zoomOut")
              : t("attachmentPreview.zoomIn");
          },
        },
      });
      actions.append(zoomBtn);
    }
    const downloadLink = el("a", {
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: {
        href: att.url,
        download: att.filename,
        "data-preview-download": att.id,
      },
      text: t("attachmentPreview.download"),
    });
    const closeBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: {
        "data-preview-close": true,
        "aria-label": t("attachmentPreview.close"),
      },
      text: t("attachmentPreview.close"),
      on: { click: close },
    });
    actions.append(downloadLink, closeBtn);
    header.replaceChildren(titleGroup, actions);

    body.classList.toggle("is-pdf", isPdf);
    if (isImg) {
      const img = el("img", {
        cls: `prood-preview-image${zoomed ? " is-zoomed" : ""}`,
        attrs: {
          src: att.url,
          alt: att.filename,
          "data-preview-image": att.id,
        },
      });
      img.addEventListener("click", () => {
        zoomed = !zoomed;
        img.classList.toggle("is-zoomed", zoomed);
        const zoomBtn = header.querySelector<HTMLButtonElement>("[data-preview-zoom]");
        if (zoomBtn) {
          zoomBtn.setAttribute("aria-pressed", String(zoomed));
          zoomBtn.textContent = zoomed
            ? t("attachmentPreview.zoomOut")
            : t("attachmentPreview.zoomIn");
        }
      });
      body.replaceChildren(img);
    } else if (isPdf) {
      const frame = el("iframe", {
        cls: "prood-preview-pdf-frame",
        attrs: {
          src: pdfPreviewUrl(att.url),
          title: att.filename,
          "data-preview-pdf": att.id,
        },
      });
      const hint = el("p", {
        cls: "prood-preview-pdf-hint",
        text: t("attachmentPreview.pdfHint"),
      });
      body.replaceChildren(frame, hint);
    } else {
      const fallback = el(
        "div",
        { cls: "prood-preview-unsupported" },
        el("p", { text: t("attachmentPreview.unsupported") }),
        el("a", {
          cls: "prood-btn",
          attrs: { href: att.url, download: att.filename },
          text: t("attachmentPreview.download"),
        }),
      );
      body.replaceChildren(fallback);
    }

    if (items.length > 1) {
      footer.hidden = false;
      const prevBtn = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: index <= 0,
        attrs: { "data-preview-prev": true },
        text: t("attachmentPreview.prev"),
        on: {
          click: () => {
            if (index > 0) {
              index -= 1;
              zoomed = false;
              renderCurrent(true);
            }
          },
        },
      });
      const counter = el("span", {
        cls: "prood-count",
        attrs: { "data-preview-counter": true },
        text: t("attachmentPreview.counter", {
          current: index + 1,
          total: items.length,
        }),
      });
      const nextBtn = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled: index >= items.length - 1,
        attrs: { "data-preview-next": true },
        text: t("attachmentPreview.next"),
        on: {
          click: () => {
            if (index < items.length - 1) {
              index += 1;
              zoomed = false;
              renderCurrent(true);
            }
          },
        },
      });
      footer.replaceChildren(prevBtn, counter, nextBtn);
    } else {
      footer.hidden = true;
      footer.replaceChildren();
    }

    if (announce) {
      liveRegion.textContent = `${att.filename} (${index + 1} / ${items.length})`;
    }
    restoreDialogFocus(prevFocusAttr);
  };

  dialog.addEventListener(
    "cancel",
    (ev) => {
      ev.preventDefault();
      close();
    },
    { signal },
  );
  dialog.addEventListener(
    "click",
    (ev) => {
      if (ev.target === dialog) {
        close();
      }
    },
    { signal },
  );
  dialog.addEventListener(
    "keydown",
    (ev) => {
      if (isImeEvent(ev)) return;
      // M2: Keep all keystrokes (including Escape and single-key shortcuts) inside the open modal.
      ev.stopPropagation();
      if (ev.key === "Escape") {
        ev.preventDefault();
        close();
        return;
      }
      if (ev.metaKey || ev.ctrlKey || ev.altKey || ev.shiftKey) return;
      if (items.length <= 1) return;
      if (ev.key === "ArrowLeft" && index > 0) {
        ev.preventDefault();
        index -= 1;
        zoomed = false;
        renderCurrent(true);
      } else if (ev.key === "ArrowRight" && index < items.length - 1) {
        ev.preventDefault();
        index += 1;
        zoomed = false;
        renderCurrent(true);
      }
    },
    { signal },
  );

  document.body.append(dialog);

  if (typeof dialog.showModal === "function") {
    try {
      dialog.showModal();
    } catch {
      dialog.setAttribute("open", "");
    }
  } else {
    dialog.setAttribute("open", "");
  }

  renderCurrent(false);
  return { close };
}
