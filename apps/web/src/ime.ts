/**
 * Keyboard helpers for guarding single-key shortcuts while an IME composition
 * is active, and for ignoring shortcuts typed into editable fields.
 */

export interface ImeKeyboardLike {
  isComposing?: boolean;
  keyCode?: number;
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
  };
  const tag =
    typeof candidate.tagName === "string" ? candidate.tagName.toUpperCase() : "";
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  return candidate.isContentEditable === true;
}
