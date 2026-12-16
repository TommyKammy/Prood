import type { ProjectMemberDto } from "@prood/contracts";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { isImeComposing } from "../ime.js";

const MAX_MENTION_QUERY_SCAN = 80;
const MENTION_BOUNDARY_PREV_CHAR = /^[A-Za-z0-9._+-]$/;

export interface MentionQueryMatch {
  start: number;
  end: number;
  query: string;
}

/**
 * Detects an active `@query` mention token ending at `caret`, matching backend
 * `extractMentionIdentifiers` token-start rules so email addresses such as
 * `alice@example.com` do not open mention suggestions mid-address.
 */
export function detectMentionQuery(
  text: string,
  caret: number,
): MentionQueryMatch | null {
  if (typeof text !== "string" || caret < 1 || caret > text.length) {
    return null;
  }
  const minIndex = Math.max(0, caret - MAX_MENTION_QUERY_SCAN);
  for (let i = caret - 1; i >= minIndex; i -= 1) {
    const ch = text[i]!;
    if (/\s/.test(ch)) {
      return null;
    }
    if (ch === "@") {
      if (i > 0 && MENTION_BOUNDARY_PREV_CHAR.test(text[i - 1]!)) {
        return null;
      }
      return {
        start: i,
        end: caret,
        query: text.slice(i + 1, caret),
      };
    }
  }
  return null;
}

/**
 * Filters active project members (`effectiveRole !== null`) matching `query` by
 * display name or email, ranking prefix matches first.
 */
export function filterMentionCandidates(
  members: readonly ProjectMemberDto[],
  query: string,
  limit = 8,
): ProjectMemberDto[] {
  const q = query.trim().toLocaleLowerCase("en-US");
  const active = members.filter((member) => member.effectiveRole !== null);
  const matched =
    q === ""
      ? [...active]
      : active.filter((member) => {
          const name = member.displayName.toLocaleLowerCase("en-US");
          const email = member.email.toLocaleLowerCase("en-US");
          return name.includes(q) || email.includes(q);
        });

  matched.sort((a, b) => {
    if (q !== "") {
      const aName = a.displayName.toLocaleLowerCase("en-US");
      const bName = b.displayName.toLocaleLowerCase("en-US");
      const aEmail = a.email.toLocaleLowerCase("en-US");
      const bEmail = b.email.toLocaleLowerCase("en-US");
      const aPrefix = aName.startsWith(q) || aEmail.startsWith(q) ? 0 : 1;
      const bPrefix = bName.startsWith(q) || bEmail.startsWith(q) ? 0 : 1;
      if (aPrefix !== bPrefix) return aPrefix - bPrefix;
    }
    if (a.displayName !== b.displayName) {
      return a.displayName.localeCompare(b.displayName);
    }
    return a.email.localeCompare(b.email);
  });

  return matched.slice(0, Math.max(1, limit));
}

/**
 * Replaces the active `@query` slice with `@email ` and returns the updated
 * text and caret offset.
 */
export function applyMentionSelection(
  text: string,
  start: number,
  end: number,
  member: Pick<ProjectMemberDto, "email">,
): { value: string; caret: number } {
  const safeStart = Math.max(0, Math.min(start, text.length));
  const safeEnd = Math.max(safeStart, Math.min(end, text.length));
  const suffix = text.slice(safeEnd);
  const insert = `@${member.email}${suffix.startsWith(" ") ? "" : " "}`;
  const value = `${text.slice(0, safeStart)}${insert}${suffix}`;
  const caret = safeStart + `@${member.email} `.length;
  return { value, caret };
}

export interface MentionPopoverOptions {
  textarea: HTMLTextAreaElement;
  host: HTMLElement;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  getMembers: () => readonly ProjectMemberDto[];
  isDisabled: () => boolean;
}

let nextMentionPopoverId = 0;

/**
 * Attaches an accessible `@mention` candidate listbox to a comment `<textarea>`
 * (including inside TimelineKit's open Shadow DOM) while respecting IME composition.
 */
export class MentionPopoverController {
  private readonly listboxId = `prood-mention-listbox-${++nextMentionPopoverId}`;
  private readonly popoverEl: HTMLElement;
  private composing = false;
  private destroyed = false;
  private activeMatch: MentionQueryMatch | null = null;
  private candidates: ProjectMemberDto[] = [];
  private activeIndex = 0;
  private dismissedStart: number | null = null;

  private readonly onCompositionStart = (): void => {
    this.composing = true;
    this.close();
  };

  private readonly onCompositionEnd = (): void => {
    this.composing = false;
    this.updateFromTextarea();
  };

  private readonly onInput = (): void => {
    if (this.composing) return;
    this.updateFromTextarea();
  };

