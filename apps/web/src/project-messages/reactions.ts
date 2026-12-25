import type { TaskReactionSummaryDto } from "@prood/contracts";
import type { ProjectMessageId, ProjectMessageReplyId, ReactionEmoji } from "@prood/domain";
import {
  addProjectMessageReaction,
  addProjectMessageReplyReaction,
  removeProjectMessageReaction,
  removeProjectMessageReplyReaction,
} from "../messages-api.js";
import { ReactionBarView, type ReactionBarSource } from "../task-pane/reactions-bar.js";
import type { MessageContext } from "./context.js";

function makeSimpleReactionSource(opts: {
  getReactions: () => readonly TaskReactionSummaryDto[];
  isBusy: () => boolean;
  onToggle: (emoji: ReactionEmoji) => Promise<boolean>;
  dataAttrs: Record<string, string>;
}): { source: ReactionBarSource; notify: () => void } {
  const listeners = new Set<() => void>();
  return {
    source: {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getReactions: opts.getReactions,
      isBusy: opts.isBusy,
      toggle: opts.onToggle,
      dataAttrs: opts.dataAttrs,
    },
    notify: () => {
      for (const l of listeners) l();
    },
  };
}

export function createMessageReactions(context: MessageContext, options: {
  getSelectedId: () => ProjectMessageId | null;
  getReactions: (replyId?: ProjectMessageReplyId) => TaskReactionSummaryDto[];
  onChange: (reactions: TaskReactionSummaryDto[], replyId?: ProjectMessageReplyId) => void;
  flushRefresh: () => void;
}) {
  const { t, canWrite, feedback, projectId } = context;
  const busy = new Set<string>();
  const bars = new Map<string, { view: ReactionBarView; notify: () => void }>();

  const render = (messageId: ProjectMessageId, replyId?: ProjectMessageReplyId) => {
    const key = replyId ? `reply:${replyId}` : `msg:${messageId}`;
    const getReactions = () => options.getReactions(replyId);
    const toggle = async (emoji: ReactionEmoji) => {
      if (!canWrite() || busy.has(key) || options.getSelectedId() !== messageId) return false;
      const reacted = getReactions().some(r => r.emoji === emoji && r.reactedByMe);
      busy.add(key);
      bars.get(key)?.notify();
      try {
        const changeReply = reacted ? removeProjectMessageReplyReaction : addProjectMessageReplyReaction;
        const changeMessage = reacted ? removeProjectMessageReaction : addProjectMessageReaction;
        const result = replyId
          ? await changeReply(projectId, messageId, replyId, emoji)
          : await changeMessage(projectId, messageId, emoji);
        if (options.getSelectedId() !== messageId) return false;
        if (!result.ok) {
          feedback.error(t("messages.actionError"));
          return false;
        }
        options.onChange(result.data.reactions, replyId);
        return true;
      } finally {
        busy.delete(key);
        if (options.getSelectedId() === messageId) {
          bars.get(key)?.notify();
          options.flushRefresh();
        }
      }
    };

    const { source, notify } = makeSimpleReactionSource({
      getReactions,
      isBusy: () => busy.has(key),
      onToggle: toggle,
      dataAttrs: replyId ? { "data-reply-reactions": replyId } : { "data-message-reactions": messageId },
    });
    const view = new ReactionBarView({
      source,
      canWrite,
      t,
      onPickerOpenChange(open) {
        if (!open) queueMicrotask(options.flushRefresh);
      },
    });
    bars.set(key, { view, notify });
    return view.element;
  };

  return {
    render,
    isActive() {
      for (const [key, bar] of bars) {
        if (busy.has(key) || bar.view.isPickerOpen()) return true;
      }
      return false;
    },
    unmount() {
      for (const bar of bars.values()) bar.view.destroy();
      bars.clear();
    },
  };
}
