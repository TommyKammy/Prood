import type { TaskReactionSummaryDto } from "@prood/contracts";
import {
  REACTION_EMOJIS,
  type ReactionEmoji,
  type TaskCommentId,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { isDialogEvent, isImeComposing } from "../ime.js";
import {
  addCommentReaction,
  addTaskReaction,
  fetchTaskReactions,
  removeCommentReaction,
  removeTaskReaction,
} from "../task-api.js";

export const REACTION_EMOJI_GLYPH: Readonly<Record<ReactionEmoji, string>> = {
  thumbs_up: "👍",
  heart: "❤️",
  celebrate: "🎉",
  eyes: "👀",
  rocket: "🚀",
  laugh: "😄",
  check: "✅",
  thinking: "🤔",
};

const REACTION_LABEL_KEY: Readonly<Record<ReactionEmoji, MessageKey>> = {
  thumbs_up: "reactions.emoji.thumbs_up",
  heart: "reactions.emoji.heart",
  celebrate: "reactions.emoji.celebrate",
  eyes: "reactions.emoji.eyes",
  rocket: "reactions.emoji.rocket",
  laugh: "reactions.emoji.laugh",
  check: "reactions.emoji.check",
  thinking: "reactions.emoji.thinking",
};

function formatReactionTooltip(
  t: (key: MessageKey, params?: Record<string, string | number>) => string,
  summary: TaskReactionSummaryDto,
): string {
  const label = t(REACTION_LABEL_KEY[summary.emoji]);
  if (summary.sampleUsers.length === 0) return label;
  const names = summary.sampleUsers.map((u) => u.displayName);
  const remaining = summary.count - names.length;
  const who =
    remaining > 0
      ? `${names.join(", ")} ${t("reactions.andMore", { count: remaining })}`
      : names.join(", ");
  return `${label}: ${who}`;
}

export interface TaskReactionsStoreOptions {
  taskId: TaskPublicId;
  getWorkspaceId: () => WorkspaceId;
  canWrite: () => boolean;
  isDeleted: () => boolean;
  isDestroyed: () => boolean;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  onError?: (message: string) => void;
}

/**
 * Shared reaction state store for a task and all of its non-deleted comments.
 * Loads both scopes in a single GET request and tracks per-scope mutation
 * sequence counters so an authoritative mutation only overrides its own scope
 * while still allowing an overlapping GET to populate unrelated scopes.
 */
export class TaskReactionsStore {
  private taskReactions: TaskReactionSummaryDto[] = [];
  private commentReactions = new Map<string, TaskReactionSummaryDto[]>();
  private loaded = false;
  private loadError = false;
  private loadSeq = 0;
  private taskMutationSeq = 0;
  private commentMutationSeqs = new Map<string, number>();
  private busyKeys = new Set<string>();
  private listeners = new Set<() => void>();

  constructor(private readonly opts: TaskReactionsStoreOptions) {}

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  isLoaded(): boolean {
    return this.loaded;
  }

  hasError(): boolean {
    return this.loadError;
  }

  isBusy(commentId?: TaskCommentId): boolean {
    return this.busyKeys.has(commentId ?? "__task__");
  }

  getTaskReactions(): readonly TaskReactionSummaryDto[] {
    return this.taskReactions;
  }

  getCommentReactions(commentId: TaskCommentId): readonly TaskReactionSummaryDto[] {
    return this.commentReactions.get(commentId) ?? [];
  }

  async load(): Promise<void> {
    if (this.opts.isDestroyed() || this.opts.isDeleted()) return;
    const seq = ++this.loadSeq;
    const startTaskMutationSeq = this.taskMutationSeq;
    const startCommentMutationSeqs = new Map(this.commentMutationSeqs);
    const res = await fetchTaskReactions(
      this.opts.taskId,
      this.opts.getWorkspaceId(),
    );
    if (this.opts.isDestroyed() || seq !== this.loadSeq) return;
    if (!res.ok) {
      this.loadError = true;
      this.notify();
      return;
    }
    if (this.taskMutationSeq === startTaskMutationSeq) {
      this.taskReactions = Array.isArray(res.data.taskReactions)
        ? res.data.taskReactions
        : [];
    }
    const nextComments = new Map<string, TaskReactionSummaryDto[]>();
    if (res.data.commentReactions && typeof res.data.commentReactions === "object") {
      for (const [id, list] of Object.entries(res.data.commentReactions)) {
        const currentSeq = this.commentMutationSeqs.get(id) ?? 0;
        const startSeq = startCommentMutationSeqs.get(id) ?? 0;
        if (currentSeq === startSeq && Array.isArray(list) && list.length > 0) {
          nextComments.set(id, list);
        }
      }
    }
    for (const [id, existing] of this.commentReactions.entries()) {
      const currentSeq = this.commentMutationSeqs.get(id) ?? 0;
      const startSeq = startCommentMutationSeqs.get(id) ?? 0;
      if (currentSeq !== startSeq && existing.length > 0) {
        nextComments.set(id, existing);
      }
    }
    this.commentReactions = nextComments;
    this.loaded = true;
    this.loadError = false;
    this.notify();
  }

  async toggleTaskReaction(emoji: ReactionEmoji): Promise<boolean> {
    if (!this.opts.canWrite() || this.opts.isDeleted() || this.opts.isDestroyed()) {
      return false;
    }
    const key = "__task__";
    if (this.busyKeys.has(key)) return false;
    const currentlyReacted = this.taskReactions.some(
      (r) => r.emoji === emoji && r.reactedByMe,
    );
    this.busyKeys.add(key);
    this.notify();
    try {
      const res = currentlyReacted
        ? await removeTaskReaction(this.opts.taskId, emoji, this.opts.getWorkspaceId())
        : await addTaskReaction(this.opts.taskId, emoji, this.opts.getWorkspaceId());
      if (this.opts.isDestroyed()) return false;
      if (!res.ok) {
        this.loadError = true;
        this.opts.onError?.(this.opts.t("reactions.retry"));
        return false;
      }
      // Advance only the task scope counter so a pending GET still populates comments.
      this.taskMutationSeq += 1;
      this.taskReactions = res.data.reactions;
      if (this.loaded) {
        this.loadError = false;
      }
      return true;
    } finally {
      this.busyKeys.delete(key);
      if (!this.opts.isDestroyed()) {
        this.notify();
      }
    }
  }

  async toggleCommentReaction(
    commentId: TaskCommentId,
    emoji: ReactionEmoji,
  ): Promise<boolean> {
    if (!this.opts.canWrite() || this.opts.isDeleted() || this.opts.isDestroyed()) {
      return false;
    }
    if (this.busyKeys.has(commentId)) return false;
    const existing = this.commentReactions.get(commentId) ?? [];
    const currentlyReacted = existing.some(
      (r) => r.emoji === emoji && r.reactedByMe,
    );
    this.busyKeys.add(commentId);
    this.notify();
    try {
      const res = currentlyReacted
        ? await removeCommentReaction(
            this.opts.taskId,
            commentId,
            emoji,
            this.opts.getWorkspaceId(),
          )
        : await addCommentReaction(
            this.opts.taskId,
            commentId,
            emoji,
            this.opts.getWorkspaceId(),
          );
      if (this.opts.isDestroyed()) return false;
      if (!res.ok) {
        this.loadError = true;
        this.opts.onError?.(this.opts.t("reactions.retry"));
        return false;
      }
      // Advance only this comment's scope counter so a pending GET still populates task and other comments.
      this.commentMutationSeqs.set(
        commentId,
        (this.commentMutationSeqs.get(commentId) ?? 0) + 1,
      );
      if (res.data.reactions.length > 0) {
        this.commentReactions.set(commentId, res.data.reactions);
      } else {
        this.commentReactions.delete(commentId);
      }
      if (this.loaded) {
        this.loadError = false;
      }
      return true;
    } finally {
      this.busyKeys.delete(commentId);
      if (!this.opts.isDestroyed()) {
        this.notify();
      }
    }
  }
}

export interface ReactionBarSource {
  subscribe: (listener: () => void) => () => void;
  getReactions: () => readonly TaskReactionSummaryDto[];
  isBusy: () => boolean;
  toggle: (emoji: ReactionEmoji) => Promise<boolean>;
  shouldShowRetry?: () => boolean;
  retry?: () => void;
  dataAttrs?: Record<string, string>;
  extraClass?: string;
}

export type ReactionBarOptions =
  | {
      store: TaskReactionsStore;
      commentId?: TaskCommentId;
      source?: undefined;
      canWrite: () => boolean;
      t: (key: MessageKey, params?: Record<string, string | number>) => string;
      onPickerOpenChange?: (open: boolean) => void;
    }
  | {
      source: ReactionBarSource;
      store?: undefined;
      commentId?: undefined;
      canWrite: () => boolean;
      t: (key: MessageKey, params?: Record<string, string | number>) => string;
      onPickerOpenChange?: (open: boolean) => void;
    };

/**
 * Accessible reaction chips + 8-emoji picker popover.
 * Handles outside pointerdown dismissal without detaching clicked buttons, and
 * restores focus across busy disabled renders.
 */
export class ReactionBarView {
  readonly element: HTMLElement;
  private readonly source: ReactionBarSource;
  private pickerOpen = false;
  private pickerEl: HTMLElement | null = null;
  private triggerEl: HTMLButtonElement | null = null;
  private pendingFocusSelector: string | null = null;
  private unsubscribe: (() => void) | null = null;
  private listenersAttached = false;
  private readonly onDocumentPointerDown: (ev: PointerEvent) => void;
  private readonly onDocumentKeyDown: (ev: KeyboardEvent) => void;

  constructor(private readonly opts: ReactionBarOptions) {
    this.source = opts.source ?? {
      subscribe: (listener) => opts.store.subscribe(listener),
      getReactions: () =>
        opts.commentId
          ? opts.store.getCommentReactions(opts.commentId)
          : opts.store.getTaskReactions(),
      isBusy: () => opts.store.isBusy(opts.commentId),
      toggle: (emoji) =>
        opts.commentId
          ? opts.store.toggleCommentReaction(opts.commentId, emoji)
          : opts.store.toggleTaskReaction(emoji),
      shouldShowRetry: () =>
        !opts.commentId && opts.store.hasError() && !opts.store.isLoaded(),
      retry: () => {
        void opts.store.load();
      },
      dataAttrs: opts.commentId
        ? { "data-comment-reactions": opts.commentId }
        : { "data-task-reactions": "true" },
      extraClass: opts.commentId
        ? "prood-reactions-bar-comment"
        : "prood-reactions-bar-task",
    };

    this.element = el("div", {
      cls: this.source.extraClass
        ? `prood-reactions-bar ${this.source.extraClass}`
        : "prood-reactions-bar",
      attrs: {
        role: "group",
        "aria-label": opts.t("reactions.label"),
        ...(this.source.dataAttrs ?? {}),
      },
    });

    this.onDocumentPointerDown = (ev: PointerEvent) => {
      if (!this.pickerOpen) return;
      const target = ev.target;
      if (target instanceof Node) {
        const path = typeof ev.composedPath === "function" ? ev.composedPath() : [];
        if (this.element.contains(target) || path.includes(this.element)) {
          return;
        }
      }
      // Close only the popover node without calling full render() so sibling
      // click handlers still receive their first click event.
      this.closePickerOnly();
    };

    this.onDocumentKeyDown = (ev: KeyboardEvent) => {
      if (!this.pickerOpen) return;
      if (isImeComposing(ev) || isDialogEvent(ev, this.pickerEl)) return;
      if (ev.key === "Escape") {
        ev.preventDefault();
        ev.stopPropagation();
        this.closePickerOnly();
        this.triggerEl?.focus();
      }
    };

    this.unsubscribe = this.source.subscribe(() => this.render());
    this.render();
  }

  private setGlobalListeners(active: boolean): void {
    if (typeof document === "undefined" || this.listenersAttached === active) {
      return;
    }
    this.listenersAttached = active;
    if (active) {
      document.addEventListener("pointerdown", this.onDocumentPointerDown, true);
      document.addEventListener("keydown", this.onDocumentKeyDown, true);
    } else {
      document.removeEventListener("pointerdown", this.onDocumentPointerDown, true);
      document.removeEventListener("keydown", this.onDocumentKeyDown, true);
    }
  }

  private closePickerOnly(): void {
    const wasOpen = this.pickerOpen;
    this.pickerOpen = false;
    this.setGlobalListeners(false);
    this.pickerEl?.remove();
    this.pickerEl = null;
    this.triggerEl?.setAttribute("aria-expanded", "false");
    if (wasOpen) {
      this.opts.onPickerOpenChange?.(false);
    }
  }

  isPickerOpen(): boolean {
    return this.pickerOpen;
  }

  private async toggleEmoji(emoji: ReactionEmoji, focusSelector: string): Promise<void> {
    this.pendingFocusSelector = focusSelector;
    this.closePickerOnly();
    await this.source.toggle(emoji);
  }

  render(): void {
    const canWrite = this.opts.canWrite();
    const busy = this.source.isBusy();
    const items = this.source.getReactions();

    const nodes: Node[] = [];

    for (const item of items) {
      const glyph = REACTION_EMOJI_GLYPH[item.emoji];
      const tooltip = formatReactionTooltip(this.opts.t, item);
      if (canWrite) {
        const chip = el(
          "button",
          {
            type: "button",
            cls: item.reactedByMe
              ? "prood-reaction-chip is-reacted"
              : "prood-reaction-chip",
            disabled: busy,
            attrs: {
              "data-reaction-chip": item.emoji,
              "aria-pressed": String(item.reactedByMe),
              "aria-label": `${tooltip} (${item.count})`,
              title: tooltip,
            },
            on: {
              click: () => {
                void this.toggleEmoji(
                  item.emoji,
                  `[data-reaction-chip="${item.emoji}"]`,
                );
              },
            },
          },
          el("span", { cls: "prood-reaction-glyph", text: glyph }),
          el("span", { cls: "prood-reaction-count", text: String(item.count) }),
        );
        nodes.push(chip);
      } else {
        const badge = el(
          "span",
          {
            cls: "prood-reaction-chip is-readonly",
            attrs: {
              "data-reaction-chip": item.emoji,
              "aria-label": `${tooltip} (${item.count})`,
              title: tooltip,
            },
          },
          el("span", { cls: "prood-reaction-glyph", text: glyph }),
          el("span", { cls: "prood-reaction-count", text: String(item.count) }),
        );
        nodes.push(badge);
      }
    }

    if (canWrite) {
      const wrap = el("div", { cls: "prood-reaction-add-wrap" });
      const trigger = el("button", {
        type: "button",
        cls: "prood-reaction-add-btn",
        disabled: busy,
        text: this.element.hasAttribute("data-task-reactions") ? "☺" : "＋",
        attrs: {
          "data-reaction-add": "true",
          "aria-haspopup": "menu",
          "aria-expanded": String(this.pickerOpen),
          "aria-label": this.opts.t("reactions.add"),
          title: this.opts.t("reactions.add"),
        },
        on: {
          click: () => {
            if (this.pickerOpen) {
              this.closePickerOnly();
            } else {
              this.pickerOpen = true;
              this.render();
              this.pickerEl
                ?.querySelector<HTMLButtonElement>("[data-reaction-pick]")
                ?.focus();
              this.opts.onPickerOpenChange?.(true);
            }
          },
        },
      });
      this.triggerEl = trigger;
      wrap.append(trigger);

      if (this.pickerOpen) {
        const menu = el("div", {
          cls: "prood-reaction-picker",
          attrs: {
            role: "menu",
            "aria-label": this.opts.t("reactions.pick"),
            "data-reaction-picker": "true",
          },
        });
        for (const emoji of REACTION_EMOJIS) {
          const label = this.opts.t(REACTION_LABEL_KEY[emoji]);
          const itemBtn = el("button", {
            type: "button",
            cls: "prood-reaction-pick-btn",
            text: REACTION_EMOJI_GLYPH[emoji],
            attrs: {
              role: "menuitem",
              "data-reaction-pick": emoji,
              "aria-label": label,
              title: label,
            },
            on: {
              click: () => {
                void this.toggleEmoji(
                  emoji,
                  `[data-reaction-chip="${emoji}"]`,
                );
              },
            },
          });
          menu.append(itemBtn);
        }
        this.pickerEl = menu;
        wrap.append(menu);
        this.setGlobalListeners(true);
        const rect = trigger.getBoundingClientRect();
        if (typeof window !== "undefined" && rect.left + 280 > window.innerWidth) {
          menu.classList.add("is-align-end");
        }
      } else {
        this.pickerEl = null;
        this.setGlobalListeners(false);
      }
      nodes.push(wrap);
    } else {
      const wasOpen = this.pickerOpen;
      this.pickerOpen = false;
      this.triggerEl = null;
      this.pickerEl = null;
      this.setGlobalListeners(false);
      if (wasOpen) {
        this.opts.onPickerOpenChange?.(false);
      }
    }

    if (this.source.shouldShowRetry?.() && this.source.retry) {
      const retryFn = this.source.retry;
      const retry = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        text: this.opts.t("reactions.retry"),
        attrs: { "data-reaction-retry": "true" },
        on: { click: () => retryFn() },
      });
      nodes.push(retry);
    }

    this.element.replaceChildren(...nodes);

    if (!busy && this.pendingFocusSelector) {
      const sel = this.pendingFocusSelector;
      this.pendingFocusSelector = null;
      const focusTarget =
        this.element.querySelector<HTMLElement>(sel) ??
        this.element.querySelector<HTMLElement>("[data-reaction-add]");
      focusTarget?.focus();
    }
  }

  destroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.pickerOpen = false;
    this.setGlobalListeners(false);
    this.pickerEl = null;
    this.triggerEl = null;
  }
}