  private readonly onPointerOrSelection = (): void => {
    if (this.composing) return;
    this.updateFromTextarea();
  };

  private readonly onKeyUp = (raw: Event): void => {
    const kb = raw as KeyboardEvent;
    if (
      this.composing ||
      isImeComposing(kb) ||
      kb.key === "ArrowUp" ||
      kb.key === "ArrowDown" ||
      kb.key === "Enter" ||
      kb.key === "Tab" ||
      kb.key === "Escape"
    ) {
      return;
    }
    this.updateFromTextarea();
  };

  private isInteractionBlocked(): boolean {
    const ta = this.opts.textarea;
    return this.destroyed || this.opts.isDisabled() || ta.disabled || ta.readOnly;
  }

  private readonly onKeyDown = (raw: Event): void => {
    if (!this.activeMatch) return;
    if (this.isInteractionBlocked()) {
      this.close();
      return;
    }
    const kb = raw as KeyboardEvent;
    if (this.composing || isImeComposing(kb)) {
      return;
    }
    if (kb.key === "Escape") {
      kb.preventDefault();
      kb.stopPropagation();
      this.dismissedStart = this.activeMatch.start;
      this.close();
      return;
    }
    if (this.candidates.length === 0) {
      return;
    }
    if (kb.key === "ArrowDown") {
      kb.preventDefault();
      kb.stopPropagation();
      this.activeIndex = (this.activeIndex + 1) % this.candidates.length;
      this.render();
      this.scrollActiveOptionIntoView();
      return;
    }
    if (kb.key === "ArrowUp") {
      kb.preventDefault();
      kb.stopPropagation();
      this.activeIndex =
        (this.activeIndex - 1 + this.candidates.length) % this.candidates.length;
      this.render();
      this.scrollActiveOptionIntoView();
      return;
    }
    const isPlainEnter =
      kb.key === "Enter" &&
      !kb.metaKey &&
      !kb.ctrlKey &&
      !kb.altKey &&
      !kb.shiftKey;
    const isPlainTab =
      kb.key === "Tab" && !kb.metaKey && !kb.ctrlKey && !kb.altKey;
    if (isPlainEnter || isPlainTab) {
      kb.preventDefault();
      kb.stopPropagation();
      const chosen =
        this.candidates[this.activeIndex] ?? this.candidates[0] ?? null;
      if (chosen) {
        this.acceptCandidate(chosen);
      }
    }
  };

  private readonly onBlur = (): void => {
    this.close();
  };

  constructor(private readonly opts: MentionPopoverOptions) {
    this.popoverEl = el("div", {
      id: this.listboxId,
      cls: "prood-mention-popover",
      attrs: {
        role: "listbox",
        "aria-label": opts.t("mention.listboxLabel"),
        "data-mention-popover": true,
        hidden: true,
      },
    });
    opts.host.replaceChildren(this.popoverEl);

    const ta = opts.textarea;
    ta.addEventListener("compositionstart", this.onCompositionStart);
    ta.addEventListener("compositionend", this.onCompositionEnd);
    ta.addEventListener("input", this.onInput);
    ta.addEventListener("click", this.onPointerOrSelection);
    ta.addEventListener("keyup", this.onKeyUp);
    ta.addEventListener("keydown", this.onKeyDown, true);
    ta.addEventListener("blur", this.onBlur);
  }

  refresh(): void {
    if (this.destroyed) return;
    if (this.isInteractionBlocked()) {
      this.close();
      return;
    }
    if (this.activeMatch) {
      this.updateFromTextarea();
    }
  }

  close(): void {
    this.activeMatch = null;
    this.candidates = [];
    this.activeIndex = 0;
    this.popoverEl.hidden = true;
    this.popoverEl.replaceChildren();
    this.clearTextareaAria();
  }

  private hasSameAriaRoot(): boolean {
    if (
      typeof this.opts.textarea.getRootNode === "function" &&
      typeof this.popoverEl.getRootNode === "function"
    ) {
      return this.opts.textarea.getRootNode() === this.popoverEl.getRootNode();
    }
    return true;
  }

  private clearTextareaAria(): void {
    const ta = this.opts.textarea;
    ta.removeAttribute("aria-expanded");
    ta.removeAttribute("aria-controls");
    ta.removeAttribute("aria-activedescendant");
  }

