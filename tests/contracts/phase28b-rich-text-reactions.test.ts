import { guardRejectedWrite } from "./rejected-write.js";
import { raceOneEvent } from "./state-race.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
  createWorkflowApprovalUseCases,
} from "@prood/application";
import type {
  DbDriverKind,
  RealtimeChangeEventDto,
  TaskReactionsResponse,
} from "@prood/contracts";
import type { AuditActorContext, UserId, WorkspaceId } from "@prood/domain";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb =
  (process.env.PROOD_TEST_DB as DbDriverKind | undefined) ?? "sqlite";
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(`PROOD_TEST_DB must be "sqlite" or "postgres"`);
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

function humanActor(userId: UserId): AuditActorContext {
  return { userId, actorType: "user", channel: "web" };
}

async function setupHarness() {
  let db: KyselyBackedDatabaseClient;
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-p28b-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
    }
    const schema = `prood_p28b_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    await createPostgresSchema(connectionString, schema);
    db = createPostgresDatabase({ connectionString, schema });
    cleanups.push(async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schema);
    });
  }

  const clock = { now: () => new Date("2026-12-22T12:00:00.000Z") };
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });

  const mig = await db.migrate();
  expect(mig.currentVersion).toBe(90);
  await enableExampleDomainSignups(db);

  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
  });

  const realtime = createRealtimeUseCases({
    uow: db.uow,
    clock,
    idGenerator,
    authzEvaluator,
  });

  const wf = createWorkflowApprovalUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    authzEvaluator,
  });

  const auth = createBetterAuthAdapter({
    db,
    secret: "test-secret-phase28b-0123456789abcdef",
    baseURL: "http://prood.test",
    trustedOrigins: ["http://prood.test"],
    clock,
  });

  const app = createApp({
    clock,
    dbHealth: { driver: targetDb, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    authzEvaluator,
    workflowApprovals: wf,
    realtimeHub,
    trustedOrigins: ["http://prood.test"],
    routeRateLimit: false,
  });

  async function signUpAndLogin(
    email: string,
    name: string,
  ): Promise<{ userId: UserId; jar: string }> {
    const signUpRes = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "http://prood.test",
      },
      body: JSON.stringify({
        email,
        password: "Password123!",
        name,
      }),
    });
    expect(signUpRes.status).toBe(200);
    const cookie = signUpRes.headers.get("set-cookie") ?? "";
    const jar = cookie.split(";")[0]!;
    const meRes = await app.request("/api/v1/me", {
      headers: { Cookie: jar, Origin: "http://prood.test" },
    });
    expect(meRes.status).toBe(200);
    const meData = (await meRes.json()) as { user: { id: UserId } };
    return { userId: meData.user.id, jar };
  }

  const admin = await signUpAndLogin("admin-p28b@example.com", "Admin P28B");
  const member = await signUpAndLogin("member-p28b@example.com", "Member P28B");
  const viewer = await signUpAndLogin("viewer-p28b@example.com", "Viewer P28B");
  const outsider = await signUpAndLogin("outsider-p28b@example.com", "Outsider P28B");

  const nowIso = clock.now().toISOString();
  const wsId = idGenerator.next("wks") as WorkspaceId;
  const wsOtherId = idGenerator.next("wks") as WorkspaceId;
  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: wsId,
      name: "P28B WS",
      slug: `p28b-${wsId.slice(-6)}`,
      createdAt: nowIso,
    });
    await repos.workspaces.create({
      id: wsOtherId,
      name: "P28B Other WS",
      slug: `p28o-${wsOtherId.slice(-6)}`,
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: idGenerator.next("mbr"),
      workspaceId: wsId,
      userId: admin.userId,
      role: "admin",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: idGenerator.next("mbr"),
      workspaceId: wsId,
      userId: member.userId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: idGenerator.next("mbr"),
      workspaceId: wsId,
      userId: viewer.userId,
      role: "viewer",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: idGenerator.next("mbr"),
      workspaceId: wsOtherId,
      userId: admin.userId,
      role: "admin",
      createdAt: nowIso,
    });
  });

  const projRes = await work.createProject(humanActor(admin.userId), wsId, {
    name: "P28B Project",
    visibility: "workspace",
  });
  expect(projRes.ok).toBe(true);
  if (!projRes.ok) throw new Error("project create failed");
  const project = projRes.data.project;

  const privProjRes = await work.createProject(humanActor(admin.userId), wsId, {
    name: "P28B Private",
    visibility: "private",
  });
  expect(privProjRes.ok).toBe(true);
  if (!privProjRes.ok) throw new Error("private project create failed");
  const privateProject = privProjRes.data.project;

  const otherProjRes = await work.createProject(humanActor(admin.userId), wsOtherId, {
    name: "Other WS Project",
    visibility: "workspace",
  });
  expect(otherProjRes.ok).toBe(true);
  if (!otherProjRes.ok) throw new Error("other ws project create failed");
  const otherProject = otherProjRes.data.project;

  async function req<T>(
    jar: string,
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; data: T }> {
    const res = await app.request(path, {
      method,
      headers: {
        Cookie: jar,
        Origin: "http://prood.test",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    return {
      status: res.status,
      data: (text ? JSON.parse(text) : {}) as T,
    };
  }

  return {
    db,
    work,
    realtime,
    authzEvaluator,
    clock,
    idGenerator,
    realtimeHub,
    wsId,
    wsOtherId,
    project,
    privateProject,
    otherProject,
    adminUserId: admin.userId,
    memberUserId: member.userId,
    viewerUserId: viewer.userId,
    outsiderUserId: outsider.userId,
    adminJar: admin.jar,
    memberJar: member.jar,
    viewerJar: viewer.jar,
    outsiderJar: outsider.jar,
    req,
  };
}

async function seedAttachment(
  h: Awaited<ReturnType<typeof setupHarness>>,
  input: {
    workspaceId: WorkspaceId;
    projectId: typeof h.project.id;
    ownerId: string;
    isInlineImage: boolean;
    ready: boolean;
  },
) {
  const attId = h.idGenerator.next("att");
  const nowIso = h.clock.now().toISOString();
  await h.db.uow.run(async (repos) => {
    await repos.attachments.createUploading({
      id: attId,
      workspaceId: input.workspaceId,
      projectId: input.projectId,
      ownerType: "task",
      ownerId: input.ownerId,
      storageKey: `ws/${input.workspaceId}/att/${attId}`,
      filename: input.isInlineImage ? "img.png" : "doc.pdf",
      declaredMime: input.isInlineImage ? "image/png" : "application/pdf",
      verifiedMime: input.isInlineImage ? "image/png" : "application/pdf",
      isInlineImage: input.isInlineImage,
      sizeBytes: 128,
      sha256: "a".repeat(64),
      uploadedBy: h.adminUserId,
      idempotencyActorId: null,
      idempotencyKey: null,
      createdAt: nowIso,
    });
    if (input.ready) {
      await repos.attachments.markReadyFromUploading(attId, nowIso);
    }
  });
  return attId;
}

describe(`Phase 28 PR-B (${targetDb})`, () => {
  it("enforces ADR-0004 media validation across tasks, comments, timeline submits, updates, and opaque private-project errors", async () => {
    const h = await setupHarness();
    const nowIso = h.clock.now().toISOString();

    const taskRes = await h.work.createTask(humanActor(h.adminUserId), h.project.id, {
      title: "Valid task",
      description: "Initial plain description",
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;
    const task = taskRes.data.task;

    const privTaskRes = await h.work.createTask(
      humanActor(h.adminUserId),
      h.privateProject.id,
      { title: "Private task" },
    );
    expect(privTaskRes.ok).toBe(true);
    if (!privTaskRes.ok) return;

    const otherWsTaskRes = await h.work.createTask(
      humanActor(h.adminUserId),
      h.otherProject.id,
      { title: "Other WS task" },
    );
    expect(otherWsTaskRes.ok).toBe(true);
    if (!otherWsTaskRes.ok) return;

    // External & data: URLs rejected on task create & update
    const badCreate = await h.work.createTask(humanActor(h.adminUserId), h.project.id, {
      title: "Bad img task",
      description: "![ext](https://evil.example/tracker.png)",
    });
    expect(badCreate.ok).toBe(false);
    if (!badCreate.ok) {
      expect(badCreate.status).toBe(422);
      expect(badCreate.code).toBe("INVALID_MEDIA_REFERENCE");
    }

    const badDataUri = await h.work.updateTask(humanActor(h.adminUserId), task.id, {
      description: "![inline](data:image/png;base64,iVBORw0KGgo=)",
      expectedVersion: task.version,
    });
    expect(badDataUri.ok).toBe(false);
    if (!badDataUri.ok) {
      expect(badDataUri.status).toBe(422);
      expect(badDataUri.code).toBe("INVALID_MEDIA_REFERENCE");
    }

    // Seed attachments
    const validAttId = await seedAttachment(h, {
      workspaceId: h.wsId,
      projectId: h.project.id,
      ownerId: task.id,
      isInlineImage: true,
      ready: true,
    });
    const uploadingAttId = await seedAttachment(h, {
      workspaceId: h.wsId,
      projectId: h.project.id,
      ownerId: task.id,
      isInlineImage: true,
      ready: false,
    });
    const nonImgAttId = await seedAttachment(h, {
      workspaceId: h.wsId,
      projectId: h.project.id,
      ownerId: task.id,
      isInlineImage: false,
      ready: true,
    });
    const privPdfAttId = await seedAttachment(h, {
      workspaceId: h.wsId,
      projectId: h.privateProject.id,
      ownerId: privTaskRes.data.task.id,
      isInlineImage: false,
      ready: true,
    });
    const otherWsAttId = await seedAttachment(h, {
      workspaceId: h.wsOtherId,
      projectId: h.otherProject.id,
      ownerId: otherWsTaskRes.data.task.id,
      isInlineImage: true,
      ready: true,
    });

    // Reject uploading, non-inline PDF, cross-workspace, and private-project PDF (opaque message!)
    for (const attId of [uploadingAttId, nonImgAttId, otherWsAttId]) {
      const r = await h.work.updateTask(humanActor(h.adminUserId), task.id, {
        description: `![x](/api/v1/attachments/${attId})`,
        expectedVersion: task.version,
      });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.status).toBe(422);
        expect(r.code).toBe("INVALID_MEDIA_REFERENCE");
      }
    }

    // Private-project non-image PDF probed by member must NOT reveal "not a verified inline image"
    const probeRes = await h.work.updateTask(humanActor(h.memberUserId), task.id, {
      description: `![probe](/api/v1/attachments/${privPdfAttId})`,
      expectedVersion: task.version,
    });
    expect(probeRes.ok).toBe(false);
    if (!probeRes.ok) {
      expect(probeRes.status).toBe(422);
      expect(probeRes.code).toBe("INVALID_MEDIA_REFERENCE");
      expect(String(probeRes.details?.reason ?? "")).toContain("is unavailable");
    }

    // Valid inline image succeeds on task & comment
    const okUpdate = await h.work.updateTask(humanActor(h.adminUserId), task.id, {
      description: `![ok](/api/v1/attachments/${validAttId})`,
      expectedVersion: task.version,
    });
    expect(okUpdate.ok).toBe(true);
    if (!okUpdate.ok) return;

    const okComment = await h.work.createTaskComment(
      humanActor(h.memberUserId),
      task.id,
      { body: `Screenshot ![ok](/api/v1/attachments/${validAttId})` },
    );
    expect(okComment.ok).toBe(true);
    if (!okComment.ok) return;

    // Soft-delete attachment: editing text while preserving existing ref still succeeds on task & comment
    await h.db.uow.run(async (repos) => {
      await repos.attachments.softDelete({ id: validAttId, deletedAt: nowIso });
    });
    expect(
      (
        await h.work.updateTask(humanActor(h.adminUserId), task.id, {
          description: `Updated copy\n\n![ok](/api/v1/attachments/${validAttId})`,
          expectedVersion: okUpdate.data.task.version,
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await h.work.updateTaskComment(
          humanActor(h.memberUserId),
          task.id,
          okComment.data.comment.id,
          {
            body: `Edited comment\n![ok](/api/v1/attachments/${validAttId})`,
            expectedVersion: okComment.data.comment.version,
          },
        )
      ).ok,
    ).toBe(true);

    // updateTaskComment rejects newly introduced external image via HTTP (422)
    const badPatchHttp = await h.req(
      h.memberJar,
      "PATCH",
      `/api/v1/tasks/${task.id}/comments/${okComment.data.comment.id}?workspaceId=${h.wsId}`,
      {
        body: "![evil](https://evil.example/new.png)",
        expectedVersion: okComment.data.comment.version + 1,
      },
    );
    expect(badPatchHttp.status).toBe(422);

    // Recurring task completion preserves legacy/deleted image description without rolling back
    const recRes = await h.work.upsertTaskRecurrence(humanActor(h.adminUserId), task.id, {
      frequency: "daily",
      interval: 1,
      enabled: true,
    });
    expect(recRes.ok).toBe(true);
    const doneStatus = (
      await h.db.kysely
        .selectFrom("project_statuses")
        .select(["id"])
        .where("project_id", "=", h.project.id)
        .where("category", "=", "done")
        .executeTakeFirst()
    )?.id;
    const latestTask = await h.work.getTask(humanActor(h.adminUserId), task.id);
    expect(latestTask.ok).toBe(true);
    if (latestTask.ok && doneStatus) {
      const completeRes = await h.work.updateTask(humanActor(h.adminUserId), task.id, {
        statusId: doneStatus as never,
        completedAt: nowIso,
        expectedVersion: latestTask.data.task.version,
      });
      expect(completeRes.ok).toBe(true);
    }

    // Timeline submit rejects external images
    const badTimelineComment = await h.work.submitTaskTimelineComment(
      humanActor(h.memberUserId),
      task.id,
      {
        submissionId: `sub_${Date.now()}`,
        audience: "participants",
        body: { format: "plain", text: "![ext](https://evil.example/b.png)" },
      },
    );
    expect(badTimelineComment.ok).toBe(false);
    if (!badTimelineComment.ok) {
      expect(badTimelineComment.status).toBe(422);
      expect(badTimelineComment.code).toBe("INVALID_MEDIA_REFERENCE");
    }

    // AccessKit dual parity
    expect(h.authzEvaluator.getStatus().stats.evaluated).toBeGreaterThan(0);
    expect(h.authzEvaluator.getStatus().stats.mismatches).toBe(0);
  });

  it("enforces reactions authz (404 private-project/cross-tenant oracle guard, Viewer 403), comment DELETE, cascade delete, realtime ID-only SSE, and timeline exclusion", async () => {
    const h = await setupHarness();

    const taskRes = await h.work.createTask(humanActor(h.adminUserId), h.project.id, {
      title: "Reactions target task",
      description: "# Heading\n\n**Markdown** description",
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;
    const taskId = taskRes.data.task.id;

    const privTaskRes = await h.work.createTask(
      humanActor(h.adminUserId),
      h.privateProject.id,
      { title: "Private reactions task" },
    );
    expect(privTaskRes.ok).toBe(true);
    if (!privTaskRes.ok) return;
    const privTaskId = privTaskRes.data.task.id;

    // Existence oracle guard: private-project task write returns 404 (never 403)
    const verifyDeniedReactionsPost = await guardRejectedWrite(h.db, ["tasks", "task_comments", "task_reactions", "task_comment_reactions"], null);
    expect(
      (
        await h.req(
          h.memberJar,
          "POST",
          `/api/v1/tasks/${privTaskId}/reactions?workspaceId=${h.wsId}`,
          { emoji: "thumbs_up" },
        )
      ).status,
    ).toBe(404);
    await verifyDeniedReactionsPost();
    expect(
      (
        await h.req(
          h.outsiderJar,
          "POST",
          `/api/v1/tasks/${taskId}/reactions?workspaceId=${h.wsId}`,
          { emoji: "thumbs_up" },
        )
      ).status,
    ).toBe(404);

    const cmtRes = await h.work.createTaskComment(humanActor(h.memberUserId), taskId, {
      body: "Nice **plan**!",
    });
    expect(cmtRes.ok).toBe(true);
    if (!cmtRes.ok) return;
    const commentId = cmtRes.data.comment.id;

    // Invalid emoji rejected with 400
    expect(
      (
        await h.req(
          h.memberJar,
          "POST",
          `/api/v1/tasks/${taskId}/reactions?workspaceId=${h.wsId}`,
          { emoji: "invalid_emoji" },
        )
      ).status,
    ).toBe(400);

    // Open realtime subscription BEFORE adding reactions so we verify delivery & authz
    const sub = await h.realtime.openSubscription(
      humanActor(h.memberUserId),
      h.wsId,
    );
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;

    // Add task reaction (twice -> idempotent, emits only 1 realtime event)
    expect(
      (
        await h.req(
          h.memberJar,
          "POST",
          `/api/v1/tasks/${taskId}/reactions?workspaceId=${h.wsId}`,
          { emoji: "thumbs_up" },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req(
          h.memberJar,
          "POST",
          `/api/v1/tasks/${taskId}/reactions?workspaceId=${h.wsId}`,
          { emoji: "thumbs_up" },
        )
      ).status,
    ).toBe(200);

    // Add comment reaction on both public and private tasks
    expect(
      (
        await h.req(
          h.adminJar,
          "POST",
          `/api/v1/tasks/${taskId}/comments/${commentId}/reactions?workspaceId=${h.wsId}`,
          { emoji: "rocket" },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await h.req(
          h.adminJar,
          "POST",
          `/api/v1/tasks/${privTaskId}/reactions?workspaceId=${h.wsId}`,
          { emoji: "eyes" },
        )
      ).status,
    ).toBe(200);

    // Verify Realtime SSE delivery: member sees public task & comment reactions (ID-only, no PII), NOT private task reaction
    const pollRes = await h.realtime.pollSubscription(
      humanActor(h.memberUserId),
      h.wsId,
      sub.parsedCursor,
      { limit: 50 },
    );
    expect(pollRes.status).toBe("ok");
    if (pollRes.status !== "ok") return;
    const memberEvents: RealtimeChangeEventDto[] = pollRes.items;
    const reactionEvs = memberEvents.filter(
      (e) =>
        e.eventType === "task.reaction.updated" ||
        e.eventType === "task.comment.reaction.updated",
    );
    expect(reactionEvs.filter((e) => e.taskId === taskId && e.eventType === "task.reaction.updated")).toHaveLength(1);
    expect(reactionEvs.filter((e) => e.taskId === taskId && e.commentId === commentId)).toHaveLength(1);
    expect(reactionEvs.filter((e) => e.taskId === privTaskId)).toHaveLength(0);
    for (const ev of reactionEvs) {
      const keys = Object.keys(ev);
      expect(keys).not.toContain("email");
      expect(keys).not.toContain("displayName");
      expect(keys).not.toContain("emoji");
      expect(keys).not.toContain("body");
    }

    // Viewer can READ (200) and CANNOT mutate (403)
    const viewerGet = await h.req<TaskReactionsResponse>(
      h.viewerJar,
      "GET",
      `/api/v1/tasks/${taskId}/reactions?workspaceId=${h.wsId}`,
    );
    expect(viewerGet.status).toBe(200);
    expect(viewerGet.data.taskReactions[0]?.reactedByMe).toBe(false);
    const verifyViewerReactionRemoval = await guardRejectedWrite(h.db, ["tasks", "task_comments", "task_reactions", "task_comment_reactions"], {
      workspace_id: h.wsId, event_type: "task.comment.reaction.remove.denied", channel: "web",
      actor_user_id: h.viewerUserId, target_id: taskId, reason_code: "FORBIDDEN",
    }, "task.comment.reaction.remove");
    expect(
      (
        await h.req(
          h.viewerJar,
          "DELETE",
          `/api/v1/tasks/${taskId}/comments/${commentId}/reactions/rocket?workspaceId=${h.wsId}`,
        )
      ).status,
    ).toBe(403);
    await verifyViewerReactionRemoval();

    // Comment reaction DELETE happy path
    const reactionPath = `/api/v1/tasks/${taskId}/comments/${commentId}/reactions`;
    const removed = await raceOneEvent(h.db, "task.comment.reaction.updated", () =>
      h.req(h.adminJar, "DELETE", reactionPath + "/rocket?workspaceId=" + h.wsId));
    expect(removed.map(r => r.status)).toEqual([200, 200]);
    const reactionsByComment = (await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "task.comment.reaction.updated" && e.targetId === commentId && e.outcome === "succeeded");
    expect(reactionsByComment.map(e => e.action).sort()).toEqual(["task.comment.reaction.add", "task.comment.reaction.remove"]);
    const added = await raceOneEvent(h.db, "task.comment.reaction.updated", () =>
      h.req(h.adminJar, "POST", reactionPath + "?workspaceId=" + h.wsId, { emoji: "heart" }));
    expect(added.map(r => r.status)).toEqual([200, 200]);

    // Excluded from timeline_task_events
    const timelineEvents = await h.db.kysely
      .selectFrom("timeline_task_events")
      .select(["event_type"])
      .where("task_id", "=", taskId)
      .execute();
    expect(timelineEvents.map((e) => e.event_type)).not.toContain("task.reaction.updated");
    expect(timelineEvents.map((e) => e.event_type)).not.toContain("task.comment.reaction.updated");

    // Hard-delete comment -> cascades task_comment_reactions
    await h.db.kysely.deleteFrom("task_comments").where("id", "=", commentId).execute();
    expect(
      await h.db.kysely
        .selectFrom("task_comment_reactions")
        .selectAll()
        .where("comment_id", "=", commentId)
        .execute(),
    ).toHaveLength(0);

    // Hard-delete task -> cascades task_reactions
    await h.db.kysely.deleteFrom("tasks").where("id", "=", taskId).execute();
    expect(
      await h.db.kysely
        .selectFrom("task_reactions")
        .selectAll()
        .where("task_id", "=", taskId)
        .execute(),
    ).toHaveLength(0);

    // AccessKit dual parity
    expect(h.authzEvaluator.getStatus().stats.evaluated).toBeGreaterThan(0);
    expect(h.authzEvaluator.getStatus().stats.mismatches).toBe(0);
  });

  it("notifies and auto-follows formatted Markdown mentions and allows quoted fenced image examples", async () => {
    const h = await setupHarness();

    const taskRes = await h.work.createTask(humanActor(h.adminUserId), h.project.id, {
      title: "Quoted fence & formatted mentions",
      description: [
        "> ```markdown",
        "> ![example](https://example.com/example.png)",
        "> ```",
      ].join("\n"),
    });
    expect(taskRes.ok).toBe(true);
    if (!taskRes.ok) return;
    const taskId = taskRes.data.task.id;

    // Unclosed quoted fence must NOT hide a real external image after the blockquote ends.
    const badAfterQuote = await h.work.updateTask(humanActor(h.adminUserId), taskId, {
      description: [
        "> ```",
        "> ![example](https://example.com/example.png)",
        "",
        "![real](https://evil.example/tracker.png)",
      ].join("\n"),
      expectedVersion: taskRes.data.task.version,
    });
    expect(badAfterQuote.ok).toBe(false);
    if (!badAfterQuote.ok) {
      expect(badAfterQuote.status).toBe(422);
      expect(badAfterQuote.code).toBe("INVALID_MEDIA_REFERENCE");
    }

    // Bold and italic @email mentions trigger notifications & auto-follow.
    const commentRes = await h.work.createTaskComment(
      humanActor(h.adminUserId),
      taskId,
      {
        body: "Please check **@member-p28b@example.com** and *@viewer-p28b@example.com*",
      },
    );
    expect(commentRes.ok).toBe(true);
    if (!commentRes.ok) return;
    expect(commentRes.data.comment.mentionedUserIds).toEqual(
      expect.arrayContaining([h.memberUserId, h.viewerUserId]),
    );

    const mentionNotifications = await h.db.kysely
      .selectFrom("inbox_items")
      .select(["recipient_user_id", "kind"])
      .where("workspace_id", "=", h.wsId)
      .where("task_id", "=", taskId)
      .where("kind", "=", "mention")
      .execute();
    const notifiedUsers = mentionNotifications.map((row) => row.recipient_user_id);
    expect(notifiedUsers).toEqual(
      expect.arrayContaining([h.memberUserId, h.viewerUserId]),
    );

    const followers = await h.db.kysely
      .selectFrom("task_followers")
      .select(["user_id"])
      .where("task_id", "=", taskId)
      .execute();
    const followerIds = followers.map((row) => row.user_id);
    expect(followerIds).toEqual(
      expect.arrayContaining([h.memberUserId, h.viewerUserId]),
    );
  });
});
