import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
} from "@prood/application";
import type {
  ApiErrorResponse,
  CreateWorkspaceResponse,
  DbDriverKind,
  ProjectResponse,
  TaskCommentResponse,
  TaskResponse,
  TaskTimelineListResponse,
  TaskTimelineSummaryResponse,
  TaskTimelineSubmissionResponse,
} from "@prood/contracts";
import type { ProjectRole, UserId, WorkspaceId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { validateSubmissionStatus, validateTimelinePage } from "@timelinekit/core";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const AUTH_SECRET = "prood-stage35-task-timeline-secret-at-least-32-chars";

function targetDriver(): DbDriverKind {
  const value = process.env.PROOD_TEST_DB;
  if (value !== "sqlite" && value !== "postgres") {
    throw new Error(
      `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(value)})`,
    );
  }
  return value;
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  capture(res: Response): void {
    const getSetCookie = (
      res.headers as Headers & { getSetCookie?: () => string[] }
    ).getSetCookie;
    const raw =
      typeof getSetCookie === "function"
        ? getSetCookie.call(res.headers)
        : res.headers.get("set-cookie")
          ? [res.headers.get("set-cookie")!]
          : [];
    for (const entry of raw) {
      const pair = entry.split(";")[0]?.trim();
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq <= 0) continue;
      const name = pair.slice(0, eq).trim();
      const val = pair.slice(eq + 1).trim();
      if (val === "") {
        this.cookies.delete(name);
      } else {
        this.cookies.set(name, val);
      }
    }
  }
  header(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

interface Harness {
  readonly driver: DbDriverKind;
  readonly db: KyselyBackedDatabaseClient;
  readonly app: ReturnType<typeof createApp>;
  nowMs: number;
  cleanup(): Promise<void>;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    await harnesses.pop()!.cleanup();
  }
});

async function createHarness(): Promise<Harness> {
  const driver = targetDriver();
  let db: KyselyBackedDatabaseClient;
  let cleanupDb: () => Promise<void>;

  if (driver === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-stage35-timeline-"));
    const dbPath = join(dir, "test.sqlite");
    db = createSqliteDatabase({ filePath: dbPath });
    cleanupDb = async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    };
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) {
      throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
    }
    const schema = `prood_s35_${randomBytes(6).toString("hex")}`;
    await createPostgresSchema(connectionString, schema);
    db = createPostgresDatabase({ connectionString, schema });
    cleanupDb = async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schema);
    };
  }

  let nowMs = Date.parse("2026-12-03T10:00:00.000Z");
  await db.migrate();
  await enableExampleDomainSignups(db);

  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: "http://localhost:3000",
    trustedOrigins: ["http://localhost:3000"],
  });
  const realtimeHub = createRealtimeHub();
  const app = createApp({
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator: createSystemIdGenerator(),
    clock: { now: () => new Date(nowMs) },
    auth,
    realtimeHub,
    timelineHistory: { newer: true, summary: true, bookmark: true, navigation: true },
  });

  const harness: Harness = {
    driver,
    db,
    app,
    get nowMs() {
      return nowMs;
    },
    set nowMs(value: number) {
      nowMs = value;
    },
    async cleanup() {
      await cleanupDb();
    },
  };
  harnesses.push(harness);
  return harness;
}

async function reqJson<T>(
  app: ReturnType<typeof createApp>,
  path: string,
  options: {
    method?: string;
    jar?: CookieJar;
    body?: unknown;
  } = {},
): Promise<{ status: number; data: T; features: string | null }> {
  const headers: Record<string, string> = {
    origin: "http://localhost:3000",
  };
  if (options.jar) {
    const cookie = options.jar.header();
    if (cookie) headers.cookie = cookie;
  }
  let body: string | undefined;
  if (options.body !== undefined) {
    headers["content-type"] = "application/json";
    body = JSON.stringify(options.body);
  }
  const res = await app.request(`http://localhost:3000${path}`, fixtureWrite(path, {
    method: options.method ?? "GET",
    headers,
    ...(body !== undefined ? { body } : {}),
  }));
  options.jar?.capture(res);
  const data = (await res.json()) as T;
  return { status: res.status, data, features: res.headers.get("x-prood-timeline") };
}

async function signUpAndCreateUser(
  app: ReturnType<typeof createApp>,
  email: string,
  name: string,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const signUp = await reqJson(app, "/api/auth/sign-up/email", {
    method: "POST",
    jar,
    body: { email, password: "Password123!", name },
  });
  expect(signUp.status).toBe(200);
  const me = await reqJson<{ user: { id: UserId } }>(app, "/api/v1/me", {
    jar,
  });
  expect(me.status).toBe(200);
  return { jar, userId: me.data.user.id };
}