  private scrollActiveOptionIntoView(): void {
    const activeEl = this.popoverEl.querySelector<HTMLElement>(
      ".prood-mention-option.is-active",
    );
    activeEl?.scrollIntoView?.({ block: "nearest" });
  }

  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    const ta = this.opts.textarea;
    ta.removeEventListener("compositionstart", this.onCompositionStart);
    ta.removeEventListener("compositionend", this.onCompositionEnd);
    ta.removeEventListener("input", this.onInput);
    ta.removeEventListener("click", this.onPointerOrSelection);
    ta.removeEventListener("keyup", this.onKeyUp);
    ta.removeEventListener("keydown", this.onKeyDown, true);
    ta.removeEventListener("blur", this.onBlur);
    this.close();
    this.popoverEl.remove();
  }

  private updateFromTextarea(): void {
    if (this.isInteractionBlocked()) {
      this.close();
      return;
    }
    const ta = this.opts.textarea;
    const caret = ta.selectionStart ?? ta.value.length;
    const selectionEnd = ta.selectionEnd ?? caret;
    if (caret !== selectionEnd) {
      this.dismissedStart = null;
      this.close();
      return;
    }
    const match = detectMentionQuery(ta.value, caret);
    if (!match) {
      this.dismissedStart = null;
      this.close();
      return;
    }
    if (this.dismissedStart === match.start) {
      return;
    }
    this.dismissedStart = null;
    this.activeMatch = match;
    this.candidates = filterMentionCandidates(
      this.opts.getMembers(),
      match.query,
    );
    this.activeIndex = 0;
    this.render();
  }

  private acceptCandidate(member: ProjectMemberDto): void {
    if (!this.activeMatch || this.isInteractionBlocked()) {
      this.close();
      return;
    }
    const ta = this.opts.textarea;
    const match = detectMentionQuery(ta.value, ta.selectionStart);
    if (this.composing || ta.selectionEnd !== ta.selectionStart || !match ||
        match.start !== this.activeMatch.start || match.end !== this.activeMatch.end ||
        match.query !== this.activeMatch.query) {
      this.close();
      return;
    }
    const updated = applyMentionSelection(ta.value, match.start, match.end, member);
    const insertion = updated.value.slice(match.start, updated.value.length - (ta.value.length - match.end));
    this.dismissedStart = null;
    this.close();
    ta.focus();
    ta.setSelectionRange(match.start, match.end);
    // Native editing preserves the textarea undo stack and emits input.
    if (!ta.ownerDocument.execCommand?.("insertText", false, insertion)) {
      ta.setRangeText(insertion, match.start, match.end, "end");
      ta.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    }
    ta.setSelectionRange(updated.caret, updated.caret);
  }

  private render(): void {
    if (this.destroyed || !this.activeMatch) {
      this.close();
      return;
    }
    this.popoverEl.hidden = false;
    const ta = this.opts.textarea;
    if (this.candidates.length === 0) {
      this.popoverEl.setAttribute("role", "status");
      this.popoverEl.replaceChildren(
        el("p", {
          cls: "prood-mention-empty",
          attrs: { "data-mention-empty": true },
          text: this.opts.t("mention.empty"),
        }),
      );
      ta.setAttribute("aria-expanded", "false");
      ta.removeAttribute("aria-controls");
      ta.removeAttribute("aria-activedescendant");
      return;
    }
    this.popoverEl.setAttribute("role", "listbox");
    const activeOptionId = `${this.listboxId}-opt-${this.activeIndex}`;
    ta.setAttribute("aria-expanded", "true");
    if (this.hasSameAriaRoot()) {
      ta.setAttribute("aria-controls", this.listboxId);
      ta.setAttribute("aria-activedescendant", activeOptionId);
    } else {
      ta.removeAttribute("aria-controls");
      ta.removeAttribute("aria-activedescendant");
    }
    const nodes = this.candidates.map((member, index) => {
      const active = index === this.activeIndex;
      const isOoo = member.outOfOffice?.status === "active";
      return el(
        "button",
        {
          id: `${this.listboxId}-opt-${index}`,
          type: "button",
          cls: active ? "prood-mention-option is-active" : "prood-mention-option",
          attrs: {
            role: "option",
            tabindex: "-1",
            "aria-selected": String(active),
            "data-mention-option": member.email,
            "data-mention-user-id": member.userId,
          },
          on: {
            mousedown: (event) => {
              if ((event as MouseEvent).button !== 0) {
                return;
              }
              // Keep focus inside textarea so blur does not close before selection.
              event.preventDefault();
              this.acceptCandidate(member);
            },
            click: (event) => {
              event.preventDefault();
              this.acceptCandidate(member);
            },
          },
        },
        el("span", { cls: "prood-mention-name", text: member.displayName }),
        el(
          "span",
          { cls: "prood-mention-meta" },
          `@${member.email}`,
          isOoo
            ? el("span", {
                cls: "prood-mention-ooo",
                text: ` · ${this.opts.t("mention.oooTag")}`,
              })
            : null,
        ),
      );
    });
    this.popoverEl.replaceChildren(...nodes);
  }
}
