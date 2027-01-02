import {
  CONTRACT_VERSION,
  type TaskReactionMutationResponse,
  type TaskReactionsResponse,
  type TaskReactionSummaryDto,
  type ToggleReactionRequest,
} from "@prood/contracts";
import {
  canReadProject,
  canWriteProjectTasks,
  isValidEntityId,
  isValidReactionEmoji,
  REACTION_EMOJIS,
  type AuditActorContext,
  type ReactionEmoji,
  type TaskCommentId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  TaskCommentReactionUserRow,
  TaskReactionUserRow,
  TransactionRepositories,
} from "../persistence.js";
import { fail, isPlainObject, type WorkRuntime, type WorkUseCaseResult } from "./shared.js";

const MAX_SAMPLE_USERS = 5;
const EMOJI_ORDER = new Map<ReactionEmoji, number>(
  REACTION_EMOJIS.map((emoji, index) => [emoji, index]),
);

function aggregateReactions(
  rows: ReadonlyArray<Pick<TaskReactionUserRow, "userId" | "displayName" | "emoji" | "createdAt">>,
  actorUserId: UserId | null,
): TaskReactionSummaryDto[] {
  const byEmoji = new Map<
    ReactionEmoji,
    {
      count: number;
      reactedByMe: boolean;
      sampleUsers: Array<{ id: UserId; displayName: string }>;
    }
  >();

  for (const row of rows) {
    let bucket = byEmoji.get(row.emoji);
    if (!bucket) {
      bucket = {
        count: 0,
        reactedByMe: false,
        sampleUsers: [],
      };
      byEmoji.set(row.emoji, bucket);
    }
    bucket.count += 1;
    if (actorUserId && row.userId === actorUserId) {
      bucket.reactedByMe = true;
    }
    if (bucket.sampleUsers.length < MAX_SAMPLE_USERS) {
      bucket.sampleUsers.push({
        id: row.userId,
        displayName: row.displayName,
      });
    }
  }

  return Array.from(byEmoji.entries())
    .sort((a, b) => (EMOJI_ORDER.get(a[0]) ?? 999) - (EMOJI_ORDER.get(b[0]) ?? 999))
    .map(([emoji, bucket]) => ({
      emoji,
      count: bucket.count,
      reactedByMe: bucket.reactedByMe,
      sampleUsers: bucket.sampleUsers,
    }));
}

function groupCommentReactions(
  rows: readonly TaskCommentReactionUserRow[],
  actorUserId: UserId | null,
): Record<string, TaskReactionSummaryDto[]> {
  const byComment = new Map<TaskCommentId, TaskCommentReactionUserRow[]>();
  for (const row of rows) {
    let list = byComment.get(row.commentId);
    if (!list) {
      list = [];
      byComment.set(row.commentId, list);
    }
    list.push(row);
  }
  const result: Record<string, TaskReactionSummaryDto[]> = {};
  for (const [commentId, commentRows] of byComment.entries()) {
    const summaries = aggregateReactions(commentRows, actorUserId);
    if (summaries.length > 0) {
      result[commentId] = summaries;
    }
  }
  return result;
}