async function addWorkspaceAndProjectMember(
  db: KyselyBackedDatabaseClient,
  workspaceId: WorkspaceId,
  projectId: string,
  userId: UserId,
  projectRole: ProjectRole,
): Promise<void> {
  const idGen = createSystemIdGenerator();
  const nowIso = new Date().toISOString();
  await db.uow.run(async (repos) => {
    await repos.memberships.create({
      id: idGen.next("mbr"),
      workspaceId,
      userId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.projects.upsertMembership({
      id: idGen.next("mbr"),
      projectId: projectId as never,
      userId,
      role: projectRole,
      createdAt: nowIso,
    });
  });
}

async function setupTimeline() {
  const harness = await createHarness();
  const admin = await signUpAndCreateUser(
    harness.app,
    "admin@example.com",
    "Admin User",
  );
  await harness.db.uow.run(async (repos) => {
    await repos.users.setInstanceAdmin(
      admin.userId,
      true,
      new Date(harness.nowMs).toISOString(),
    );
  });
  const member = await signUpAndCreateUser(
    harness.app,
    "member@example.com",
    "Member User",
  );
  const viewer = await signUpAndCreateUser(
    harness.app,
    "viewer@example.com",
    "Viewer User",
  );

  const wsRes = await reqJson<CreateWorkspaceResponse>(
    harness.app,
    "/api/v1/workspaces",
    {
      method: "POST",
      jar: admin.jar,
      body: { name: "Timeline WS", slug: "timeline-ws" },
    },
  );
  expect(wsRes.status).toBe(201);
  const workspaceId = wsRes.data.workspace.id;

  const projRes = await reqJson<ProjectResponse>(
    harness.app,
    `/api/v1/workspaces/${workspaceId}/projects`,
    {
      method: "POST",
      jar: admin.jar,
      body: { name: "Core", kind: "general", visibility: "private" },
    },
  );
  expect(projRes.status).toBe(201);
  const projectId = projRes.data.project.id;

  await addWorkspaceAndProjectMember(
    harness.db,
    workspaceId,
    projectId,
    member.userId,
    "member",
  );
  await addWorkspaceAndProjectMember(
    harness.db,
    workspaceId,
    projectId,
    viewer.userId,
    "viewer",
  );

  const taskRes = await reqJson<TaskResponse>(
    harness.app,
    `/api/v1/projects/${projectId}/tasks`,
    {
      method: "POST",
      jar: admin.jar,
      body: { title: "Stage 3.5 Timeline Task" },
    },
  );
  expect(taskRes.status).toBe(201);
  const taskId = taskRes.data.task.id;

  return { harness, admin, member, viewer, workspaceId, taskId, projectId };
}

describe(`Stage 3.5 — Task Timeline v23 contracts (${targetDriver()})`, () => {
  it("commits one timeline comment per submission ID under simultaneous delivery", async () => {
    const { harness, member, workspaceId, taskId } = await setupTimeline();
    const submit = (submissionId: string, text = "Same content") => reqJson<TaskTimelineSubmissionResponse>(
      harness.app, `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      { method: "POST", jar: member.jar, body: {
        submissionId, audience: "participants", body: { format: "plain", text },
      } },
    );
    const pair = await Promise.all([submit("timeline_same"), submit("timeline_same")]);
    expect(pair.map(r => r.status).sort()).toEqual([200, 201]);
    expect(pair[0].data.submission).toEqual(pair[1].data.submission);
    expect((await submit("timeline_same", "Changed")).status).toBe(409);
    const other = await submit("timeline_other");
    expect(other.status).toBe(201);
    const ids = [pair[0], other].map(({ data: { submission } }) => {
      if (submission.status !== "committed") throw Error("Missing receipt");
      return submission.receipt.entryId;
    }).sort();
    expect(new Set(ids).size).toBe(2);
    const db = harness.db.kysely;
    const rows = await db.selectFrom("task_comments").select(["id", "body", "version"])
      .where("task_id", "=", taskId).execute();
    for (const row of rows) expect(row).toMatchObject({ body: "Same content", version: 1 });
    expect(rows.map(row => row.id).sort()).toEqual(ids);
    const events = await db.selectFrom("outbox_events").select("target_id")
      .where("event_type", "=", "task.comment.created").where("outcome", "=", "succeeded").execute();
    expect(events.map(row => row.target_id).sort()).toEqual(ids);
  });

  it("isolates bookmarks, serializes competing writes and rechecks the original on read", async () => {
    const { harness, admin, member, viewer, workspaceId, taskId, projectId } = await setupTimeline();
    const other = (await reqJson<TaskResponse>(harness.app, `/api/v1/projects/${projectId}/tasks`,
      { method: "POST", jar: admin.jar, body: { title: "Other" } })).data.task.id;
    const post = async (id: string) => (await reqJson<{ comment: { id: string } }>(
      harness.app, `/api/v1/tasks/${id}/comments?workspaceId=${workspaceId}`,
      { method: "POST", jar: admin.jar, body: { body: "Other author's text" } },
    )).data.comment.id;
    const entryId = await post(taskId);
    const second = await post(other);
    const target = { entryId, projectionVersion: 1 };
    const request = (body?: unknown, jar = member.jar, task = taskId) =>
      reqJson<import("@timelinekit/core/controller/bookmark").BookmarkSnapshot>(
        harness.app, `/api/v1/tasks/${task}/timeline/bookmark?workspaceId=${workspaceId}`,
        { jar, ...(body !== undefined && { method: "PUT", body }) },
      );
    const initial = await request();
    expect(initial.status).toBe(200);
    expect(initial.data).toMatchObject({ target: null, revision: 0 });
    const change = { accessVersion: initial.data.accessVersion, expectedRevision: 0, operationId: "save", target };
    const verifyEmptyBookmark = await guardRejectedWrite(harness.db, ["task_timeline_bookmarks", "task_comments"]);
    expect((await request({ ...change, expectedRevision: undefined })).status).toBe(400);
    await verifyEmptyBookmark();
    expect((await request({ ...change, userId: admin.userId })).status).toBe(400);
    await verifyEmptyBookmark();
    expect((await request({ ...change, target: { ...target, parentEntryId: entryId } })).status).toBe(400);
    await verifyEmptyBookmark();
    const viewerVersion = await request(undefined, viewer.jar);
    expect(viewerVersion.status).toBe(200);
    for (const [user, accessVersion, reason_code] of [
      [member, "old", "ACCESS_VERSION_MISMATCH"],
      [viewer, viewerVersion.data.accessVersion, "FORBIDDEN"],
    ] as const) {
      const verifyRejected = await guardRejectedWrite(harness.db, ["task_timeline_bookmarks", "task_comments"], {
        workspace_id: workspaceId, actor_user_id: user.userId, channel: "web",
        event_type: "task.timeline.bookmark.update.denied", target_id: taskId, reason_code,
      });
      expect((await request({ ...change, accessVersion }, user.jar)).status).toBe(403);
      await verifyRejected();
    }
    expect((await request(change, member.jar, other)).status).toBe(409);
    await verifyEmptyBookmark();
    const [first, independent] = await Promise.all([request(change),
      request({ ...change, target: { ...target, entryId: second } }, member.jar, other)]);
    expect(independent.data.target?.entryId).toBe(second);
    expect(first.data).toMatchObject({ revision: 1, target });
    expect((await request(change)).data).toEqual(first.data);
    const verifySavedBookmark = await guardRejectedWrite(harness.db, ["task_timeline_bookmarks", "task_comments"]);
    expect((await request({ ...change, target: null })).status).toBe(409);
    await verifySavedBookmark();
    expect((await request(undefined, admin.jar)).data.target).toBeNull();
    expect(JSON.stringify(first.data)).not.toContain("Other author");
    const competing = await Promise.all(["a", "b"].map(operationId =>
      request({ ...change, operationId, expectedRevision: 1 })));
    expect(competing.map(r => r.status).sort()).toEqual([200, 409]);
    const clear = { ...change, operationId: "clear", expectedRevision: 2, target: null };
    expect((await request(clear)).data).toMatchObject({ revision: 3, target: null });
    expect((await request(clear)).data.revision).toBe(3);
    const verifyClearedBookmark = await guardRejectedWrite(harness.db, ["task_timeline_bookmarks", "task_comments"]);
    expect((await request(change)).status).toBe(409);
    await verifyClearedBookmark();
    expect((await request({ ...change, expectedRevision: 3, operationId: "restore" })).status).toBe(200);
    const url = `/api/v1/tasks/${taskId}/comments/${entryId}?workspaceId=${workspaceId}`;
    expect((await reqJson(harness.app, url, { jar: admin.jar, method: "PATCH",
      body: { body: "Updated", expectedVersion: 1 } })).status).toBe(200);
    expect((await request()).data.target).toEqual(target);
    expect((await request({ ...change, expectedRevision: 3, operationId: "restore" })).data.revision).toBe(4);
    const verifyStaleProjection = await guardRejectedWrite(harness.db, ["task_timeline_bookmarks", "task_comments"]);
    expect((await request({ ...change, expectedRevision: 4, operationId: "stale" })).status).toBe(409);
    await verifyStaleProjection();
    await reqJson(harness.app, url, { jar: admin.jar, method: "DELETE", body: { expectedVersion: 2 } });
    const redacted = await request();
    expect(redacted.data.target).toBeNull();
    expect(JSON.stringify(redacted.data)).not.toContain(entryId);
    await harness.db.uow.run(repos => repos.projects.deleteMembership(projectId as never, member.userId));
    for (const denied of [await request(undefined, member.jar, other), await request(clear)]) {
      expect([403, 404]).toContain(denied.status);
      expect(JSON.stringify(denied.data)).not.toContain(second);
    }
  });

  it("upgrades cleanly from v22 to v23 and supports opaque cursor pagination, idempotent submissions, projectionVersion, and soft-delete redaction", async () => {
    // 1. Verify v22 -> v23 upgrade path cleanly applies migration v23.
    const driver = targetDriver();
    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-stage35-mig-"));
      const migDb = createSqliteDatabase({ filePath: join(dir, "mig.sqlite") });
      try {
        const atV22 = await migDb.migrate({ targetVersion: 22 });
        expect(atV22.currentVersion).toBe(22);
        const atV23 = await migDb.migrate({ targetVersion: 23 });
        expect(atV23).toEqual({ appliedVersions: [23], currentVersion: 23 });
        const reRun = await migDb.migrate({ targetVersion: 23 });
        expect(reRun).toEqual({ appliedVersions: [], currentVersion: 23 });
      } finally {
        await migDb.close();
        rmSync(dir, { recursive: true, force: true });
      }
    }

    const { harness, admin, member, viewer, workspaceId, taskId, projectId } = await setupTimeline();

    // 2. Closed DTO rejects unknown properties (actor spoofing) and unauthorized audiences / viewer posts.
    const spoofed = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: member.jar,
        body: {
          submissionId: "sub_spoof_1",
          audience: "participants",
          actor: { kind: "user", id: admin.userId, label: "Spoof" },
          body: { format: "plain", text: "Spoofed" },
        },
      },
    );
    expect(spoofed.status).toBe(400);
    expect(spoofed.data.error.code).toBe("VALIDATION_ERROR");
    expect(spoofed.data.error.details).toEqual({ fields: ["actor"] });

    const internalAudience = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: member.jar,
        body: {
          submissionId: "sub_internal_1",
          audience: "internal",
          body: { format: "plain", text: "Not allowed in v1" },
        },
      },
    );
    expect(internalAudience.status).toBe(403);

    const viewerSubmit = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: viewer.jar,
        body: {
          submissionId: "sub_viewer_1",
          audience: "participants",
          body: { format: "plain", text: "Viewer cannot comment" },
        },
      },
    );
    expect(viewerSubmit.status).toBe(403);

    // 3. Initial list & stable accessVersion across new comment submissions.
    const beforePost = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}`,
      { jar: member.jar },
    );
    expect(beforePost.status).toBe(200);
    expect(
      validateTimelinePage(beforePost.data.page, {
        expectedScope: {
          tenantId: workspaceId,
          subject: { type: "task", id: taskId },
        },
      }).ok,
    ).toBe(true);
    const initialAccessVersion = beforePost.data.page.accessVersion;
    expect(beforePost.data.page.capabilities).toEqual({
      commentAudiences: ["participants"],
      maxCommentBytes: 16384,
    });

    // Viewer capabilities must be empty.
    const viewerPage = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}`,
      { jar: viewer.jar },
    );
    expect(viewerPage.status).toBe(200);
    expect(viewerPage.data.page.capabilities).toEqual({
      commentAudiences: [],
      maxCommentBytes: 0,
    });

    // 4. Idempotent comment submission + CRLF normalization (without trim) + conflict detection.
    harness.nowMs += 1000;
    const sub1 = await reqJson<TaskTimelineSubmissionResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: member.jar,
        body: {
          submissionId: "sub_idem_1",
          audience: "participants",
          body: { format: "plain", text: "  Line 1\r\nLine 2  " },
        },
      },
    );
    expect(sub1.status).toBe(201);
    expect(sub1.data.submission.status).toBe("committed");
    expect(
      validateSubmissionStatus(sub1.data.submission, {
        expectedSubmissionId: "sub_idem_1",
      }).ok,
    ).toBe(true);
    const comment1Id =
      sub1.data.submission.status === "committed"
        ? sub1.data.submission.receipt.entryId
        : "";

    // Exact replay (with LF equivalent) returns 200 and the identical receipt.
    const repeatSubmission = () => reqJson<TaskTimelineSubmissionResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: member.jar,
        body: {
          submissionId: "sub_idem_1",
          audience: "participants",
          body: { format: "plain", text: "  Line 1\nLine 2  " },
        },
      },
    );
    const sub1Replay = await repeatSubmission();
    expect(sub1Replay.status).toBe(200);
    expect(sub1Replay.data.submission).toEqual(sub1.data.submission);

    // Same submissionId with different payload -> 409 IDEMPOTENCY_CONFLICT.
    const sub1Conflict = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: member.jar,
        body: {
          submissionId: "sub_idem_1",
          audience: "participants",
          body: { format: "plain", text: "Different text" },
        },
      },
    );
    expect(sub1Conflict.status).toBe(409);
    expect(sub1Conflict.data.error.code).toBe("IDEMPOTENCY_CONFLICT");

    // Unknown submissionId lookup -> 200 { status: "unknown" }.
    const unknownLookup = await reqJson<TaskTimelineSubmissionResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/submissions/sub_never_seen?workspaceId=${workspaceId}`,
      { jar: member.jar },
    );
    expect(unknownLookup.status).toBe(200);
    expect(unknownLookup.data.submission).toEqual({ status: "unknown" });

    // Committed lookup returns saved receipt.
    const committedLookup = await reqJson<TaskTimelineSubmissionResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/submissions/sub_idem_1?workspaceId=${workspaceId}`,
      { jar: member.jar },
    );
    expect(committedLookup.status).toBe(200);
    expect(committedLookup.data.submission).toEqual(sub1.data.submission);

    const otherLookup = await reqJson<TaskTimelineSubmissionResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/submissions/sub_idem_1?workspaceId=${workspaceId}`,
      { jar: viewer.jar },
    );
    expect(otherLookup.status).toBe(200);
    expect(otherLookup.data.submission).toEqual({ status: "unknown" });

    // Post 2 more comments to test opaque cursor pagination.
    harness.nowMs += 1000;
    const sub2 = await reqJson<TaskTimelineSubmissionResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: member.jar,
        body: {
          submissionId: "sub_idem_2",
          audience: "participants",
          body: { format: "plain", text: "Second comment" },
        },
      },
    );
    expect(sub2.status).toBe(201);

    harness.nowMs += 1000;
    const sub3 = await reqJson<TaskTimelineSubmissionResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: admin.jar,
        body: {
          submissionId: "sub_admin_3",
          audience: "participants",
          body: { format: "plain", text: "Third comment by admin" },
        },
      },
    );
    expect(sub3.status).toBe(201);

    // A task event tied with a comment and a private automation note that
    // references the task must not be confused at a window boundary.
    const ids = createSystemIdGenerator();
    const tied = ids.next("evt");
    const hidden = ids.next("evt");
    await harness.db.uow.run(async repos => {
      for (const eventId of [tied, hidden]) {
        const note = eventId === hidden;
        await repos.outbox.append({
          id: ids.next("out"), eventId, schemaVersion: 1, workspaceId, projectId,
          eventType: note ? "note.created" : "task.updated",
          action: note ? "note.create" : "task.update", outcome: "succeeded",
          actorUserId: null, actorType: "system", channel: "system",
          targetType: note ? "note" : "task", targetId: note ? "private-note" : taskId,
          reasonCode: null, payload: { taskId },
          occurredAt: new Date(harness.nowMs).toISOString(),
        });
      }
    });

    // 5. Opaque cursor pagination (limit=2) + accessVersion stability + cursor binding.
    const page1 = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}&limit=2`,
      { jar: member.jar },
    );
    expect(page1.status).toBe(200);
    expect(page1.data.page.accessVersion).toBe(initialAccessVersion);
    expect(page1.data.page.entries).toHaveLength(2);
    const cursor1 = page1.data.page.nextCursor;
    expect(cursor1).toBeTruthy();
    // Cursor must be opaque: no task ID, user ID, or timestamp leaked.
    expect(cursor1!).not.toContain(taskId);
    expect(cursor1!).not.toContain(member.userId);
    expect(cursor1!).not.toContain("2026");

    // Cross-viewer cursor use is rejected (CONTRACT_INVALID).
    const crossViewer = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}&limit=2&cursor=${encodeURIComponent(cursor1!)}`,
      { jar: viewer.jar },
    );
    expect(crossViewer.status).toBe(400);
    expect(crossViewer.data.error.code).toBe("CONTRACT_INVALID");

    // Filter mismatch on cursor is rejected (CONTRACT_INVALID).
    const filterMismatch = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}&limit=2&eventType=task.created&cursor=${encodeURIComponent(cursor1!)}`,
      { jar: member.jar },
    );
    expect(filterMismatch.status).toBe(400);
    expect(filterMismatch.data.error.code).toBe("CONTRACT_INVALID");

    // Empty cursor is rejected (CONTRACT_INVALID).
    const emptyCursor = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}&cursor=`,
      { jar: member.jar },
    );
    expect(emptyCursor.status).toBe(400);
    expect(emptyCursor.data.error.code).toBe("CONTRACT_INVALID");

    // Valid page 2 returns remaining entries with same viewId and no duplicate IDs.
    const page2 = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}&limit=2&cursor=${encodeURIComponent(cursor1!)}`,
      { jar: member.jar },
    );
    expect(page2.status).toBe(200);
    expect(page2.data.page.viewId).toBe(page1.data.page.viewId);
    const page1Ids = new Set(page1.data.page.entries.map((e) => e.id));
    for (const entry of page2.data.page.entries) {
      expect(page1Ids.has(entry.id)).toBe(false);
    }
    if (page2.data.page.nextCursor !== null) {
      expect(page2.data.page.nextCursor).not.toBe(cursor1);
    }

    // No duplicate task.comment.created activity rows alongside comment entries.
    const fullPage = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}`,
      { jar: member.jar },
    );
    expect(fullPage.status).toBe(200);
    const commentEntries = fullPage.data.page.entries.filter(
      (e) => e.family === "comment",
    );
    expect(commentEntries).toHaveLength(3);
    const readAnchor = (id: string, extra = "") => reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}&limit=1&anchorId=${encodeURIComponent(id)}${extra}`,
      { jar: member.jar },
    );
    const other = await reqJson<TaskResponse>(harness.app, `/api/v1/projects/${projectId}/tasks`, {
      method: "POST", jar: admin.jar, body: { title: "Other task" },
    });
    const wrongTask = await reqJson<TaskTimelineListResponse>(harness.app,
      `/api/v1/tasks/${other.data.task.id}/timeline?workspaceId=${workspaceId}&anchorId=${commentEntries[0]!.id}`,
      { jar: member.jar });
    expect(wrongTask.status).toBe(200);
    expect(wrongTask.data.page.entries).toEqual([]);
    const commentFilter = "&eventType=comment.created";
    const around = await readAnchor(commentEntries[1]!.id, commentFilter);
    expect(around.status).toBe(200);
    expect(around.data.page.entries).toEqual([commentEntries[1]]);
    expect(around.data.page.viewId).not.toBe(page1.data.page.viewId);
    expect(around.data.page.accessVersion).toBe(initialAccessVersion);
    const older = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}${commentFilter}&cursor=${around.data.page.nextCursor}`,
      { jar: member.jar },
    );
    expect(older.data.page.entries).toEqual([commentEntries[2]]);
    expect(older.data.page.nextCursor).toBeNull();
    const activity = fullPage.data.page.entries.find(entry => entry.family === "activity")!;
    expect((await readAnchor(activity.id)).data.page.entries).toEqual([activity]);
    expect((await readAnchor(activity.id, commentFilter)).data.page.entries).toEqual([]);
    expect((await readAnchor("missing")).data.page.entries).toEqual([]);
    expect((await readAnchor("")).status).toBe(400);
    expect((await readAnchor(activity.id, "&cursor=" + cursor1)).status).toBe(400);
    for (const entry of commentEntries) {
      expect(entry.eventType).toBe("comment.created");
    }
    expect(
      fullPage.data.page.entries.some(
        (e) =>
          e.family === "activity" &&
          e.eventType.startsWith("task.comment."),
      ),
    ).toBe(false);

    // History uses the same authorized order, even at an equal timestamp.
    expect(fullPage.features).toBe("newer,summary,navigation,bookmark");
    const path = `/api/v1/tasks/${taskId}/timeline`;
    const forward = (id: string, extra = "", jar = member.jar) => reqJson<TaskTimelineListResponse>(
      harness.app, `${path}/newer?workspaceId=${workspaceId}&anchorId=${id}&limit=2${extra}`, { jar },
    );
    const summary = (period = "24", jar = member.jar) => reqJson<TaskTimelineSummaryResponse>(
      harness.app, `${path}/summary?workspaceId=${workspaceId}&periodHours=${period}`, { jar },
    );
    const entries = fullPage.data.page.entries;
    expect(entries.find(e => e.id === tied)?.recordedAt).toBe(commentEntries[0]!.recordedAt);
    expect(entries.map(e => e.id)).not.toContain(hidden);
    expect((await readAnchor(hidden)).data.page.entries).toEqual([]);
    expect((await forward(hidden)).data.page.entries).toEqual([]);
    expect((await forward(comment1Id, "", viewer.jar)).data.page.entries.map(e => e.id)).not.toContain(hidden);
    for (const [i, entry] of entries.entries()) {
      const result = await forward(entry.id);
      expect(result.status).toBe(200);
      expect(result.data.page.entries).toEqual(entries.slice(Math.max(0, i - 1), i + 1));
      expect(result.data.hasNewer).toBe(i > 1);
      const cursor = result.data.page.nextCursor;
      if (i === entries.length - 1) expect(cursor).toBeNull();
      else {
        expect(cursor).toBeTruthy();
        const previous = await reqJson<TaskTimelineListResponse>(harness.app,
          `${path}?workspaceId=${workspaceId}&cursor=${cursor}`, { jar: member.jar });
        expect(previous.data.page.entries).toEqual(entries.slice(i + 1));
      }
    }
    expect((await forward(activity.id, commentFilter)).data.page.entries).toEqual([]);
    expect((await forward(comment1Id, commentFilter)).data.page.entries).toEqual(commentEntries.slice(1));
    expect((await forward(comment1Id, "&cursor=bad")).status).toBe(400);
    expect((await forward(comment1Id, "&limit=1")).status).toBe(400);
    expect((await forward("missing")).data.page.entries).toEqual([]);
    expect((await summary("48")).status).toBe(400);
    expect((await summary("24&viewer=spoof")).status).toBe(400);
    expect((await summary()).data.summary.buckets.find(b => b.family === "comment")?.count).toBe(2);
    const snapshot = harness.nowMs;
    harness.nowMs++;
    const recent = (await summary()).data.summary;
    expect(recent.accessVersion).toEqual(initialAccessVersion);
    for (const family of ["comment", "activity"]) {
      const rows = entries.filter(e => e.family === family);
      expect(recent.buckets.find(b => b.family === family)).toEqual({
        family, count: rows.length, first: { entryId: rows.at(-1)!.id },
      });
    }
    const viewerSummary = (await summary("168", viewer.jar)).data.summary;
    expect(viewerSummary.accessVersion).not.toBe(initialAccessVersion);
    expect(viewerSummary.buckets).toEqual(recent.buckets);
    harness.nowMs = snapshot + 86400000;
    expect((await summary()).data.summary.buckets.find(b => b.family === "comment")?.count).toBe(1);
    harness.nowMs++;
    expect((await summary()).data.summary.buckets.every(b => b.count === 0 && !b.first)).toBe(true);
    expect((await summary("168")).data.summary.buckets.find(b => b.family === "comment")?.count).toBe(3);
    harness.nowMs = snapshot + 1;

    // 5b. Control-character payload whose JSON-escaped entry exceeds 64 KiB must be rejected on all comment write paths so the timeline stays readable.
    const poisonBody = "\u0001".repeat(12_000);
    const poisonTimelineSubmit = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: member.jar,
        body: {
          submissionId: "sub_poison_64k",
          audience: "participants",
          body: { format: "plain", text: poisonBody },
        },
      },
    );
    expect(poisonTimelineSubmit.status).toBe(400);
    expect(poisonTimelineSubmit.data.error.code).toBe("VALIDATION_ERROR");

    const poisonLegacyCreate = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/comments?workspaceId=${workspaceId}`,
      {
        method: "POST",
        jar: member.jar,
        body: { body: poisonBody },
      },
    );
    expect(poisonLegacyCreate.status).toBe(400);

    const poisonLegacyEdit = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/comments/${comment1Id}?workspaceId=${workspaceId}`,
      {
        method: "PATCH",
        jar: member.jar,
        body: { body: poisonBody, expectedVersion: 1 },
      },
    );
    expect(poisonLegacyEdit.status).toBe(400);

    const viewerEdit = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/comments/${comment1Id}?workspaceId=${workspaceId}`,
      { method: "PATCH", jar: viewer.jar, body: { body: "Viewer edit", expectedVersion: 1 } },
    );
    expect(viewerEdit.status).toBe(403);

    const stillReadable = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}`,
      { jar: member.jar },
    );
    expect(stillReadable.status).toBe(200);

    // 6. Edit comment -> projectionVersion bumps (1 -> 2), body updated, accessVersion unchanged.
    const edited = await reqJson<TaskCommentResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/comments/${comment1Id}?workspaceId=${workspaceId}`,
      {
        method: "PATCH",
        jar: member.jar,
        body: { body: "Updated comment body", expectedVersion: 1 },
      },
    );
    expect(edited.status).toBe(200);
    expect(edited.data.comment.version).toBe(2);

    const afterEdit = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}`,
      { jar: member.jar },
    );
    expect(afterEdit.status).toBe(200);
    expect(afterEdit.data.page.accessVersion).toBe(initialAccessVersion);
    const editedEntry = afterEdit.data.page.entries.find(
      (e) => e.id === comment1Id,
    );
    expect(editedEntry?.projectionVersion).toBe(2);
    expect(editedEntry?.contentState).toBe("visible");
    if (
      editedEntry?.contentState === "visible" &&
      editedEntry.content.kind === "comment" &&
      editedEntry.content.body.format === "plain"
    ) {
      expect(editedEntry.content.body.text).toBe("Updated comment body");
    }

    // 7. Soft delete -> projectionVersion bumps (2 -> 3), accessVersion stays stable, body & author stripped.
    const deleted = await reqJson<TaskCommentResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/comments/${comment1Id}?workspaceId=${workspaceId}`,
      {
        method: "DELETE",
        jar: member.jar,
        body: { expectedVersion: 2 },
      },
    );
    expect(deleted.status).toBe(200);

    const afterDelete = await reqJson<TaskTimelineListResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}`,
      { jar: member.jar },
    );
    expect(afterDelete.status).toBe(200);
    const tombstone = afterDelete.data.page.entries.find(entry => entry.contentState === "deleted")!;
    expect((await readAnchor(tombstone.id)).data.page.entries).toEqual([]);
    expect(afterDelete.data.page.accessVersion).toBe(initialAccessVersion);
    expect(
      validateTimelinePage(afterDelete.data.page, {
        expectedScope: {
          tenantId: workspaceId,
          subject: { type: "task", id: taskId },
        },
      }).ok,
    ).toBe(true);
    const deletedEntry = afterDelete.data.page.entries.find(
      (e) => e.id === comment1Id,
    );
    expect(deletedEntry?.projectionVersion).toBe(3);
    expect(deletedEntry?.contentState).toBe("deleted");
    expect("content" in (deletedEntry ?? {})).toBe(false);
    expect(JSON.stringify(deletedEntry)).not.toContain("Updated comment body");
    expect(JSON.stringify(deletedEntry)).not.toContain("Line 1");
    expect(JSON.stringify(deletedEntry)).not.toContain(member.userId);

    expect((await forward(comment1Id)).data.page.entries).toEqual([]);
    expect((await summary()).data.summary.buckets.find(b => b.family === "comment")).toEqual({
      family: "comment", count: 2, first: { entryId: commentEntries[1]!.id },
    });

    // Old cursor from before soft-delete must now fail with 410 CURSOR_EXPIRED.
    const staleCursor = await reqJson<ApiErrorResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline?workspaceId=${workspaceId}&limit=2&cursor=${encodeURIComponent(cursor1!)}`,
      { jar: member.jar },
    );
    expect(staleCursor.status).toBe(410);
    expect(staleCursor.data.error.code).toBe("CURSOR_EXPIRED");

    // 8. C06: Demote member to viewer -> can STILL look up their committed submission receipt!
    const demoteIdGen = createSystemIdGenerator();
    await harness.db.uow.run(async (repos) => {
      await repos.projects.upsertMembership({
        id: demoteIdGen.next("mbr"),
        projectId: projectId as never,
        userId: member.userId,
        role: "viewer",
        createdAt: new Date(harness.nowMs).toISOString(),
      });
    });
    const receiptAfterDemote = await reqJson<TaskTimelineSubmissionResponse>(
      harness.app,
      `/api/v1/tasks/${taskId}/timeline/submissions/sub_idem_1?workspaceId=${workspaceId}`,
      { jar: member.jar },
    );
    expect(receiptAfterDemote.status).toBe(200);
    expect(receiptAfterDemote.data.submission).toEqual(sub1.data.submission);
    expect((await summary()).data.summary.accessVersion).not.toBe(initialAccessVersion);
    await harness.db.uow.run(repos => repos.projects.deleteMembership(projectId as never, member.userId));
    const verifySubmission = await guardRejectedWrite(harness.db, [...taskTargets, "task_comments",
      "timeline_comment_submissions", "timeline_cursors"], {
      workspace_id: workspaceId, actor_user_id: member.userId, channel: "web",
      event_type: "task.comment.create.denied", target_id: taskId, reason_code: "FORBIDDEN",
    });
    const inaccessible = await repeatSubmission();
    expect(inaccessible.status).toBe(404);
    expect(inaccessible.data).not.toHaveProperty("submission");
    await verifySubmission();
    for (const denied of [await summary(), await forward(activity.id)]) {
      expect([403, 404]).toContain(denied.status);
      expect(denied.features).toBeNull();
      expect(denied.data).not.toHaveProperty("summary");
      expect(denied.data).not.toHaveProperty("page");
    }
  });
});
