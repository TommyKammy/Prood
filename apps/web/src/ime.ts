/**
 * Keyboard helpers for guarding single-key shortcuts while an IME composition
 * is active, and for ignoring shortcuts typed into editable fields (including
 * Shadow DOM editors such as `<nobita-editor>`).
 */

export interface ImeKeyboardLike {
  isComposing?: boolean;
  keyCode?: number;
}

export interface ComposedKeyboardEventLike {
  target?: EventTarget | null;
  composedPath?: () => EventTarget[];
}

export function isImeComposing(event: ImeKeyboardLike | null | undefined): boolean {
  if (!event) return false;
  return event.isComposing === true || event.keyCode === 229;
}

export function isEditableTarget(target: EventTarget | null | undefined): boolean {
  if (!target || typeof target !== "object") return false;
  const candidate = target as {
    tagName?: unknown;
    isContentEditable?: unknown;
    getAttribute?: (name: string) => string | null;
  };
  const tag =
    typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
  if (
    tag === "INPUT" ||
    tag === "TEXTAREA" ||
    tag === "SELECT" ||
    tag === "NOBITA-EDITOR"
  ) {
    return true;
  }
  if (candidate.isContentEditable === true) {
    return true;
  }
  if (typeof candidate.getAttribute === "function") {
    const attr = candidate.getAttribute("contenteditable");
    if (attr !== null && attr.toLowerCase() !== "false") {
      return true;
    }
  }
  return false;
}

export function isEditableEvent(
  event: ComposedKeyboardEventLike | null | undefined,
): boolean {
  if (!event) return false;
  if (typeof event.composedPath === "function") {
    for (const node of event.composedPath()) {
      if (isEditableTarget(node)) {
        return true;
      }
    }
  }
  return isEditableTarget(event.target);
}

const DIALOG_OR_MENU_SELECTOR =
  "dialog, [role='dialog']:not([data-task-pane]), [role='menu'], [role='listbox']";

function isDialogOrMenuElement(
  target: EventTarget | null | undefined,
  exemptRoot?: EventTarget | null,
): boolean {
  if (!target || typeof target !== "object" || target === exemptRoot) {
    return false;
  }
  const candidate = target as {
    tagName?: unknown;
    getAttribute?: (name: string) => string | null;
    closest?: (selector: string) => Element | null;
  };
  const tag =
    typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
  if (tag === "DIALOG") {
    return true;
  }
  if (typeof candidate.getAttribute === "function") {
    const role = candidate.getAttribute("role");
    if ((role === "dialog" && candidate.getAttribute("data-task-pane") === null) ||
        role === "menu" || role === "listbox") {
      return true;
    }
  }
  if (typeof candidate.closest === "function") {
    const matched = candidate.closest(DIALOG_OR_MENU_SELECTOR);
    return matched !== null && matched !== exemptRoot;
  }
  return false;
}

export function isDialogEvent(
  event: ComposedKeyboardEventLike | null | undefined,
  exemptRoot?: EventTarget | null,
): boolean {
  if (!event) return false;
  if (typeof event.composedPath === "function") {
    for (const node of event.composedPath()) {
      if (isDialogOrMenuElement(node, exemptRoot)) {
        return true;
      }
    }
  }
  return isDialogOrMenuElement(event.target, exemptRoot);
}