export function createTaskReactionsUseCases(runtime: WorkRuntime) {
  const {
    deps,
    trackedUow,
    resolveTaskRefInTx,
    evaluateProjectAuthz,
    appendOutbox,
  } = runtime;

  async function resolveAuthorizedTask(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    taskRef: string,
    mode: "read" | "write" | "removeCommentReaction" | "removeTaskReaction" | "addCommentReaction",
    workspaceFilter?: WorkspaceId,
  ) {
    if (!actor.userId) {
      return {
        ok: false as const,
        result: fail<never>(401, "UNAUTHORIZED", "error.unauthorized") as Extract<
          WorkUseCaseResult<never>,
          { ok: false }
        >,
      };
    }
    const resolved = await resolveTaskRefInTx<never>(repos, actor, taskRef, {
      ...(workspaceFilter ? { workspaceId: workspaceFilter } : {}),
      ...(mode !== "read" ? { lockForWrite: true } : {}),
    });
    if (!resolved.found) {
      return {
        ok: false as const,
        result: resolved.failure as Extract<
          WorkUseCaseResult<never>,
          { ok: false }
        >,
      };
    }
    const { task, effectiveProject, role } = resolved.ctx;
    // Always check read access first (returning 404 on denial) to avoid
    // leaking task existence across workspaces or private projects.
    const readAuthz = await evaluateProjectAuthz(repos, actor, effectiveProject, {
      resourceType: "task",
      resourceId: task.id,
      resourceVersion: task.version,
      action: "read",
      legacyAllowed: canReadProject(role),
    });
    if (!readAuthz.allowed) {
      return {
        ok: false as const,
        result: fail<never>(404, "NOT_FOUND", "error.notFound") as Extract<
          WorkUseCaseResult<never>,
          { ok: false }
        >,
      };
    }
    if (mode !== "read") {
      const writeAuthz = await evaluateProjectAuthz(repos, actor, effectiveProject, {
        resourceType: "task",
        resourceId: task.id,
        resourceVersion: task.version,
        action: "write",
        legacyAllowed: canWriteProjectTasks(role),
      });
      if (!writeAuthz.allowed) {
        if (mode !== "write") {
          await appendOutbox(repos, {
            workspaceId: task.workspaceId, projectId: effectiveProject.id, actor,
            eventType: mode === "removeTaskReaction" ? "task.reaction.remove.denied"
              : mode === "addCommentReaction" ? "task.comment.reaction.add.denied" : "task.comment.reaction.remove.denied",
            action: mode === "removeTaskReaction" ? "task.reaction.remove"
              : mode === "addCommentReaction" ? "task.comment.reaction.add" : "task.comment.reaction.remove",
            outcome: "denied",
            targetType: "task", targetId: task.id,
            reasonCode: writeAuthz.deniedByDualEnforcement ? "ACCESSKIT_DUAL_DENY" : "FORBIDDEN", payload: {},
          });
        }
        return {
          ok: false as const,
          result: fail<never>(403, "FORBIDDEN", "error.forbidden") as Extract<
            WorkUseCaseResult<never>,
            { ok: false }
          >,
        };
      }
    }
    return {
      ok: true as const,
      task,
      project: effectiveProject,
      actorUserId: actor.userId,
    };
  }

  async function emitReactionUpdated(
    repos: TransactionRepositories,
    params: {
      workspaceId: WorkspaceId;
      projectId: typeof runtime extends never ? never : import("@prood/domain").ProjectId;
      actor: AuditActorContext;
      taskId: TaskPublicId;
      commentId?: TaskCommentId;
      action: "task.reaction.add" | "task.reaction.remove" | "task.comment.reaction.add" | "task.comment.reaction.remove";
    },
  ): Promise<void> {
    const isComment = params.commentId !== undefined;
    await appendOutbox(repos, {
      workspaceId: params.workspaceId,
      projectId: params.projectId,
      eventType: isComment ? "task.comment.reaction.updated" : "task.reaction.updated",
      action: params.action,
      outcome: "succeeded",
      actor: params.actor,
      targetType: isComment ? "comment" : "task",
      targetId: params.commentId ?? params.taskId,
      reasonCode: null,
      payload: isComment
        ? { taskId: params.taskId, commentId: params.commentId }
        : { taskId: params.taskId },
    });
  }

  return {
    async listTaskReactions(
      actor: AuditActorContext,
      taskRef: string,
      opts?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskReactionsResponse>> {
      const runRead = trackedUow.runReadOnly
        ? trackedUow.runReadOnly.bind(trackedUow)
        : trackedUow.run.bind(trackedUow);

      return runRead(async (repos) => {
        const ctx = await resolveAuthorizedTask(
          repos,
          actor,
          taskRef,
          "read",
          opts?.workspaceId,
        );
        if (!ctx.ok) return ctx.result;

        const [taskRows, commentRows] = await Promise.all([
          repos.taskReactions.listByTask(ctx.task.id),
          repos.taskReactions.listCommentReactionsByTask(ctx.task.id),
        ]);

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: ctx.task.id,
            taskReactions: aggregateReactions(taskRows, ctx.actorUserId),
            commentReactions: groupCommentReactions(commentRows, ctx.actorUserId),
          },
        };
      });
    },

    async addTaskReaction(
      actor: AuditActorContext,
      taskRef: string,
      body: ToggleReactionRequest & Record<string, unknown>,
      opts?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskReactionMutationResponse>> {
      if (!isPlainObject(body) || !isValidReactionEmoji(body.emoji)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const emoji = body.emoji;

      return trackedUow.run(async (repos) => {
        const ctx = await resolveAuthorizedTask(
          repos,
          actor,
          taskRef,
          "write",
          opts?.workspaceId,
        );
        if (!ctx.ok) return ctx.result;

        const inserted = await repos.taskReactions.addTaskReaction({
          taskId: ctx.task.id,
          workspaceId: ctx.project.workspaceId,
          userId: ctx.actorUserId,
          emoji,
          createdAt: deps.clock.now().toISOString(),
        });
        if (inserted) {
          await emitReactionUpdated(repos, {
            workspaceId: ctx.project.workspaceId,
            projectId: ctx.project.id,
            actor,
            taskId: ctx.task.id,
            action: "task.reaction.add",
          });
        }
        const rows = await repos.taskReactions.listByTask(ctx.task.id);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: ctx.task.id,
            emoji,
            reacted: true,
            reactions: aggregateReactions(rows, ctx.actorUserId),
          },
        };
      });
    },

    async removeTaskReaction(
      actor: AuditActorContext,
      taskRef: string,
      rawEmoji: string,
      opts?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskReactionMutationResponse>> {
      if (!isValidReactionEmoji(rawEmoji)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const emoji = rawEmoji;

      return trackedUow.run(async (repos) => {
        const ctx = await resolveAuthorizedTask(
          repos,
          actor,
          taskRef,
          "removeTaskReaction",
          opts?.workspaceId,
        );
        if (!ctx.ok) return ctx.result;

        const removed = await repos.taskReactions.removeTaskReaction({
          taskId: ctx.task.id,
          userId: ctx.actorUserId,
          emoji,
        });
        if (removed) {
          await emitReactionUpdated(repos, {
            workspaceId: ctx.project.workspaceId,
            projectId: ctx.project.id,
            actor,
            taskId: ctx.task.id,
            action: "task.reaction.remove",
          });
        }
        const rows = await repos.taskReactions.listByTask(ctx.task.id);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: ctx.task.id,
            emoji,
            reacted: false,
            reactions: aggregateReactions(rows, ctx.actorUserId),
          },
        };
      });
    },

    async addCommentReaction(
      actor: AuditActorContext,
      taskRef: string,
      commentId: string,
      body: ToggleReactionRequest & Record<string, unknown>,
      opts?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskReactionMutationResponse>> {
      if (!isValidEntityId("cmt", commentId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isPlainObject(body) || !isValidReactionEmoji(body.emoji)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const emoji = body.emoji;
      const typedCommentId = commentId as TaskCommentId;

      return trackedUow.run(async (repos) => {
        const ctx = await resolveAuthorizedTask(
          repos,
          actor,
          taskRef,
          "addCommentReaction",
          opts?.workspaceId,
        );
        if (!ctx.ok) return ctx.result;

        const comment = await repos.taskComments.findById(typedCommentId);
        if (
          !comment ||
          comment.taskId !== ctx.task.id ||
          comment.deletedAt !== null
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const inserted = await repos.taskReactions.addCommentReaction({
          commentId: typedCommentId,
          taskId: ctx.task.id,
          workspaceId: ctx.project.workspaceId,
          userId: ctx.actorUserId,
          emoji,
          createdAt: deps.clock.now().toISOString(),
        });
        if (inserted) {
          await emitReactionUpdated(repos, {
            workspaceId: ctx.project.workspaceId,
            projectId: ctx.project.id,
            actor,
            taskId: ctx.task.id,
            commentId: typedCommentId,
            action: "task.comment.reaction.add",
          });
        }
        const rows = await repos.taskReactions.listByComment(typedCommentId);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: ctx.task.id,
            commentId: typedCommentId,
            emoji,
            reacted: true,
            reactions: aggregateReactions(rows, ctx.actorUserId),
          },
        };
      });
    },

    async removeCommentReaction(
      actor: AuditActorContext,
      taskRef: string,
      commentId: string,
      rawEmoji: string,
      opts?: { workspaceId?: WorkspaceId },
    ): Promise<WorkUseCaseResult<TaskReactionMutationResponse>> {
      if (!isValidEntityId("cmt", commentId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (!isValidReactionEmoji(rawEmoji)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const emoji = rawEmoji;
      const typedCommentId = commentId as TaskCommentId;

      return trackedUow.run(async (repos) => {
        const ctx = await resolveAuthorizedTask(
          repos,
          actor,
          taskRef,
          "removeCommentReaction",
          opts?.workspaceId,
        );
        if (!ctx.ok) return ctx.result;

        const comment = await repos.taskComments.findById(typedCommentId);
        if (
          !comment ||
          comment.taskId !== ctx.task.id ||
          comment.deletedAt !== null
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const removed = await repos.taskReactions.removeCommentReaction({
          commentId: typedCommentId,
          userId: ctx.actorUserId,
          emoji,
        });
        if (removed) {
          await emitReactionUpdated(repos, {
            workspaceId: ctx.project.workspaceId,
            projectId: ctx.project.id,
            actor,
            taskId: ctx.task.id,
            commentId: typedCommentId,
            action: "task.comment.reaction.remove",
          });
        }
        const rows = await repos.taskReactions.listByComment(typedCommentId);
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: ctx.task.id,
            commentId: typedCommentId,
            emoji,
            reacted: false,
            reactions: aggregateReactions(rows, ctx.actorUserId),
          },
        };
      });
    },
  };
}
