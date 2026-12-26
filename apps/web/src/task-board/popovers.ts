import { holdRender } from "../render-session.js";
import { isImeComposing } from "../ime.js";
import { type BoardContext } from "./context.js";

export function createBoardPopovers(ctx: BoardContext) {
  const { project, view } = ctx;

  const openPopovers = new Set<HTMLElement>();
  let releasePopoverHold: (() => void) | null = null;
  function bindBoardPopover(
    trigger: HTMLButtonElement,
    menu: HTMLElement,
  ): () => void {
    const startHolding = () => {
      openPopovers.add(menu);
      const holdTarget = menu.closest<HTMLElement>("[data-board-project]") ?? view.boardEl ?? menu;
      const release = holdRender(holdTarget, "menu");
      if (release) releasePopoverHold = release;
    };
    const stopHolding = () => {
      openPopovers.delete(menu);
      if (openPopovers.size === 0) {
        releasePopoverHold?.();
        releasePopoverHold = null;
      }
    };
    const close = () => {
      if (typeof menu.hidePopover === "function" && menu.matches(":popover-open")) {
        menu.hidePopover();
      }
      stopHolding();
    };
    const isMenuRole = menu.getAttribute("role") === "menu";
    const menuItems = () =>
      Array.from(
        menu.querySelectorAll<HTMLElement>(
          isMenuRole ? '[role="menuitem"]:not(:disabled)' : "button:not(:disabled), select:not(:disabled)",
        ),
      );
    const open = () => {
      if (typeof menu.showPopover !== "function") return;
      if (menu.matches(":popover-open")) {
        close();
        return;
      }
      const rect = trigger.getBoundingClientRect();
      menu.showPopover();
      const vw = typeof innerWidth === "number" ? innerWidth : 1024;
      const vh = typeof innerHeight === "number" ? innerHeight : 768;
      menu.style.left =
        Math.max(8, Math.min(rect.left, vw - menu.offsetWidth - 8)) + "px";
      menu.style.top =
        Math.max(8, Math.min(rect.bottom + 4, vh - menu.offsetHeight - 8)) + "px";
      trigger.setAttribute("aria-expanded", "true");
      menuItems()[0]?.focus({ preventScroll: true });
    };
    let dismissing = false;
    trigger.addEventListener("pointerdown", () => {
      dismissing = typeof menu.matches === "function" && menu.matches(":popover-open");
    });
    trigger.addEventListener("click", (event) => {
      event.stopPropagation();
      if (dismissing && event.detail) close();
      else open();
      dismissing = false;
    });
    menu.addEventListener("beforetoggle", (event) => {
      const state = (event as ToggleEvent).newState;
      const isOpen = state === "open";
      trigger.setAttribute("aria-expanded", String(isOpen));
      if (isOpen) {
        startHolding();
      } else {
        stopHolding();
      }
    });
    menu.addEventListener("click", (event) => event.stopPropagation());
    menu.addEventListener("focusout", (event) => {
      const next = (event as FocusEvent).relatedTarget;
      if (next instanceof Node && (menu.contains(next) || trigger.contains(next))) return;
      if (next && typeof menu.matches === "function" && menu.matches(":popover-open")) {
        close();
      }
    });
    menu.addEventListener("keydown", (event) => {
      if (isImeComposing(event)) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
        trigger.focus();
        return;
      }
      if (!isMenuRole) return;
      const items = menuItems();
      if (items.length === 0) return;
      const idx = items.indexOf(document.activeElement as HTMLElement);
      if (event.key === "ArrowDown") {
        event.preventDefault();
        items[(idx + 1 + items.length) % items.length]?.focus({ preventScroll: true });
      } else if (event.key === "ArrowUp") {
        event.preventDefault();
        items[(idx - 1 + items.length) % items.length]?.focus({ preventScroll: true });
      } else if (event.key === "Home") {
        event.preventDefault();
        items[0]?.focus({ preventScroll: true });
      } else if (event.key === "End") {
        event.preventDefault();
        items[items.length - 1]?.focus({ preventScroll: true });
      }
    });
    return close;
  }

  return { openPopovers, bindBoardPopover };
}

export type BoardPopovers = ReturnType<typeof createBoardPopovers>;
