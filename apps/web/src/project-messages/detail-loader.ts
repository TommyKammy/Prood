import type {
  ProjectMessageDto,
  ProjectMessageReplyDto,
  TaskReactionSummaryDto,
} from "@prood/contracts";
import type { ProjectId, ProjectMessageId, ProjectMessageReplyId } from "@prood/domain";
import { getProjectMessageDetail } from "../messages-api.js";

type ReadMode = "select" | "silent" | "conflict";

interface DetailRead {
  id: ProjectMessageId;
  reactions?: TaskReactionSummaryDto[];
  replyReactions: Map<ProjectMessageReplyId, TaskReactionSummaryDto[]>;
}

// Only the newest read can commit. Reaction writes during that read win over
// the snapshot returned by GET, without keeping a history of visited threads.
export function createDetailLoader(projectId: ProjectId, options: {
  isEditing: () => boolean;
  onLoaded: (message: ProjectMessageDto, replies: ProjectMessageReplyDto[], render: boolean) => void;
  onError: (notFound: boolean) => void;
}) {
  let active: DetailRead | null = null;
  let pending: ProjectMessageId | null = null;

  const load = async (id: ProjectMessageId, mode: ReadMode) => {
    if (mode === "silent") {
      if (options.isEditing()) {
        pending = id;
        return;
      }
      pending = null;
    }
    const read: DetailRead = { id, replyReactions: new Map() };
    active = read;
    const res = await getProjectMessageDetail(projectId, id);
    if (active !== read) return;
    active = null;

    // Editing may have started after the request. Conflict reloads intentionally
    // update the version used by the open editor without changing its draft.
    const defer = mode !== "conflict" && options.isEditing();
    if (defer) {
      pending = id;
      if (mode === "silent" || !res.ok) return;
    }
    if (!res.ok) {
      if (mode === "select" || (mode === "silent" && res.status === 404)) {
        options.onError(res.status === 404);
      }
      return;
    }
    const { message, replies } = res.data;
    options.onLoaded(
      read.reactions ? { ...message, reactions: read.reactions } : message,
      replies.map(reply => {
        const reactions = read.replyReactions.get(reply.id);
        return reactions ? { ...reply, reactions } : reply;
      }),
      !defer,
    );
  };

  return {
    load,
    flush() {
      if (pending && !options.isEditing()) void load(pending, "silent");
    },
    invalidate() {
      active = null;
    },
    reset() {
      active = null;
      pending = null;
    },
    messageReacted(id: ProjectMessageId, reactions: TaskReactionSummaryDto[]) {
      if (active?.id === id) active.reactions = reactions;
    },
    replyReacted(id: ProjectMessageReplyId, reactions: TaskReactionSummaryDto[]) {
      active?.replyReactions.set(id, reactions);
    },
  };
}
