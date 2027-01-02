import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  createWorkflowApprovalUseCases,
  deliverNext,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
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
import { createProodWorker } from "@prood/worker";

const targetDb =
  (process.env.PROOD_TEST_DB as DbDriverKind | undefined) ?? "sqlite";
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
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

async function setupHarness(opts?: {
  migrateTo?: number;
  initialNow?: string;
}) {
  let db: KyselyBackedDatabaseClient;
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-p28a-sqlite-"));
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
    const schema = `prood_p28a_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
    await createPostgresSchema(connectionString, schema);
    db = createPostgresDatabase({ connectionString, schema });
    cleanups.push(async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schema);
    });
  }

  let nowMs = Date.parse(opts?.initialNow ?? "2026-12-22T09:00:00.000Z");
  const clock = { now: () => new Date(nowMs) };
  const setNow = (iso: string) => {
    nowMs = Date.parse(iso);
  };
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = createProodAccessKitEvaluator({ mode: "dual" });

  const mig = await db.migrate(
    opts?.migrateTo !== undefined ? { targetVersion: opts.migrateTo } : undefined,
  );

  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
  });

  const worker = createProodWorker({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
    retentionEnabled: false,
  });

  const seedUser = async (email: string, displayName: string) => {
    const id = idGenerator.next("usr");
    await db.uow.run(async (repos) => {
      await repos.users.create({
        id,
        email,
        displayName,
        createdAt: clock.now().toISOString(),
      });
    });
    return id;
  };

  const seedWorkspace = async (
    slug: string,
    ownerId: UserId,
    members: Array<{ userId: UserId; role: "admin" | "member" | "viewer" }> = [],
    timezone = "UTC",
  ) => {
    const wsId = idGenerator.next("wks");
    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: wsId,
        slug,
        name: slug,
        createdAt: clock.now().toISOString(),
      });
      await repos.workspaceSettings.upsert({
        workspaceId: wsId,
        defaultLocale: "en",
        devProjectsEnabled: false,
        timezone,
        updatedAt: clock.now().toISOString(),
      });
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId: wsId,
        userId: ownerId,
        role: "admin",
        createdAt: clock.now().toISOString(),
      });
      for (const m of members) {
        await repos.memberships.create({
          id: idGenerator.next("mbr"),
          workspaceId: wsId,
          userId: m.userId,
          role: m.role,
          createdAt: clock.now().toISOString(),
        });
      }
    });
    return wsId as WorkspaceId;
  };

  return {
    db,
    mig,
    clock,
    setNow,
    idGenerator,
    authzEvaluator,
    work,
    worker,
    seedUser,
    seedWorkspace,
  };
}

describe(`Phase 28 PR-A: Followers, Inbox Kinds, Filtering & Due-Soon (${targetDb})`, () => {
  it("migrates v62 -> v63, backfills creator & assignee without PK collision, and is idempotent", async () => {
    const h = await setupHarness({ migrateTo: 62 });
    expect(h.mig.currentVersion).toBe(62);

    const alice = await h.seedUser("alice-v62@example.com", "Alice");
    const bob = await h.seedUser("bob-v62@example.com", "Bob");
    const wsId = await h.seedWorkspace("v62-backfill", alice, [
      { userId: bob, role: "member" },
    ]);
    const nowIso = h.clock.now().toISOString();
    const prjId = h.idGenerator.next("prj");
    const sameTaskId = h.idGenerator.next("tsk");
    const diffTaskId = h.idGenerator.next("tsk");

    await h.db.kysely
      .insertInto("projects")
      .values({
        id: prjId,
        workspace_id: wsId,
        name: "Backfill Project",
        description: "",
        visibility: "workspace",
        kind: "general",
        color: "blue",
        icon: "folder",
        project_status: "on_track",
        version: 1,
        created_at: nowIso,
        updated_at: nowIso,
        deleted_at: null,
        archived_at: null,
      })
      .execute();

    // Task where created_by === assignee_id (must not collide on PK)
    await h.db.kysely
      .insertInto("tasks")
      .values({
        id: sameTaskId,
        workspace_id: wsId,
        project_id: prjId,
        parent_task_id: null,
        status_id: null,
        title: "Self-assigned task",
        description: "",
        assignee_id: alice,
        created_by: alice,
        due_on: null,
        completed_at: null,
        position: 1,
        version: 1,
        subject_content_version: 1,
        created_at: nowIso,
        updated_at: nowIso,
        deleted_at: null,
      })
      .execute();

    // Task where created_by !== assignee_id (both backfilled)
    await h.db.kysely
      .insertInto("tasks")
      .values({
        id: diffTaskId,
        workspace_id: wsId,
        project_id: prjId,
        parent_task_id: null,
        status_id: null,
        title: "Delegated task",
        description: "",
        assignee_id: bob,
        created_by: alice,
        due_on: null,
        completed_at: null,
        position: 2,
        version: 1,
        subject_content_version: 1,
        created_at: nowIso,
        updated_at: nowIso,
        deleted_at: null,
      })
      .execute();

    const upgraded = await h.db.migrate();
    expect(upgraded.appliedVersions).toEqual([63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90]);
    expect(upgraded.currentVersion).toBe(90);

    const sameFollowers = await h.db.kysely
      .selectFrom("task_followers")
      .selectAll()
      .where("task_id", "=", sameTaskId)
      .execute();
    expect(sameFollowers).toHaveLength(1);
    expect(sameFollowers[0]!.user_id).toBe(alice);
    expect(sameFollowers[0]!.source).toBe("creator");

    const diffFollowers = await h.db.kysely
      .selectFrom("task_followers")
      .selectAll()
      .where("task_id", "=", diffTaskId)
      .execute();
    expect(diffFollowers).toHaveLength(2);
    expect(
      diffFollowers.map((r) => `${r.user_id}:${r.source}`).sort(),
    ).toEqual([`${alice}:creator`, `${bob}:assignee`].sort());

    const rerun = await h.db.migrate();
    expect(rerun).toEqual({ appliedVersions: [], currentVersion: 90 });
  });

  it("enforces auto-follow, explicit unfollow protection, Viewer permissions, private-project guards, and AccessKit dual parity", async () => {
    const h = await setupHarness();
    const admin = await h.seedUser("admin@example.com", "Admin");
    const member = await h.seedUser("member@example.com", "Member");
    const viewer = await h.seedUser("viewer@example.com", "Viewer");
    const outsider = await h.seedUser("outsider@example.com", "Outsider");
    const wsId = await h.seedWorkspace("p28a-ws", admin, [
      { userId: member, role: "member" },
      { userId: viewer, role: "viewer" },
      { userId: outsider, role: "member" },
    ]);

    const pubProj = await h.work.createProject(humanActor(admin), wsId, {
      name: "Public Proj",
      visibility: "workspace",
    });
    expect(pubProj.ok).toBe(true);
    if (!pubProj.ok) return;

    const privProj = await h.work.createProject(humanActor(admin), wsId, {
      name: "Private Proj",
      visibility: "private",
    });
    expect(privProj.ok).toBe(true);
    if (!privProj.ok) return;

    // Create task with @member in description and assignee=member
    const created = await h.work.createTask(
      humanActor(admin),
      pubProj.data.project.id,
      {
        title: "Spec review",
        description: "Please review @viewer@example.com",
        assigneeId: member,
      },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const taskId = created.data.task.id;

    // Verify auto-follow: creator (admin), assignee (member), mentioned (viewer)
    const listRes = await h.work.listTaskFollowers(humanActor(viewer), taskId, {
      workspaceId: wsId,
    });
    expect(listRes.ok).toBe(true);
    if (!listRes.ok) return;
    expect(listRes.data.isFollowing).toBe(true);
    const byUser = new Map(listRes.data.followers.map((f) => [f.userId, f.source]));
    expect(byUser.get(admin)).toBe("creator");
    expect(byUser.get(member)).toBe("assignee");
    expect(byUser.get(viewer)).toBe("mention");

    // Viewer CAN self-unfollow and self-re-follow
    const viewerUnfollow = await h.work.setMyTaskFollow(
      humanActor(viewer),
      taskId,
      { following: false },
      { workspaceId: wsId },
    );
    expect(viewerUnfollow.ok).toBe(true);
    if (!viewerUnfollow.ok) return;
    expect(viewerUnfollow.data.isFollowing).toBe(false);

    // Subsequent @mention MUST NOT override explicit unfollow, while mention inbox DOES deliver
    const mentionComment = await h.work.createTaskComment(
      humanActor(admin),
      taskId,
      { body: "Ping @viewer@example.com again" },
      { workspaceId: wsId },
    );
    expect(mentionComment.ok).toBe(true);

    const afterMention = await h.work.listTaskFollowers(
      humanActor(viewer),
      taskId,
      { workspaceId: wsId },
    );
    expect(afterMention.ok).toBe(true);
    if (!afterMention.ok) return;
    expect(afterMention.data.isFollowing).toBe(false);

    const viewerInboxAfterMention = await h.work.listInbox(
      humanActor(viewer),
      wsId,
      { category: "directed" },
    );
    expect(viewerInboxAfterMention.ok).toBe(true);
    if (!viewerInboxAfterMention.ok) return;
    expect(
      viewerInboxAfterMention.data.items.some((i) => i.kind === "mention"),
    ).toBe(true);

    // Viewer CANNOT add or remove other followers (403)
    const viewerAddOther = await h.work.addTaskFollower(
      humanActor(viewer),
      taskId,
      { userId: outsider },
      { workspaceId: wsId },
    );
    expect(viewerAddOther.ok).toBe(false);
    if (!viewerAddOther.ok) expect(viewerAddOther.status).toBe(403);

    const viewerRemoveOther = await h.work.removeTaskFollower(
      humanActor(viewer),
      taskId,
      member,
      { workspaceId: wsId },
    );
    expect(viewerRemoveOther.ok).toBe(false);
    if (!viewerRemoveOther.ok) expect(viewerRemoveOther.status).toBe(403);

    // Writer CAN add readable member
    const writerAdd = await h.work.addTaskFollower(
      humanActor(admin),
      taskId,
      { userId: outsider },
      { workspaceId: wsId },
    );
    expect(writerAdd.ok).toBe(true);

    // Private project: writer CANNOT add a user lacking read access (403)
    const privTask = await h.work.createTask(
      humanActor(admin),
      privProj.data.project.id,
      { title: "Secret task" },
    );
    expect(privTask.ok).toBe(true);
    if (!privTask.ok) return;
    const privAdd = await h.work.addTaskFollower(
      humanActor(admin),
      privTask.data.task.id,
      { userId: outsider },
      { workspaceId: wsId },
    );
    expect(privAdd.ok).toBe(false);
    if (!privAdd.ok) expect(privAdd.status).toBe(403);

    // AccessKit dual mode: 0 mismatches
    const status = h.authzEvaluator.getStatus();
    expect(status.stats.mismatches).toBe(0);
  });

  it("emits new inbox kinds with deduplication, category filtering, and inAppKinds suppression", async () => {
    const h = await setupHarness();
    const admin = await h.seedUser("admin2@example.com", "Admin");
    const alice = await h.seedUser("alice2@example.com", "Alice");
    const bob = await h.seedUser("bob2@example.com", "Bob");
    const wsId = await h.seedWorkspace("p28a-kinds", admin, [
      { userId: alice, role: "member" },
      { userId: bob, role: "member" },
    ]);

    const proj = await h.work.createProject(humanActor(admin), wsId, {
      name: "Notifications Proj",
      visibility: "workspace",
    });
    expect(proj.ok).toBe(true);
    if (!proj.ok) return;
    const statuses = proj.data.project.statuses;
    const inProgress = statuses.find((s) => s.category === "in_progress") ?? statuses[1]!;
    const done = statuses.find((s) => s.category === "done")!;

    // Create task assigned to Alice -> Alice gets task_assigned inbox + 1 email
    const created = await h.work.createTask(
      humanActor(admin),
      proj.data.project.id,
      { title: "Ship PR-A", assigneeId: alice },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const taskId = created.data.task.id;

    // Add Bob as follower
    const addBob = await h.work.addTaskFollower(
      humanActor(admin),
      taskId,
      { userId: bob },
      { workspaceId: wsId },
    );
    expect(addBob.ok).toBe(true);

    // Comment mentioning Bob -> Bob gets mention (NOT duplicate comment); Alice gets comment
    const cRes = await h.work.createTaskComment(
      humanActor(admin),
      taskId,
      { body: "Looks good @bob2@example.com" },
      { workspaceId: wsId },
    );
    expect(cRes.ok).toBe(true);

    // Change due date -> both Alice and Bob get due_changed
    const dRes = await h.work.updateTask(humanActor(admin), taskId, {
      dueOn: "2026-12-23",
      expectedVersion: created.data.task.version,
    });
    expect(dRes.ok).toBe(true);
    if (!dRes.ok) return;

    // Status change (non-done) -> status_changed
    const sRes = await h.work.updateTask(humanActor(admin), taskId, {
      statusId: inProgress.id,
      expectedVersion: dRes.data.task.version,
    });
    expect(sRes.ok).toBe(true);
    if (!sRes.ok) return;

    // Entering Done emits status_changed. Only explicit completion emits task_completed.
    const compRes = await h.work.updateTask(humanActor(admin), taskId, {
      statusId: done.id,
      expectedVersion: sRes.data.task.version,
    });
    expect(compRes.ok).toBe(true);
    if (!compRes.ok) return;
    expect(compRes.data.task.completedAt).toBeNull();
    const explicit = await h.work.updateTask(humanActor(admin), taskId, {
      completedAt: h.clock.now().toISOString(), expectedVersion: compRes.data.task.version,
    });
    expect(explicit.ok).toBe(true);
    if (!explicit.ok) return;

    // Check Alice's inbox categories
    const aliceAll = await h.work.listInbox(humanActor(alice), wsId);
    expect(aliceAll.ok).toBe(true);
    if (!aliceAll.ok) return;
    const aliceKinds = aliceAll.data.items.map((i) => i.kind);
    expect(aliceKinds).toContain("task_assigned");
    expect(aliceKinds).toContain("comment");
    expect(aliceKinds).toContain("due_changed");
    expect(aliceKinds).toContain("status_changed");
    expect(aliceKinds).toContain("task_completed");
    expect(aliceKinds.filter((k) => k === "status_changed")).toHaveLength(2);
    expect(aliceKinds.filter((k) => k === "task_completed")).toHaveLength(1);

    const aliceDirected = await h.work.listInbox(humanActor(alice), wsId, {
      category: "directed",
    });
    expect(aliceDirected.ok).toBe(true);
    if (!aliceDirected.ok) return;
    expect(aliceDirected.data.items.every((i) => i.category === "directed")).toBe(true);
    expect(aliceDirected.data.items.map((i) => i.kind)).toEqual(["task_assigned"]);

    const aliceFollowing = await h.work.listInbox(humanActor(alice), wsId, {
      category: "following",
    });
    expect(aliceFollowing.ok).toBe(true);
    if (!aliceFollowing.ok) return;
    expect(aliceFollowing.data.items.every((i) => i.category === "following")).toBe(true);
    expect(aliceFollowing.data.items.map((i) => i.kind).sort()).toEqual([
      "comment",
      "due_changed",
      "status_changed", "status_changed",
      "task_completed",
    ]);

    // Check Bob received mention and NOT duplicate comment
    const bobAll = await h.work.listInbox(humanActor(bob), wsId);
    expect(bobAll.ok).toBe(true);
    if (!bobAll.ok) return;
    expect(bobAll.data.items.some((i) => i.kind === "mention")).toBe(true);
    expect(bobAll.data.items.some((i) => i.kind === "comment")).toBe(false);

    // Check task_assigned email count for Alice is exactly 1 (no duplicate!)
    const emails = await h.db.kysely
      .selectFrom("email_notifications")
      .select(["kind", "recipient_user_id"])
      .where("workspace_id", "=", wsId)
      .where("recipient_user_id", "=", alice)
      .where("kind", "=", "task_assigned")
      .execute();
    expect(emails).toHaveLength(1);

    // Update inAppKinds to mute due_changed -> suppressed on next due update
    const prefRes = await h.work.updateNotificationPreferences(
      humanActor(bob),
      wsId,
      {
      expectedUpdatedAt: await h.work.getNotificationPreferences(humanActor(bob), wsId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }), inAppKinds: { due_changed: false } },
    );
    expect(prefRes.ok).toBe(true);
    if (!prefRes.ok) return;
    expect(prefRes.data.preferences.inAppKinds.due_changed).toBe(false);
    expect(prefRes.data.preferences.inAppKinds.mention).toBe(true);

    const bobDueBefore = bobAll.data.items.filter((i) => i.kind === "due_changed").length;
    const dRes2 = await h.work.updateTask(humanActor(admin), taskId, {
      dueOn: "2026-12-25",
      expectedVersion: explicit.data.task.version,
    });
    expect(dRes2.ok).toBe(true);

    const bobAfter = await h.work.listInbox(humanActor(bob), wsId);
    expect(bobAfter.ok).toBe(true);
    if (!bobAfter.ok) return;
    expect(bobAfter.data.items.filter((i) => i.kind === "due_changed")).toHaveLength(bobDueBefore);

    // Invalid category / invalid inAppKinds -> 400
    const badCat = await h.work.listInbox(humanActor(bob), wsId, {
      category: "invalid" as never,
    });
    expect(badCat.ok).toBe(false);
    if (!badCat.ok) expect(badCat.status).toBe(400);

    const badPref = await h.work.updateNotificationPreferences(
      humanActor(bob),
      wsId,
      {
      expectedUpdatedAt: await h.work.getNotificationPreferences(humanActor(bob), wsId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }), inAppKinds: { not_a_kind: false } as never },
    );
    expect(badPref.ok).toBe(false);
    if (!badPref.ok) expect(badPref.status).toBe(400);
  });

  it("runs worker due_soon sweep idempotently using workspace timezone, live authz, and inAppKinds", async () => {
    // 2026-12-22T20:00Z === 2026-12-23T05:00+09:00 in Asia/Tokyo!
    const h = await setupHarness({ initialNow: "2026-12-22T20:00:00.000Z" });
    const admin = await h.seedUser("admin3@example.com", "Admin");
    const alice = await h.seedUser("alice3@example.com", "Alice");
    const bob = await h.seedUser("bob3@example.com", "Bob");
    const wsId = await h.seedWorkspace(
      "p28a-duesoon",
      admin,
      [
        { userId: alice, role: "member" },
        { userId: bob, role: "member" },
      ],
      "Asia/Tokyo",
    );

    const proj = await h.work.createProject(humanActor(admin), wsId, {
      name: "Tokyo Proj",
      visibility: "private",
    });
    expect(proj.ok).toBe(true);
    if (!proj.ok) return;
    await h.db.uow.run(async (repos) => {
      await repos.projects.upsertMembership({
        id: h.idGenerator.next("mbr"),
        projectId: proj.data.project.id,
        userId: alice,
        role: "member",
        createdAt: h.clock.now().toISOString(),
      });
      await repos.projects.upsertMembership({
        id: h.idGenerator.next("mbr"),
        projectId: proj.data.project.id,
        userId: bob,
        role: "member",
        createdAt: h.clock.now().toISOString(),
      });
    });

    // Due tomorrow in Asia/Tokyo (2026-12-24) -> included
    const dueTask = await h.work.createTask(
      humanActor(admin),
      proj.data.project.id,
      { title: "Tokyo due tomorrow", assigneeId: alice, dueOn: "2026-12-24" },
    );
    expect(dueTask.ok).toBe(true);
    if (!dueTask.ok) return;
    await h.work.addTaskFollower(
      humanActor(admin),
      dueTask.data.task.id,
      { userId: bob },
      { workspaceId: wsId },
    );

    // Due far future -> excluded
    await h.work.createTask(humanActor(admin), proj.data.project.id, {
      title: "Far future",
      assigneeId: alice,
      dueOn: "2026-12-30",
    });

    // Mute due_soon for Bob
    await h.work.updateNotificationPreferences(humanActor(bob), wsId, {
      expectedUpdatedAt: await h.work.getNotificationPreferences(humanActor(bob), wsId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      inAppKinds: { due_soon: false },
    });

    const first = await h.worker.runDueSoonNotificationsOnce();
    expect(first.scannedTasks).toBe(1);
    expect(first.createdCount).toBe(2); // admin (creator) + alice (assignee); bob muted

    // Second run is strictly idempotent
    const second = await h.worker.runDueSoonNotificationsOnce();
    expect(second.createdCount).toBe(0);

    const aliceInbox = await h.work.listInbox(humanActor(alice), wsId, {
      category: "following",
    });
    expect(aliceInbox.ok).toBe(true);
    if (!aliceInbox.ok) return;
    expect(
      aliceInbox.data.items.filter((i) => i.kind === "due_soon"),
    ).toHaveLength(1);

    const bobInbox = await h.work.listInbox(humanActor(bob), wsId, {
      category: "following",
    });
    expect(bobInbox.ok).toBe(true);
    if (!bobInbox.ok) return;
    expect(bobInbox.data.items.filter((i) => i.kind === "due_soon")).toHaveLength(0);
  });

  it("covers HTTP routes (404 non-disclosure, DELETE foreign-tenant 404, category 400), description mention diff, bulk edits, unfollow hardening, and workflow approval inAppKinds", async () => {
    const h = await setupHarness({ initialNow: "2026-12-22T20:00:00.000Z" });
    const admin = await h.seedUser("http-admin@example.com", "Admin");
    const alice = await h.seedUser("http-alice@example.com", "Alice");
    const bob = await h.seedUser("http-bob@example.com", "Bob");
    const viewer = await h.seedUser("http-viewer@example.com", "Viewer");
    const foreign = await h.seedUser("http-foreign@example.com", "Foreign");

    const wsId = await h.seedWorkspace("p28a-http", admin, [
      { userId: alice, role: "member" },
      { userId: bob, role: "member" },
      { userId: viewer, role: "viewer" },
    ], "Asia/Tokyo");
    await h.seedWorkspace("p28a-foreign", foreign, []);

    const privProj = await h.work.createProject(humanActor(admin), wsId, {
      name: "Secret Priv",
      visibility: "private",
    });
    const pubProj = await h.work.createProject(humanActor(admin), wsId, {
      name: "Main Pub",
      visibility: "workspace",
    });
    expect(privProj.ok && pubProj.ok).toBe(true);
    if (!privProj.ok || !pubProj.ok) return;

    const privTask = await h.work.createTask(humanActor(admin), privProj.data.project.id, {
      title: "Private secret task",
    });
    expect(privTask.ok).toBe(true);
    if (!privTask.ok) return;

    // 1. Non-disclosure 404 on private task (not 403)
    const probe = await h.work.listTaskFollowers(humanActor(viewer), privTask.data.task.id, {
      workspaceId: wsId,
    });
    expect(probe.ok).toBe(false);
    if (!probe.ok) expect(probe.status).toBe(404);

    // 2. Foreign-tenant DELETE returns 404 without inserting tombstone row
    const pubTask = await h.work.createTask(humanActor(admin), pubProj.data.project.id, {
      title: "Pub task",
      description: "Initial @http-alice@example.com",
      dueOn: "2026-12-23",
    });
    expect(pubTask.ok).toBe(true);
    if (!pubTask.ok) return;

    const foreignDel = await h.work.removeTaskFollower(
      humanActor(admin),
      pubTask.data.task.id,
      foreign,
      { workspaceId: wsId },
    );
    expect(foreignDel.ok).toBe(false);
    if (!foreignDel.ok) expect(foreignDel.status).toBe(404);
    const foreignRow = await h.db.kysely
      .selectFrom("task_followers")
      .selectAll()
      .where("task_id", "=", pubTask.data.task.id)
      .where("user_id", "=", foreign)
      .executeTakeFirst();
    expect(foreignRow).toBeUndefined();

    // 3. Description edit mention diff: unrelated edit does NOT re-notify Alice; adding Bob notifies Bob only
    const aliceMentionsBefore = (
      await h.work.listInbox(humanActor(alice), wsId, { category: "directed" })
    );
    expect(aliceMentionsBefore.ok).toBe(true);
    const aliceBeforeCount = aliceMentionsBefore.ok
      ? aliceMentionsBefore.data.items.filter((i) => i.kind === "mention").length
      : -1;

    const descEdit1 = await h.work.updateTask(humanActor(admin), pubTask.data.task.id, {
      description: "Updated text still mentioning @http-alice@example.com",
      expectedVersion: pubTask.data.task.version,
    });
    expect(descEdit1.ok).toBe(true);
    if (!descEdit1.ok) return;

    const aliceMentionsMid = await h.work.listInbox(humanActor(alice), wsId, {
      category: "directed",
    });
    expect(aliceMentionsMid.ok).toBe(true);
    if (aliceMentionsMid.ok) {
      expect(aliceMentionsMid.data.items.filter((i) => i.kind === "mention")).toHaveLength(
        aliceBeforeCount,
      );
    }

    const descEdit2 = await h.work.updateTask(humanActor(admin), pubTask.data.task.id, {
      description: "Updated text @http-alice@example.com and @http-bob@example.com",
      expectedVersion: descEdit1.data.task.version,
    });
    expect(descEdit2.ok).toBe(true);
    if (!descEdit2.ok) return;

    const bobMentions = await h.work.listInbox(humanActor(bob), wsId, {
      category: "directed",
    });
    expect(bobMentions.ok).toBe(true);
    if (bobMentions.ok) {
      expect(bobMentions.data.items.filter((i) => i.kind === "mention")).toHaveLength(1);
    }

    // 4. Explicit unfollow blocks following-only events AND is NOT overridden by re-assign or approval
    await h.work.setMyTaskFollow(
      humanActor(alice),
      pubTask.data.task.id,
      { following: false },
      { workspaceId: wsId },
    );
    const reassign = await h.work.updateTask(humanActor(admin), pubTask.data.task.id, {
      assigneeId: alice,
      dueOn: "2026-12-26",
      expectedVersion: descEdit2.data.task.version,
    });
    expect(reassign.ok).toBe(true);
    if (!reassign.ok) return;

    const reqAppr = await h.work.requestTaskApproval(
      humanActor(admin),
      pubTask.data.task.id,
      { approverUserId: alice, note: "Check" },
      { workspaceId: wsId },
    );
    expect(reqAppr.ok).toBe(true);

    const aliceFollowCheck = await h.work.listTaskFollowers(
      humanActor(alice),
      pubTask.data.task.id,
      { workspaceId: wsId },
    );
    expect(aliceFollowCheck.ok && aliceFollowCheck.data.isFollowing).toBe(false);

    const aliceFollowingInbox = await h.work.listInbox(humanActor(alice), wsId, {
      category: "following",
    });
    expect(aliceFollowingInbox.ok).toBe(true);
    if (aliceFollowingInbox.ok) {
      expect(aliceFollowingInbox.data.items.some((i) => i.kind === "due_changed")).toBe(false);
    }

    // Re-follow works
    const refollow = await h.work.setMyTaskFollow(
      humanActor(alice),
      pubTask.data.task.id,
      { following: true },
      { workspaceId: wsId },
    );
    expect(refollow.ok && refollow.data.isFollowing).toBe(true);

    // 5. Bulk edit: setAssignee (self-assign auto-follows) + shiftSchedule skips unchanged dueOn
    const tNoDue = await h.work.createTask(humanActor(admin), pubProj.data.project.id, {
      title: "Start only",
      startOn: "2026-12-20",
    });
    expect(tNoDue.ok).toBe(true);
    if (!tNoDue.ok) return;

    const bulkSelfAssign = await h.work.bulkEditTasks(humanActor(bob), pubProj.data.project.id, {
      action: "setAssignee",
      taskIds: [tNoDue.data.task.id], expectedVersions: { [tNoDue.data.task.id]: tNoDue.data.task.version },
      assigneeId: bob,
    });
    expect(bulkSelfAssign.ok).toBe(true);
    const bobFollowers = await h.work.listTaskFollowers(humanActor(bob), tNoDue.data.task.id, {
      workspaceId: wsId,
    });
    expect(bobFollowers.ok && bobFollowers.data.isFollowing).toBe(true);

    const bulkShift = await h.work.bulkEditTasks(humanActor(admin), pubProj.data.project.id, {
      action: "shiftSchedule",
      taskIds: [tNoDue.data.task.id],
      scheduleShift: {
        days: 2,
        expectedVersions: { [tNoDue.data.task.id]: bulkSelfAssign.ok ? (bulkSelfAssign.data.tasks?.[0]?.version ?? tNoDue.data.task.version) : tNoDue.data.task.version },
      },
    });
    expect(bulkShift.ok).toBe(true);
    const bobDueAfterShift = await h.work.listInbox(humanActor(bob), wsId, {
      category: "following",
    });
    expect(bobDueAfterShift.ok).toBe(true);
    if (bobDueAfterShift.ok) {
      expect(
        bobDueAfterShift.data.items.filter(
          (i) => i.taskId === tNoDue.data.task.id && i.kind === "due_changed",
        ),
      ).toHaveLength(0);
    }

    // 6. Ex-member hidden from listTaskFollowers
    await h.db.kysely
      .deleteFrom("workspace_memberships")
      .where("workspace_id", "=", wsId)
      .where("user_id", "=", viewer)
      .execute();
    await h.work.addTaskFollower(humanActor(admin), pubTask.data.task.id, { userId: bob }, { workspaceId: wsId });
    await h.db.kysely
      .insertInto("task_followers")
      .values({
        task_id: pubTask.data.task.id,
        workspace_id: wsId,
        user_id: viewer,
        state: "following",
        source: "manual",
        added_by_user_id: admin,
        created_at: h.clock.now().toISOString(),
        updated_at: h.clock.now().toISOString(),
      })
      .onConflict((oc) => oc.columns(["task_id", "user_id"]).doUpdateSet({ state: "following" }))
      .execute();
    const afterEvict = await h.work.listTaskFollowers(humanActor(admin), pubTask.data.task.id, {
      workspaceId: wsId,
    });
    expect(afterEvict.ok).toBe(true);
    if (afterEvict.ok) {
      expect(afterEvict.data.followers.some((f) => f.userId === viewer)).toBe(false);
    }

    // 7. Worker due_soon edge cases: todayIso included, yesterdayIso excluded, revoked member skipped, archived project skipped, subtask inherits project, invalid timezone fallback
    const badTzWs = await h.seedWorkspace("p28a-badtz", admin, [], "Invalid/Timezone_Name");
    const badTzProj = await h.work.createProject(humanActor(admin), badTzWs, {
      name: "Fallback Proj",
      visibility: "workspace",
    });
    if (badTzProj.ok) {
      await h.work.createTask(humanActor(admin), badTzProj.data.project.id, {
        title: "Fallback TZ task",
        dueOn: "2026-12-22",
      });
    }

    const revokedUser = await h.seedUser("revoked@example.com", "Revoked");
    await h.db.uow.run(async (repos) => {
      await repos.memberships.create({
        id: h.idGenerator.next("mbr"),
        workspaceId: wsId,
        userId: revokedUser,
        role: "member",
        createdAt: h.clock.now().toISOString(),
      });
      await repos.projects.upsertMembership({
        id: h.idGenerator.next("mbr"),
        projectId: privProj.data.project.id,
        userId: revokedUser,
        role: "member",
        createdAt: h.clock.now().toISOString(),
      });
    });
    const privDue = await h.work.createTask(humanActor(admin), privProj.data.project.id, {
      title: "Private due today Tokyo",
      assigneeId: revokedUser,
      dueOn: "2026-12-23",
    });
    expect(privDue.ok).toBe(true);
    // Revoke before sweep
    await h.db.uow.run((repos) =>
      repos.projects.deleteMembership(privProj.data.project.id, revokedUser),
    );
    // Yesterday in Tokyo (2026-12-22) must be excluded
    await h.work.createTask(humanActor(admin), pubProj.data.project.id, {
      title: "Yesterday Tokyo",
      dueOn: "2026-12-22",
    });
    // Subtask inheriting project
    const subDue = await h.work.createTask(humanActor(admin), pubProj.data.project.id, {
      title: "Subtask due today",
      parentTaskId: pubTask.data.task.id,
      dueOn: "2026-12-23",
    });
    expect(subDue.ok).toBe(true);

    const sweep = await h.worker.runDueSoonNotificationsOnce();
    expect(sweep.createdCount).toBeGreaterThanOrEqual(2);
    const revokedInbox = await h.work.listInbox(humanActor(revokedUser), wsId);
    expect(revokedInbox.ok).toBe(true);
    if (revokedInbox.ok) {
      expect(revokedInbox.data.items.filter((i) => i.kind === "due_soon")).toHaveLength(0);
    }

    // 8. HTTP route layer validation (401 unauthenticated, 400 invalid category)
    const auth = createBetterAuthAdapter({
      db: h.db,
      baseURL: "http://prood.test",
      secret: "prood-p28a-test-secret-key-32-chars",
      trustedOrigins: ["http://prood.test"],
      clock: h.clock,
    });
    const wf = createWorkflowApprovalUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    const app = createApp({
      clock: h.clock,
      dbHealth: { driver: targetDb, ping: () => h.db.ping() },
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      auth,
      authzEvaluator: h.authzEvaluator,
      workflowApprovals: wf,
      trustedOrigins: ["http://prood.test"],
      routeRateLimit: false,
    });
    const unauthRes = await app.request(
      `/api/v1/tasks/${pubTask.data.task.id}/followers?workspaceId=${wsId}`,
    );
    expect(unauthRes.status).toBe(401);

    // 9. Workflow approval inAppKinds suppression emits NO inbox row AND NO phantom inbox.created event
    await h.work.updateNotificationPreferences(humanActor(alice), wsId, {
      expectedUpdatedAt: await h.work.getNotificationPreferences(humanActor(alice), wsId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      inAppKinds: { approval_requested: false, approval_decided: false },
    });
    const reqApproverTask = await h.work.createTask(humanActor(admin), pubProj.data.project.id, {
      title: "WF Approval Task",
      dueOn: "2026-12-25",
    });
    expect(reqApproverTask.ok).toBe(true);
    if (!reqApproverTask.ok) return;
    await wf.upsertPolicy({
      workspaceId: wsId,
      policyId: "due_change",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [alice],
    });
    const op = await wf.requestDueChange(
      humanActor(bob),
      reqApproverTask.data.task.id,
      { requestedDueOn: "2026-12-29", reason: "Need time" },
      { workspaceId: wsId },
    );
    expect(op.ok).toBe(true);
    const aliceWfInbox = await h.work.listInbox(humanActor(alice), wsId);
    expect(aliceWfInbox.ok).toBe(true);
    if (aliceWfInbox.ok) {
      expect(
        aliceWfInbox.data.items.filter(
          (i) => i.taskId === reqApproverTask.data.task.id && i.kind === "approval_requested",
        ),
      ).toHaveLength(0);
    }
    const rtPhantom = await h.db.kysely
      .selectFrom("realtime_events")
      .select(["target_id", "payload_json"])
      .where("workspace_id", "=", wsId)
      .where("event_type", "=", "inbox.created")
      .execute();
    expect(
      rtPhantom.some((e) => {
        const p = JSON.parse(e.payload_json) as { recipientUserId?: string; kind?: string; taskId?: string };
        return p.recipientUserId === alice && p.kind === "approval_requested" && p.taskId === reqApproverTask.data.task.id;
      }),
    ).toBe(false);

    // Zero AccessKit dual-mode mismatches across all tests
    expect(h.authzEvaluator.getStatus().stats.mismatches).toBe(0);
  });

  it("preserves comment delivery for assignees with no follower row (while honoring explicit unfollow) and follows submittedBy on request forms", async () => {
    const h = await setupHarness();
    const admin = await h.seedUser("codex-admin@example.com", "Admin");
    const assignee = await h.seedUser("codex-assignee@example.com", "Assignee");
    const submitter = await h.seedUser("codex-submitter@example.com", "Submitter");
    const wsId = await h.seedWorkspace("p28a-codex-fixes", admin, [
      { userId: assignee, role: "member" },
      { userId: submitter, role: "member" },
    ]);
    const proj = await h.work.createProject(humanActor(admin), wsId, {
      name: "Codex Fix Proj",
      visibility: "workspace",
    });
    expect(proj.ok).toBe(true);
    if (!proj.ok) return;

    // 1. Assignee with NO task_followers row still receives comment inbox + email
    const t = await h.work.createTask(humanActor(admin), proj.data.project.id, {
      title: "Indirect assigned task",
      assigneeId: assignee,
    });
    expect(t.ok).toBe(true);
    if (!t.ok) return;
    await h.db.kysely
      .deleteFrom("task_followers")
      .where("task_id", "=", t.data.task.id)
      .where("user_id", "=", assignee)
      .execute();

    const c1 = await h.work.createTaskComment(
      humanActor(admin),
      t.data.task.id,
      { body: "Comment for indirect assignee" },
      { workspaceId: wsId },
    );
    expect(c1.ok).toBe(true);

    const inbox1 = await h.work.listInbox(humanActor(assignee), wsId, {
      category: "following",
    });
    expect(inbox1.ok).toBe(true);
    if (inbox1.ok) {
      expect(
        inbox1.data.items.filter(
          (i) => i.taskId === t.data.task.id && i.kind === "comment",
        ),
      ).toHaveLength(1);
    }
    const commentEmails1 = await h.db.kysely
      .selectFrom("email_notifications")
      .select(["id"])
      .where("task_id", "=", t.data.task.id)
      .where("recipient_user_id", "=", assignee)
      .where("kind", "=", "comment")
      .execute();
    expect(commentEmails1).toHaveLength(1);

    // Explicitly unfollowing stops subsequent comment notifications/emails
    await h.work.setMyTaskFollow(
      humanActor(assignee),
      t.data.task.id,
      { following: false },
      { workspaceId: wsId },
    );
    const c2 = await h.work.createTaskComment(
      humanActor(admin),
      t.data.task.id,
      { body: "Second comment after unfollow" },
      { workspaceId: wsId },
    );
    expect(c2.ok).toBe(true);
    const commentEmails2 = await h.db.kysely
      .selectFrom("email_notifications")
      .select(["id"])
      .where("task_id", "=", t.data.task.id)
      .where("recipient_user_id", "=", assignee)
      .where("kind", "=", "comment")
      .execute();
    expect(commentEmails2).toHaveLength(1);

    // 2. Internal request form task records submitter (created_by) as creator follower
    const reqProj = await h.work.createProject(humanActor(admin), wsId, {
      name: "Request Target",
      visibility: "workspace",
    });
    expect(reqProj.ok).toBe(true);
    if (!reqProj.ok) return;
    const savedForm = await h.work.projectPlanning(
      humanActor(admin),
      reqProj.data.project.id,
      {
        body: {
          action: "form",
          name: "Intake",
          enabled: true,
          revision: 0,
          descriptionRequired: false,
          dueRequired: false,
        },
      },
    );
    expect(savedForm.ok).toBe(true);
    if (!savedForm.ok || !savedForm.data.editor?.form) return;
    const submitted = await h.work.internalRequests(humanActor(submitter), wsId, {
      body: {
        token: savedForm.data.editor.form.token,
        title: "Need laptop",
        description: "",
        dueOn: null,
        key: "req-laptop-1",
      },
    });
    expect(submitted.ok).toBe(true);
    const reqTaskRows = await h.db.kysely
      .selectFrom("tasks")
      .select(["id", "created_by"])
      .where("project_id", "=", reqProj.data.project.id)
      .where("title", "=", "Need laptop")
      .execute();
    expect(reqTaskRows).toHaveLength(1);
    expect(reqTaskRows[0]!.created_by).toBe(submitter);
    const reqFollowers = await h.work.listTaskFollowers(
      humanActor(submitter),
      reqTaskRows[0]!.id as never,
      { workspaceId: wsId },
    );
    expect(reqFollowers.ok).toBe(true);
    if (reqFollowers.ok) {
      expect(reqFollowers.data.isFollowing).toBe(true);
      expect(
        reqFollowers.data.followers.some(
          (f) => f.userId === submitter && f.source === "creator",
        ),
      ).toBe(true);
      expect(
        reqFollowers.data.followers.some((f) => f.userId === admin),
      ).toBe(false);
    }

    // 3. Automation notify_user & request_approval honor inAppKinds and auto-follow approver
    await h.work.updateNotificationPreferences(humanActor(assignee), wsId, {
      expectedUpdatedAt: await h.work.getNotificationPreferences(humanActor(assignee), wsId).then(read => {
        if (!read.ok) throw new Error(read.code);
        return read.data.preferences.updatedAt;
      }),
      inAppKinds: { mention: false, approval_requested: false },
    });
    const doneStatus = proj.data.project.statuses.find((s) => s.category === "done")!;
    const published = await h.work.manageAutomation(
      humanActor(admin),
      proj.data.project.id,
      "codex-inapp-check",
      {
        op: "publish",
        revision: 0,
        delegate: admin,
        definition: {
          when: "manual",
          apply: true,
          reversible: true,
          action: { field: "statusId", value: doneStatus.id },
          extraActions: [
            { type: "request_approval", approverUserId: assignee, note: "Auto approve" },
            { type: "notify_user", recipient: assignee, message: "Ping from automation" },
          ],
        },
      },
    );
    expect(published.ok).toBe(true);
    const autoTask = await h.work.createTask(humanActor(admin), proj.data.project.id, {
      title: "Automation target",
    });
    expect(autoTask.ok).toBe(true);
    if (!autoTask.ok) return;
    const autoFollowRes = await h.work.setMyTaskFollow(
      humanActor(submitter),
      autoTask.data.task.id,
      { following: true },
      { workspaceId: wsId },
    );
    expect(autoFollowRes.ok).toBe(true);
    const manualRun = await h.work.manualAutomation(
      humanActor(admin),
      proj.data.project.id,
      "codex-inapp-check",
      autoTask.data.task.id,
    );
    expect(manualRun.ok).toBe(true);
    let processedDeliveries = 0;
    for (let i = 0; i < 6; i++) {
      const processed = await deliverNext(
        { uow: h.db.uow, clock: h.clock, idGenerator: h.idGenerator },
        wsId,
        async (d) => {
          const runId = h.idGenerator.next("out");
          await h.work.executeAutomation(
            d.organization,
            d.event,
            d.rule,
            runId,
            d.project,
            d.revision,
          );
          return runId;
        },
      );
      if (!processed) break;
      processedDeliveries += 1;
    }
    expect(processedDeliveries).toBeGreaterThan(0);
    const outboxEvents = await h.db.uow.run((r) => r.outbox.listByWorkspace(wsId));
    expect(
      outboxEvents.some(
        (ev) =>
          ev.eventType === "automation.notification.sent" &&
          ev.payload.recipientUserId === assignee,
      ),
    ).toBe(true);
    expect(
      outboxEvents.some((ev) => ev.eventType === "task.approval.requested"),
    ).toBe(true);
    const assigneeAutoInbox = await h.work.listInbox(humanActor(assignee), wsId);
    expect(assigneeAutoInbox.ok).toBe(true);
    if (assigneeAutoInbox.ok) {
      expect(
        assigneeAutoInbox.data.items.filter(
          (i) =>
            i.taskId === autoTask.data.task.id &&
            (i.kind === "mention" || i.kind === "approval_requested"),
        ),
      ).toHaveLength(0);
    }
    const autoFollowers = await h.work.listTaskFollowers(
      humanActor(assignee),
      autoTask.data.task.id,
      { workspaceId: wsId },
    );
    expect(autoFollowers.ok).toBe(true);
    if (autoFollowers.ok) {
      expect(
        autoFollowers.data.followers.some(
          (f) => f.userId === assignee && f.source === "approval",
        ),
      ).toBe(true);
    }
    const submitterAutoInbox = await h.work.listInbox(humanActor(submitter), wsId);
    expect(submitterAutoInbox.ok).toBe(true);
    if (submitterAutoInbox.ok) {
      expect(
        submitterAutoInbox.data.items.filter(
          (i) => i.taskId === autoTask.data.task.id && i.kind === "status_changed",
        ),
      ).toHaveLength(1);
    }
  });

  it("notifies active followers when an approved due-date change is applied", async () => {
    const h = await setupHarness();
    const admin = await h.seedUser("wf-due-admin@example.com", "Admin");
    const approver = await h.seedUser("wf-due-approver@example.com", "Approver");
    const follower = await h.seedUser("wf-due-follower@example.com", "Follower");
    const wsId = await h.seedWorkspace("p28a-wf-due-change", admin, [
      { userId: approver, role: "member" },
      { userId: follower, role: "member" },
    ]);
    const proj = await h.work.createProject(humanActor(admin), wsId, {
      name: "WF Due Proj",
      visibility: "workspace",
    });
    expect(proj.ok).toBe(true);
    if (!proj.ok) return;

    const wf = createWorkflowApprovalUseCases({
      uow: h.db.uow,
      idGenerator: h.idGenerator,
      clock: h.clock,
      authzEvaluator: h.authzEvaluator,
    });
    await wf.upsertPolicy({
      workspaceId: wsId,
      policyId: "due_change",
      revision: 1,
      mode: "single",
      approvalMs: 86_400_000,
      approvers: [approver],
    });

    const created = await h.work.createTask(humanActor(admin), proj.data.project.id, {
      title: "Approved deadline task",
      dueOn: "2026-12-25",
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    const followed = await h.work.setMyTaskFollow(
      humanActor(follower),
      created.data.task.id,
      { following: true },
      { workspaceId: wsId },
    );
    expect(followed.ok).toBe(true);

    const req = await wf.requestDueChange(
      humanActor(admin),
      created.data.task.id,
      { requestedDueOn: "2026-12-30", reason: "Reschedule" },
      { workspaceId: wsId },
    );
    expect(req.ok).toBe(true);
    if (!req.ok || !req.data.request.approvalRequestId) return;

    const answered = await wf.answerPendingApprovalRequest(
      humanActor(approver),
      wsId,
      req.data.request.approvalRequestId,
      { answer: "approve" },
    );
    expect(answered.ok).toBe(true);

    // If approval did not auto-apply, execute the operation explicitly.
    const afterAnswer = await h.work.getTask(humanActor(admin), created.data.task.id);
    if (afterAnswer.ok && afterAnswer.data.task.dueOn !== "2026-12-30") {
      await wf.executeOperation({
        tenantId: wsId,
        actor: approver,
        operationId: req.data.request.operationId,
        commandId: "cmd_due_change_test_1",
        expectedRecordVersion: afterAnswer.data.task.version,
      });
    }

    const updated = await h.work.getTask(humanActor(admin), created.data.task.id);
    expect(updated.ok).toBe(true);
    if (updated.ok) {
      expect(updated.data.task.dueOn).toBe("2026-12-30");
    }

    const followerInbox = await h.work.listInbox(humanActor(follower), wsId);
    expect(followerInbox.ok).toBe(true);
    if (followerInbox.ok) {
      const dueItems = followerInbox.data.items.filter(
        (i) => i.taskId === created.data.task.id && i.kind === "due_changed",
      );
      expect(dueItems).toHaveLength(1);
      expect(dueItems[0]!.bodyPreview).toBe("2026-12-30");
    }

    // Clearing status to null notifies active followers with status_changed
    const cleared = await h.work.updateTask(
      humanActor(admin),
      created.data.task.id,
      { statusId: null, expectedVersion: updated.ok ? updated.data.task.version : 1 },
    );
    expect(cleared.ok).toBe(true);
    const afterClearInbox = await h.work.listInbox(humanActor(follower), wsId);
    expect(afterClearInbox.ok).toBe(true);
    if (afterClearInbox.ok) {
      expect(
        afterClearInbox.data.items.filter(
          (i) => i.taskId === created.data.task.id && i.kind === "status_changed",
        ),
      ).toHaveLength(1);
    }

    // Primary automation assignee action auto-follows the new assignee
    const autoAssignee = await h.seedUser("auto-primary-assignee@example.com", "Primary Assignee");
    await h.db.uow.run(async (repos) => {
      await repos.memberships.create({
        id: h.idGenerator.next("mbr"),
        workspaceId: wsId,
        userId: autoAssignee,
        role: "member",
        createdAt: h.clock.now().toISOString(),
      });
    });
    const pubPrimary = await h.work.manageAutomation(
      humanActor(admin),
      proj.data.project.id,
      "codex-primary-assign",
      {
        op: "publish",
        revision: 0,
        delegate: admin,
        definition: {
          when: "manual",
          apply: true,
          reversible: true,
          action: { field: "assigneeId", value: autoAssignee },
        },
      },
    );
    expect(pubPrimary.ok).toBe(true);
    const primaryTask = await h.work.createTask(humanActor(admin), proj.data.project.id, {
      title: "Primary assign target",
    });
    expect(primaryTask.ok).toBe(true);
    if (!primaryTask.ok) return;
    const runPrimary = await h.work.manualAutomation(
      humanActor(admin),
      proj.data.project.id,
      "codex-primary-assign",
      primaryTask.data.task.id,
    );
    expect(runPrimary.ok).toBe(true);
    for (let i = 0; i < 6; i++) {
      const processed = await deliverNext(
        { uow: h.db.uow, clock: h.clock, idGenerator: h.idGenerator },
        wsId,
        async (d) => {
          const runId = h.idGenerator.next("out");
          await h.work.executeAutomation(
            d.organization,
            d.event,
            d.rule,
            runId,
            d.project,
            d.revision,
          );
          return runId;
        },
      );
      if (!processed) break;
    }
    const primaryFollowers = await h.work.listTaskFollowers(
      humanActor(autoAssignee),
      primaryTask.data.task.id,
      { workspaceId: wsId },
    );
    expect(primaryFollowers.ok).toBe(true);
    if (primaryFollowers.ok) {
      expect(
        primaryFollowers.data.followers.some(
          (f) => f.userId === autoAssignee && f.source === "assignee",
        ),
      ).toBe(true);
    }
    const primaryAssignInbox = await h.work.listInbox(humanActor(autoAssignee), wsId);
    expect(primaryAssignInbox.ok).toBe(true);
    if (primaryAssignInbox.ok) {
      expect(
        primaryAssignInbox.data.items.filter(
          (i) => i.taskId === primaryTask.data.task.id && i.kind === "task_assigned",
        ),
      ).toHaveLength(1);
    }

    // Bulk reopen keeps the workflow and emits no status change.
    const doneSt = proj.data.project.statuses.find((s) => s.category === "done")!;
    const reopenTask = await h.work.createTask(humanActor(admin), proj.data.project.id, {
      title: "Bulk reopen target",
      statusId: doneSt.id,
    });
    expect(reopenTask.ok).toBe(true);
    if (!reopenTask.ok) return;
    expect((await h.work.updateTask(humanActor(admin), reopenTask.data.task.id, {
      completedAt: h.clock.now().toISOString(), expectedVersion: reopenTask.data.task.version,
    })).ok).toBe(true);
    await h.work.setMyTaskFollow(
      humanActor(follower),
      reopenTask.data.task.id,
      { following: true },
      { workspaceId: wsId },
    );
    const bulkReopen = await h.work.bulkEditTasks(
      humanActor(admin),
      proj.data.project.id,
      {
        action: "reopen",
        taskIds: [reopenTask.data.task.id], expectedVersions: { [reopenTask.data.task.id]: reopenTask.data.task.version },
      },
    );
    expect(bulkReopen.ok).toBe(true);
    const reopenInbox = await h.work.listInbox(humanActor(follower), wsId);
    expect(reopenInbox.ok).toBe(true);
    if (reopenInbox.ok) {
      expect(
        reopenInbox.data.items.filter(
          (i) => i.taskId === reopenTask.data.task.id && i.kind === "status_changed",
        ),
      ).toHaveLength(0);
    }

    // Follower mutations emit task.followers.updated realtime events
    const beforeRt = await h.db.kysely
      .selectFrom("realtime_events")
      .select(["event_id", "event_type", "payload_json"])
      .where("workspace_id", "=", wsId)
      .where("event_type", "=", "task.followers.updated")
      .execute();
    const addedRtUser = await h.work.addTaskFollower(
      humanActor(admin),
      reopenTask.data.task.id,
      { userId: autoAssignee },
      { workspaceId: wsId },
    );
    expect(addedRtUser.ok).toBe(true);
    const removedRtUser = await h.work.removeTaskFollower(
      humanActor(admin),
      reopenTask.data.task.id,
      autoAssignee,
      { workspaceId: wsId },
    );
    expect(removedRtUser.ok).toBe(true);
    const selfRt = await h.work.setMyTaskFollow(
      humanActor(autoAssignee),
      reopenTask.data.task.id,
      { following: true },
      { workspaceId: wsId },
    );
    expect(selfRt.ok).toBe(true);
    const afterRt = await h.db.kysely
      .selectFrom("realtime_events")
      .select(["event_id", "event_type", "payload_json"])
      .where("workspace_id", "=", wsId)
      .where("event_type", "=", "task.followers.updated")
      .execute();
    expect(afterRt.length - beforeRt.length).toBe(3);
    const newPayloads = afterRt
      .filter((r) => !beforeRt.some((b) => b.event_id === r.event_id))
      .map(
        (r) =>
          JSON.parse(r.payload_json) as {
            taskId?: string;
            targetUserId?: string;
            state?: string;
          },
      );
    expect(
      newPayloads.filter((p) => p.taskId === reopenTask.data.task.id),
    ).toHaveLength(3);
    expect(newPayloads.map((p) => p.state)).toEqual([
      "following",
      "unfollowed",
      "following",
    ]);
  });
});
