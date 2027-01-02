import { raceOneEvent } from "./state-race.js";
import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
} from "@prood/application";
import type {
  ConvertProjectMessageToTaskResponse,
  DbDriverKind,
  InboxListResponse,
  ListProjectMessagesResponse,
  ProjectMessageDetailResponse,
  ProjectMessageReactionMutationResponse,
  ProjectMessageReplyResponse,
  ProjectMessageResponse,
} from "@prood/contracts";
import type { ProjectId, UserId, WorkspaceId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-phase30b-project-messages-secret-at-least-32";
const BASE_URL = "http://127.0.0.1:3000";

function targetDriver(): DbDriverKind {
  const value = process.env.PROOD_TEST_DB;
  if (value !== "sqlite" && value !== "postgres") {
    throw new Error(`PROOD_TEST_DB must be "sqlite" or "postgres" (got: ${String(value)})`);
  }
  return value;
}

class CookieJar {
  private readonly cookies = new Map<string, string>();
  updateFrom(res: Response): void {
    for (const header of res.headers.getSetCookie()) {
      const first = header.split(";")[0];
      if (!first) continue;
      const eq = first.indexOf("=");
      if (eq <= 0) continue;
      const name = first.slice(0, eq).trim();
      const val = first.slice(eq + 1).trim();
      if (!val) this.cookies.delete(name);
      else this.cookies.set(name, val);
    }
  }
  toHeader(): string {
    return Array.from(this.cookies.entries())
      .map(([k, v]) => `${k}=${v}`)
      .join("; ");
  }
}

const messageTargets = [
  ...taskTargets, "project_messages", "project_message_replies", "project_message_reactions",
  "project_message_reply_reactions", "attachments",
] as const;

interface Harness {
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  cleanup: () => Promise<void>;
}

async function guardMessageDenial(
  h: Harness, workspace_id: string, actor_user_id: string, target_id: string,
  operation: string, reason_code: "FORBIDDEN" | "NOT_AUTHOR",
) {
  const event_type = "project.message.write.denied";
  const verify = await guardRejectedWrite(h.db, messageTargets, {
    workspace_id, actor_user_id, channel: "web", event_type, target_id, reason_code,
  });
  return async () => {
    await verify();
    const events = await h.db.kysely.selectFrom("outbox_events").select("target_type")
      .where("event_type", "=", event_type).where("target_id", "=", target_id)
      .where("action", "=", "project.message." + operation).execute();
    const target_type = reason_code === "FORBIDDEN" ? "project"
      : operation.startsWith("reply.") ? "project_message_reply" : "project_message";
    expect(events).toEqual([{ target_type }]);
  };
}

async function createHarness(): Promise<Harness> {
  const driver = targetDriver();
  const dir = mkdtempSync(join(tmpdir(), "prood-p30b-"));
  let db: KyselyBackedDatabaseClient;
  let schemaName: string | null = null;
  let pgUrl: string | null = null;

  if (driver === "sqlite") {
    db = createSqliteDatabase({ filePath: join(dir, "test.sqlite") });
  } else {
    pgUrl = process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/prood_test";
    schemaName = `p30b_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    await createPostgresSchema(pgUrl, schemaName);
    db = createPostgresDatabase({ connectionString: pgUrl, schema: schemaName });
  }
  const mig = await db.migrate();
  expect(mig.currentVersion).toBe(90);
  await db.uow.run(async (repos) => {
    await repos.instanceSettings.update({
      signupMode: "allowed_domains",
      allowedDomains: ["example.com"],
      updatedAt: new Date().toISOString(),
    });
  });

  const clock = { now: () => new Date() };
  const idGenerator = createSystemIdGenerator();
  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: BASE_URL,
    trustedOrigins: [BASE_URL],
    mcpResource: `${BASE_URL}/mcp`,
  });
  const realtimeHub = createRealtimeHub();
  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    trustedOrigins: [BASE_URL],
    realtimeHub,
    routeRateLimit: false,
  });

  return {
    db,
    app,
    cleanup: async () => {
      await db.close();
      if (pgUrl && schemaName) {
        await dropPostgresSchema(pgUrl, schemaName);
      }
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

async function req(
  app: ReturnType<typeof createApp>,
  path: string,
  opts: { method?: string; jar?: CookieJar; json?: unknown } = {},
): Promise<Response> {
  const headers = new Headers();
  if (opts.jar) {
    const cookie = opts.jar.toHeader();
    if (cookie) headers.set("cookie", cookie);
  }
  let body: string | undefined;
  if (opts.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.json);
  }
  const method = opts.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    headers.set("origin", BASE_URL);
  }
  const res = await app.request(`${BASE_URL}${path}`, { method, headers, body });
  opts.jar?.updateFrom(res);
  return res;
}

async function signUp(
  app: ReturnType<typeof createApp>,
  db: KyselyBackedDatabaseClient,
  email: string,
  name: string,
  isInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const res = await req(app, "/api/auth/sign-up/email", {
    method: "POST",
    jar,
    json: { email, password: "Password123!", name },
  });
  expect(res.status).toBe(200);
  const me = await (await req(app, "/api/v1/me", { jar })).json() as { user: { id: UserId } };
  if (isInstanceAdmin) {
    await db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", me.user.id)
      .execute();
  }
  return { jar, userId: me.user.id };
}

describe("Phase 30 PR-B: Project Messages contract tests", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()?.();
    }
  });

  it("supports CRUD, pin sorting, LIKE-escaped search, replies, reactions, inbox mention/participant alerts, preview scrub, task conversion, and RBAC", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);

    const admin = await signUp(h.app, h.db, "admin@example.com", "Admin User", true);
    const member = await signUp(h.app, h.db, "alice@example.com", "Alice", false);
    const viewer = await signUp(h.app, h.db, "viewer@example.com", "Viewer User", false);
    const outsider = await signUp(h.app, h.db, "outsider@example.com", "Outsider", false);

    const wsRes = await req(h.app, "/api/v1/workspaces", {
      method: "POST",
      jar: admin.jar,
      json: { name: "Msg WS", slug: "msg-ws" },
    });
    expect(wsRes.status).toBe(201);
    const wsId = ((await wsRes.json()) as { workspace: { id: WorkspaceId } }).workspace.id;

    const idGen = createSystemIdGenerator();
    await h.db.uow.run(async (repos) => {
      for (const [userId, role] of [
        [member.userId, "member"],
        [viewer.userId, "viewer"],
      ] as const) {
        await repos.memberships.create({
          id: idGen.next("mbr"),
          workspaceId: wsId,
          userId,
          role,
          createdAt: new Date().toISOString(),
        });
      }
    });

    const prjRes = await req(h.app, `/api/v1/workspaces/${wsId}/projects`, {
      method: "POST",
      jar: admin.jar,
      json: { name: "Comms", visibility: "private" },
    });
    expect(prjRes.status).toBe(201);
    const prjId = ((await prjRes.json()) as { project: { id: ProjectId } }).project.id;

    // Grant member and viewer access; outsider has none.
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/members`, {
        method: "POST",
        jar: admin.jar,
        json: { userId: member.userId, role: "member" },
      })).status,
    ).toBe(201);
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/members`, {
        method: "POST",
        jar: admin.jar,
        json: { userId: viewer.userId, role: "viewer" },
      })).status,
    ).toBe(201);

    // Outsider gets 404 (no existence leak)
    expect((await req(h.app, `/api/v1/projects/${prjId}/messages`, { jar: outsider.jar })).status).toBe(404);

    // Viewer can read (200) but cannot create (403)
    expect((await req(h.app, `/api/v1/projects/${prjId}/messages`, { jar: viewer.jar })).status).toBe(200);
    const verifyDeniedCreate = await guardMessageDenial(h, wsId, viewer.userId, prjId, "create", "FORBIDDEN");
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages`, {
        method: "POST",
        jar: viewer.jar,
        json: { title: "Nope", body: "Viewer cannot post" },
      })).status,
    ).toBe(403);
    await verifyDeniedCreate();

    // Admin posts message with 100%_special text and mentions @alice
    const c1 = await req(h.app, `/api/v1/projects/${prjId}/messages`, {
      method: "POST",
      jar: admin.jar,
      json: { title: "Launch 100%_ready", body: "Hey @alice please check **specs**!" },
    });
    expect(c1.status).toBe(201);
    const msg1 = ((await c1.json()) as ProjectMessageResponse).message;

    // Verify Alice received mention inbox notification
    const aliceInboxRes = await req(h.app, `/api/v1/workspaces/${wsId}/inbox`, { jar: member.jar });
    expect(aliceInboxRes.status).toBe(200);
    const aliceInbox = (await aliceInboxRes.json()) as InboxListResponse;
    const mentionItem = aliceInbox.items.find((i) => i.messageId === msg1.id && i.kind === "mention");
    expect(mentionItem).toBeTruthy();
    expect(mentionItem?.bodyPreview).toContain("specs");

    // Second message posted and pinned -> should sort above msg1
    const c2 = await req(h.app, `/api/v1/projects/${prjId}/messages`, {
      method: "POST",
      jar: member.jar,
      json: { title: "Pinned Update", body: "Important status" },
    });
    expect(c2.status).toBe(201);
    const msg2 = ((await c2.json()) as ProjectMessageResponse).message;

    const detailPath = `/api/v1/projects/${prjId}/messages/${msg2.id}`;
    const visible = await req(h.app, detailPath, { jar: viewer.jar });
    expect(visible.status).toBe(200);
    expect(await visible.text()).toContain(msg2.id);
    const hidden = await req(h.app, detailPath, { jar: outsider.jar });
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain(msg2.id);

    const messages = `/api/v1/projects/${prjId}/messages`;
    for (const [expectedVersion, status] of [[undefined, 400], [msg2.version + 1, 409]] as const) {
      const verifyPin = await guardRejectedWrite(h.db, messageTargets);
      const rejected = await req(h.app, messages + "/" + msg2.id + "/pin", {
        method: "POST", jar: admin.jar, json: { expectedVersion, pinned: true },
      });
      expect(rejected.status).toBe(status);
      await verifyPin();
    }
    const verifyViewerPin = await guardMessageDenial(h, wsId, viewer.userId, prjId, "pin", "FORBIDDEN");
    expect((await req(h.app, messages + "/" + msg2.id + "/pin", {
      method: "POST", jar: viewer.jar, json: { expectedVersion: msg2.version, pinned: true },
    })).status).toBe(403);
    await verifyViewerPin();
    const pinRes = await req(h.app, `/api/v1/projects/${prjId}/messages/${msg2.id}/pin`, {
      method: "POST",
      jar: admin.jar,
      json: { expectedVersion: msg2.version, pinned: true },
    });
    expect(pinRes.status).toBe(200);

    const listAll = (await (await req(h.app, `/api/v1/projects/${prjId}/messages`, { jar: admin.jar })).json()) as ListProjectMessagesResponse;
    expect(listAll.items.map((m) => m.id)).toEqual([msg2.id, msg1.id]);

    // Pinned-only filter
    const listPinned = (await (await req(h.app, `/api/v1/projects/${prjId}/messages?pinnedOnly=true`, { jar: admin.jar })).json()) as ListProjectMessagesResponse;
    expect(listPinned.items.map((m) => m.id)).toEqual([msg2.id]);

    // LIKE escaping search: "100%_ready" must match msg1, NOT "100Xready"
    const searchRes = (await (await req(h.app, `/api/v1/projects/${prjId}/messages?q=${encodeURIComponent("100%_ready")}`, { jar: admin.jar })).json()) as ListProjectMessagesResponse;
    expect(searchRes.items.map((m) => m.id)).toEqual([msg1.id]);

    // Member cannot edit or delete admin's message (403)
    const verifyDeniedUpdate = await guardMessageDenial(h, wsId, member.userId, msg1.id, "update", "NOT_AUTHOR");
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}`, {
        method: "PATCH",
        jar: member.jar,
        json: { expectedVersion: msg1.version, title: "Hijack" },
      })).status,
    ).toBe(403);
    await verifyDeniedUpdate();
    const verifyDeniedDelete = await guardMessageDenial(h, wsId, member.userId, msg1.id, "delete", "NOT_AUTHOR");
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}?expectedVersion=${msg1.version}`, {
        method: "DELETE",
        jar: member.jar,
      })).status,
    ).toBe(403);
    await verifyDeniedDelete();

    // Edit syncs inbox body_preview
    for (const [expectedVersion, status] of [[undefined, 400], [msg1.version + 1, 409]] as const) {
      const verifyEdit = await guardRejectedWrite(h.db, messageTargets);
      const rejected = await req(h.app, messages + "/" + msg1.id, {
        method: "PATCH", jar: admin.jar, json: { expectedVersion, body: "Rejected" },
      });
      expect(rejected.status).toBe(status);
      await verifyEdit();
    }
    const editRes = await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}`, {
      method: "PATCH",
      jar: admin.jar,
      json: { expectedVersion: msg1.version, body: "Hey @alice updated_snippet" },
    });
    expect(editRes.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "project.message.updated" && e.targetId === msg1.id))
      .toEqual([expect.objectContaining({ actorUserId: admin.userId, outcome: "succeeded" })]);
    const msg1Updated = ((await editRes.json()) as ProjectMessageResponse).message;
    const inboxAfterEdit = (await (await req(h.app, `/api/v1/workspaces/${wsId}/inbox`, { jar: member.jar })).json()) as InboxListResponse;
    expect(inboxAfterEdit.items.find((i) => i.id === mentionItem!.id)?.bodyPreview).toContain("updated_snippet");

    // Alice replies -> Admin gets project_message inbox notification
    const replyRes = await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}/replies`, {
      method: "POST",
      jar: member.jar,
      json: { body: "On it!" },
    });
    expect(replyRes.status).toBe(201);
    const reply1 = ((await replyRes.json()) as ProjectMessageReplyResponse).reply;
    const adminInbox = (await (await req(h.app, `/api/v1/workspaces/${wsId}/inbox`, { jar: admin.jar })).json()) as InboxListResponse;
    expect(adminInbox.items.some((i) => i.kind === "project_message" && i.messageId === msg1.id && i.replyId === reply1.id)).toBe(true);

    // Idempotent reaction add/remove on message & reply
    const react = async (suffix: string, jar: typeof member.jar, emoji: string) => {
      const pair = await raceOneEvent(h.db, "project.message.reaction.added", () =>
        req(h.app, messages + "/" + msg1.id + suffix + "/reactions", { method: "POST", jar, json: { emoji } }));
      for (const response of pair) {
        expect(response.status).toBe(200);
        const result = await response.json() as ProjectMessageReactionMutationResponse;
        expect(result.reactions[0]).toMatchObject({ emoji, count: 1, reactedByMe: true });
      }
    };
    await react("", member.jar, "rocket");
    await react("/replies/" + reply1.id, admin.jar, "check");

    // Use real reactions for both removals, and a different emoji for the attempted addition.
    const replyReactions = "/replies/" + reply1.id + "/reactions";
    for (const [operation, method, suffix] of [
      ["reaction.remove", "DELETE", "/reactions/rocket"],
      ["reply.reaction.add", "POST", replyReactions],
      ["reply.reaction.remove", "DELETE", replyReactions + "/check"],
    ] as const) {
      const verify = await guardMessageDenial(h, wsId, viewer.userId, prjId, operation, "FORBIDDEN");
      const response = await req(h.app, messages + "/" + msg1.id + suffix, {
        method, jar: viewer.jar, ...(method === "POST" ? { json: { emoji: "rocket" } } : {}),
      });
      expect(response.status, operation).toBe(403);
      await verify();
    }

    // Detail includes replies + reactions
    const detail = (await (await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}`, { jar: admin.jar })).json()) as ProjectMessageDetailResponse;
    expect(detail.replies).toHaveLength(1);
    expect(detail.replies[0]?.reactions[0]?.emoji).toBe("check");
    const messagePath = `/api/v1/projects/${prjId}/messages/${msg1.id}`;
    for (const [suffix, jar] of [
      ["/reactions/rocket", member.jar],
      ["/replies/" + reply1.id + "/reactions/check", admin.jar],
    ] as const) {
      const pair = await raceOneEvent(h.db, "project.message.reaction.removed", () =>
        req(h.app, messagePath + suffix, { method: "DELETE", jar }));
      for (const removed of pair) {
        expect(removed.status).toBe(200);
        expect(((await removed.json()) as ProjectMessageReactionMutationResponse).reactions).toEqual([]);
      }
    }

    // Convert msg1 to task; duplicate fails with 409; after task delete, re-convert succeeds
    for (const [json, status] of [[{}, 400], [{ expectedVersion: detail.message.version + 1 }, 409],
      [{ replyId: reply1.id, expectedVersion: reply1.version + 1 }, 409]] as const) {
      const verifyConversion = await guardRejectedWrite(h.db, messageTargets);
      const stale = await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}/convert-to-task`,
        { method: "POST", jar: admin.jar, json });
      expect(stale.status).toBe(status);
      await verifyConversion();
    }
    const conv1 = await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}/convert-to-task`, {
      method: "POST",
      jar: admin.jar,
      json: { expectedVersion: detail.message.version, title: "Follow-up task" },
    });
    expect(conv1.status).toBe(201);
    const conv1Data = (await conv1.json()) as ConvertProjectMessageToTaskResponse;
    expect(conv1Data.task.title).toBe("Follow-up task");
    expect(conv1Data.message?.convertedTask?.id).toBe(conv1Data.task.id);

    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}/convert-to-task`, {
        method: "POST",
        jar: admin.jar,
        json: {},
      })).status,
    ).toBe(409);

    expect(
      (await req(h.app, `/api/v1/tasks/${conv1Data.task.id}?expectedVersion=${conv1Data.task.version}`, {
        method: "DELETE",
        jar: admin.jar,
      })).status,
    ).toBe(200);

    const conv2 = await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}/convert-to-task`, {
      method: "POST",
      jar: admin.jar,
      json: { expectedVersion: conv1Data.message!.version, title: "Re-converted task" },
    });
    expect(conv2.status).toBe(201);

    // Delete msg1 -> hides inbox items and scrubs body_preview for both message & reply notifications
    const latestMsg1 = ((await (await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}`, { jar: admin.jar })).json()) as ProjectMessageDetailResponse).message;
    for (const [query, status] of [["", 400], ["?expectedVersion=" + msg1.version, 409]] as const) {
      const verifyDelete = await guardRejectedWrite(h.db, messageTargets);
      expect((await req(h.app, messages + "/" + msg1.id + query, { method: "DELETE", jar: admin.jar })).status).toBe(status);
      await verifyDelete();
    }
    const delRes = await req(h.app, `/api/v1/projects/${prjId}/messages/${msg1.id}?expectedVersion=${latestMsg1.version}`, {
      method: "DELETE",
      jar: admin.jar,
    });
    expect(delRes.status).toBe(200);
    const messageAudit = (await h.db.uow.run(r => r.outbox.listAll()))
      .filter(e => e.projectId === prjId && e.targetId === msg1.id);
    for (const [eventType, actorUserId] of [
      ["project.message.created", admin.userId], ["project.message.deleted", admin.userId],
      ["project.message.reply.created", member.userId],
    ] as const) {
      const rows = messageAudit.filter(e => e.eventType === eventType);
      expect(rows, eventType).toEqual([expect.objectContaining({ actorUserId, outcome: "succeeded" })]);
      if (eventType === "project.message.reply.created") expect(rows[0]!.payload.replyId).toBe(reply1.id);
    }
    for (const eventType of ["project.message.reaction.added", "project.message.reaction.removed"]) {
      const reactions = messageAudit.filter(e => e.eventType === eventType);
      expect(reactions, eventType).toHaveLength(2);
      for (const [actorUserId, emoji, replyId] of [
        [member.userId, "rocket", undefined], [admin.userId, "check", reply1.id],
      ] as const) {
        const row = reactions.find(e => e.actorUserId === actorUserId);
        expect(row).toMatchObject({ outcome: "succeeded", payload: { emoji, messageId: msg1.id } });
        expect(row!.payload.replyId).toBe(replyId);
      }
    }

    const scrubbedRows = await h.db.kysely
      .selectFrom("inbox_items")
      .select(["id", "body_preview"])
      .where("message_id", "=", msg1.id)
      .execute();
    expect(scrubbedRows.length).toBeGreaterThanOrEqual(2);
    for (const row of scrubbedRows) {
      expect(row.body_preview).toBe("");
    }

    const aliceInboxAfterDel = (await (await req(h.app, `/api/v1/workspaces/${wsId}/inbox`, { jar: member.jar })).json()) as InboxListResponse;
    expect(aliceInboxAfterDel.items.some((i) => i.messageId === msg1.id)).toBe(false);

    // Archive project -> writes return 409
    const projBeforeArchive = await h.db.kysely
      .selectFrom("projects")
      .select("version")
      .where("id", "=", prjId)
      .executeTakeFirstOrThrow();
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/archive`, {
        method: "POST",
        jar: admin.jar,
        json: { expectedVersion: Number(projBeforeArchive.version) },
      })).status,
    ).toBe(200);

    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages`, {
        method: "POST",
        jar: admin.jar,
        json: { title: "Archived post", body: "Should fail" },
      })).status,
    ).toBe(409);

    // Outbox recorded project.message.* events
    const outboxRows = await h.db.kysely
      .selectFrom("outbox_events")
      .select("event_type")
      .where("project_id", "=", prjId)
      .execute();
    const types = new Set(outboxRows.map((r) => r.event_type));
    expect(types.has("project.message.created")).toBe(true);
    expect(types.has("project.message.reply.created")).toBe(true);
    expect(types.has("project.message.reaction.added")).toBe(true);
    expect(types.has("project.message.deleted")).toBe(true);
  });

  it("covers T1-T6/T8 regressions: inbox cache key, converted-task authz/delete, idempotency, cursor paging, realtime filtering, media/title/mention/query/archived-prefix", async () => {
    const h = await createHarness();
    cleanups.push(h.cleanup);

    const admin = await signUp(h.app, h.db, "admin2@example.com", "Admin2", true);
    const alice = await signUp(h.app, h.db, "alice2@example.com", "Alice2", false);
    const bob = await signUp(h.app, h.db, "bob2@example.com", "Bob2", false);
    const viewer = await signUp(h.app, h.db, "viewer2@example.com", "Viewer2", false);
    const wsOnly = await signUp(h.app, h.db, "wsonly@example.com", "WsOnly", false);

    const wsRes = await req(h.app, "/api/v1/workspaces", {
      method: "POST",
      jar: admin.jar,
      json: { name: "Reg WS", slug: "reg-ws" },
    });
    expect(wsRes.status).toBe(201);
    const wsId = ((await wsRes.json()) as { workspace: { id: WorkspaceId } }).workspace.id;

    const idGen = createSystemIdGenerator();
    await h.db.uow.run(async (repos) => {
      for (const [userId, role] of [
        [alice.userId, "member"],
        [bob.userId, "member"],
        [viewer.userId, "viewer"],
        [wsOnly.userId, "member"],
      ] as const) {
        await repos.memberships.create({
          id: idGen.next("mbr"),
          workspaceId: wsId,
          userId,
          role,
          createdAt: new Date().toISOString(),
        });
      }
    });

    const prjRes = await req(h.app, `/api/v1/workspaces/${wsId}/projects`, {
      method: "POST",
      jar: admin.jar,
      json: { name: "Alpha", visibility: "private" },
    });
    expect(prjRes.status).toBe(201);
    const prjId = ((await prjRes.json()) as { project: { id: ProjectId } }).project.id;

    const secretPrjRes = await req(h.app, `/api/v1/workspaces/${wsId}/projects`, {
      method: "POST",
      jar: admin.jar,
      json: { name: "Secret", visibility: "private" },
    });
    expect(secretPrjRes.status).toBe(201);
    const secretPrjId = ((await secretPrjRes.json()) as { project: { id: ProjectId } }).project.id;

    for (const [userId, role] of [
      [alice.userId, "member"],
      [bob.userId, "member"],
      [viewer.userId, "viewer"],
    ] as const) {
      expect(
        (await req(h.app, `/api/v1/projects/${prjId}/members`, {
          method: "POST",
          jar: admin.jar,
          json: { userId, role },
        })).status,
      ).toBe(201);
    }

    // T5: open realtime subscriptions for authorized member (alice) and unauthorized ws member (wsOnly)
    const realtime = createRealtimeUseCases({
      uow: h.db.uow,
      clock: { now: () => new Date() },
      idGenerator: createSystemIdGenerator(),
    });
    const aliceActor = {
      userId: alice.userId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const wsOnlyActor = {
      userId: wsOnly.userId,
      actorType: "user" as const,
      channel: "web" as const,
    };
    const aliceSub = await realtime.openSubscription(aliceActor, wsId, {});
    const wsOnlySub = await realtime.openSubscription(wsOnlyActor, wsId, {});
    expect(aliceSub.ok).toBe(true);
    expect(wsOnlySub.ok).toBe(true);

    // T1 (H1): Create 2 messages mentioning @alice2; delete older first -> newer stays visible in inbox
    const olderRes = await req(h.app, `/api/v1/projects/${prjId}/messages`, {
      method: "POST",
      jar: admin.jar,
      json: { title: "Older msg", body: "Ping @alice2 older" },
    });
    expect(olderRes.status).toBe(201);
    const olderMsg = ((await olderRes.json()) as ProjectMessageResponse).message;

    const newerRes = await req(h.app, `/api/v1/projects/${prjId}/messages`, {
      method: "POST",
      jar: admin.jar,
      json: { title: "Newer msg", body: "Ping @alice2 newer" },
    });
    expect(newerRes.status).toBe(201);
    const newerMsg = ((await newerRes.json()) as ProjectMessageResponse).message;

    // Reply for T5 & T6
    const bobReplyRes = await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}/replies`, {
      method: "POST",
      jar: bob.jar,
      json: { body: "Bob reply" },
    });
    expect(bobReplyRes.status).toBe(201);
    const bobReply = ((await bobReplyRes.json()) as ProjectMessageReplyResponse).reply;

    // T5 check: alice gets project.message.* events; wsOnly gets none
    if (aliceSub.ok && wsOnlySub.ok) {
      const alicePoll = await realtime.pollSubscription(aliceActor, wsId, aliceSub.parsedCursor);
      const wsOnlyPoll = await realtime.pollSubscription(wsOnlyActor, wsId, wsOnlySub.parsedCursor);
      expect(alicePoll.status).toBe("ok");
      expect(wsOnlyPoll.status).toBe("ok");
      if (alicePoll.status === "ok" && wsOnlyPoll.status === "ok") {
        expect(
          alicePoll.items.some((ev) => ev.type === "change" && ev.eventType === "project.message.created"),
        ).toBe(true);
        expect(
          alicePoll.items.some((ev) => ev.type === "change" && ev.eventType === "project.message.reply.created"),
        ).toBe(true);
        expect(
          wsOnlyPoll.items.filter(
            (ev) => ev.type === "change" && ev.eventType.startsWith("project.message."),
          ),
        ).toHaveLength(0);
      }
    }

    // T6: non-author member cannot edit or delete Bob's reply
    const verifyDeniedReplyUpdate = await guardMessageDenial(h, wsId, alice.userId, bobReply.id, "reply.update", "NOT_AUTHOR");
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}/replies/${bobReply.id}`, {
        method: "PATCH",
        jar: alice.jar,
        json: { expectedVersion: bobReply.version, body: "Hijack" },
      })).status,
    ).toBe(403);
    await verifyDeniedReplyUpdate();
    const verifyDeniedReplyDelete = await guardMessageDenial(h, wsId, alice.userId, bobReply.id, "reply.delete", "NOT_AUTHOR");
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}/replies/${bobReply.id}?expectedVersion=${bobReply.version}`, {
        method: "DELETE",
        jar: alice.jar,
      })).status,
    ).toBe(403);
    await verifyDeniedReplyDelete();

    const replyPath = `/api/v1/projects/${prjId}/messages/${newerMsg.id}/replies/${bobReply.id}`;
    const editReply = (expectedVersion?: number) => req(h.app, replyPath, {
      method: "PATCH", jar: bob.jar, json: { body: "Edited by Bob", expectedVersion },
    });
    const verifyMissingReply = await guardRejectedWrite(h.db, messageTargets);
    expect((await editReply()).status).toBe(400);
    await verifyMissingReply();
    const editedReply = await editReply(bobReply.version);
    expect(editedReply.status).toBe(200);
    const updated = ((await editedReply.json()) as ProjectMessageReplyResponse).reply;
    expect(updated).toMatchObject({ body: "Edited by Bob", version: bobReply.version + 1 });
    const verifyReply = await guardRejectedWrite(h.db, messageTargets);
    expect((await editReply(bobReply.version)).status).toBe(409);
    await verifyReply();
    const removeReply = (query: string) => req(h.app, replyPath + query, { method: "DELETE", jar: bob.jar });
    expect((await removeReply("")).status).toBe(400);
    await verifyReply();
    expect((await removeReply("?expectedVersion=" + bobReply.version)).status).toBe(409);
    await verifyReply();
    expect((await removeReply("?expectedVersion=" + updated.version)).status).toBe(200);
    const replyEvents = await h.db.uow.run(r => r.outbox.listAll());
    for (const eventType of ["project.message.reply.updated", "project.message.reply.deleted"]) {
      expect(replyEvents.filter(e => e.eventType === eventType && e.targetId === newerMsg.id))
        .toEqual([expect.objectContaining({ actorUserId: bob.userId, outcome: "succeeded" })]);
    }

    // T6: viewer gets 403 on reply, reaction, and convert
    const verifyDeniedReplyCreate = await guardMessageDenial(h, wsId, viewer.userId, prjId, "reply.create", "FORBIDDEN");
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}/replies`, {
        method: "POST",
        jar: viewer.jar,
        json: { body: "Viewer reply" },
      })).status,
    ).toBe(403);
    await verifyDeniedReplyCreate();
    const verifyDeniedReactionAdd = await guardMessageDenial(h, wsId, viewer.userId, prjId, "reaction.add", "FORBIDDEN");
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}/reactions`, {
        method: "POST",
        jar: viewer.jar,
        json: { emoji: "thumbs_up" },
      })).status,
    ).toBe(403);
    await verifyDeniedReactionAdd();
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}/convert-to-task`, {
        method: "POST",
        jar: viewer.jar,
        json: {},
      })).status,
    ).toBe(403);

    // T8 (M5): external markdown image returns 422 on message create/update and reply create
    const extImgCreate = await req(h.app, `/api/v1/projects/${prjId}/messages`, {
      method: "POST",
      jar: admin.jar,
      json: { title: "Bad img", body: "![x](https://evil.example/a.png)" },
    });
    expect(extImgCreate.status).toBe(422);
    expect(((await extImgCreate.json()) as { error?: { code?: string } }).error?.code).toBe(
      "INVALID_MEDIA_REFERENCE",
    );

    const extImgPatch = await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}`, {
      method: "PATCH",
      jar: admin.jar,
      json: { expectedVersion: newerMsg.version, body: "![x](https://evil.example/b.png)" },
    });
    expect(extImgPatch.status).toBe(422);

    const extImgReply = await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}/replies`, {
      method: "POST",
      jar: admin.jar,
      json: { body: "![x](https://evil.example/c.png)" },
    });
    expect(extImgReply.status).toBe(422);

    // T8 (L8 + M7): editing message updates inbox_items.title and notifies newly added @bob2
    const editNewer = await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}`, {
      method: "PATCH",
      jar: admin.jar,
      json: {
        expectedVersion: newerMsg.version,
        title: "Newer renamed",
        body: "Ping @alice2 and now @bob2",
      },
    });
    expect(editNewer.status).toBe(200);
    const newerAfterEdit = ((await editNewer.json()) as ProjectMessageResponse).message;

    const bobInboxAfterEdit = (await (await req(h.app, `/api/v1/workspaces/${wsId}/inbox`, { jar: bob.jar })).json()) as InboxListResponse;
    expect(bobInboxAfterEdit.items.some((i) => i.messageId === newerMsg.id && i.kind === "mention")).toBe(true);

    const aliceInboxAfterRename = (await (await req(h.app, `/api/v1/workspaces/${wsId}/inbox`, { jar: alice.jar })).json()) as InboxListResponse;
    expect(
      aliceInboxAfterRename.items.find((i) => i.messageId === newerMsg.id && i.kind === "mention")?.title,
    ).toBe("Newer renamed");

    // T8 (L9): q > 200 chars returns 400
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages?q=${"a".repeat(201)}`, { jar: admin.jar })).status,
    ).toBe(400);

    // T1 continued: delete older first -> alice still sees newer; delete newer -> alice sees neither
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${olderMsg.id}?expectedVersion=${olderMsg.version}`, {
        method: "DELETE",
        jar: admin.jar,
      })).status,
    ).toBe(200);
    const aliceInboxMid = (await (await req(h.app, `/api/v1/workspaces/${wsId}/inbox`, { jar: alice.jar })).json()) as InboxListResponse;
    expect(aliceInboxMid.items.some((i) => i.messageId === olderMsg.id)).toBe(false);
    expect(aliceInboxMid.items.some((i) => i.messageId === newerMsg.id)).toBe(true);

    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${newerMsg.id}?expectedVersion=${newerAfterEdit.version}`, {
        method: "DELETE",
        jar: admin.jar,
      })).status,
    ).toBe(200);
    const aliceInboxEnd = (await (await req(h.app, `/api/v1/workspaces/${wsId}/inbox`, { jar: alice.jar })).json()) as InboxListResponse;
    expect(aliceInboxEnd.items.some((i) => i.messageId === newerMsg.id)).toBe(false);

    // T2 (H2 + L2) & T3 (M2 + L6): convert, idempotency replay, replyId:null, move to private project, delete task
    const convSrc1 = ((await (await req(h.app, `/api/v1/projects/${prjId}/messages`, {
      method: "POST",
      jar: admin.jar,
      json: { title: "Move target msg", body: "Convert me" },
    })).json()) as ProjectMessageResponse).message;

    const idemKey = `conv-idem-${Date.now()}`;
    const conv1Res = await req(h.app, `/api/v1/projects/${prjId}/messages/${convSrc1.id}/convert-to-task`, {
      method: "POST",
      jar: admin.jar,
      json: { expectedVersion: convSrc1.version, title: "Moved task", idempotencyKey: idemKey, replyId: null },
    });
    expect(conv1Res.status).toBe(201);
    const conv1Data = (await conv1Res.json()) as ConvertProjectMessageToTaskResponse;

    const convReplayRes = await req(h.app, `/api/v1/projects/${prjId}/messages/${convSrc1.id}/convert-to-task`, {
      method: "POST",
      jar: admin.jar,
      json: { expectedVersion: convSrc1.version, title: "Moved task", idempotencyKey: idemKey, replyId: null },
    });
    expect(convReplayRes.status).toBe(201);
    const convReplayData = (await convReplayRes.json()) as ConvertProjectMessageToTaskResponse;
    expect(convReplayData.task.id).toBe(conv1Data.task.id);

    // Move converted task to secretPrjId -> alice sees convertedTask === null, admin still sees it
    const moveRes = await req(h.app, `/api/v1/tasks/${conv1Data.task.id}/move`, {
      method: "POST",
      jar: admin.jar,
      json: { projectId: secretPrjId, expectedVersion: conv1Data.task.version },
    });
    expect(moveRes.status).toBe(200);
    const aliceDetailMoved = (await (await req(h.app, `/api/v1/projects/${prjId}/messages/${convSrc1.id}`, { jar: alice.jar })).json()) as ProjectMessageDetailResponse;
    expect(aliceDetailMoved.message.convertedTask).toBeNull();
    const adminDetailMoved = (await (await req(h.app, `/api/v1/projects/${prjId}/messages/${convSrc1.id}`, { jar: admin.jar })).json()) as ProjectMessageDetailResponse;
    expect(adminDetailMoved.message.convertedTask?.id).toBe(conv1Data.task.id);

    // Delete converted task in same project -> member sees deleted:true, title:""
    const convSrc2 = ((await (await req(h.app, `/api/v1/projects/${prjId}/messages`, {
      method: "POST",
      jar: admin.jar,
      json: { title: "Delete task msg", body: "Convert then delete" },
    })).json()) as ProjectMessageResponse).message;
    const conv2Data = (await (await req(h.app, `/api/v1/projects/${prjId}/messages/${convSrc2.id}/convert-to-task`, {
      method: "POST",
      jar: admin.jar,
      json: { expectedVersion: convSrc2.version, title: "Ephemeral task" },
    })).json()) as ConvertProjectMessageToTaskResponse;
    expect(
      (await req(h.app, `/api/v1/tasks/${conv2Data.task.id}?expectedVersion=${conv2Data.task.version}`, {
        method: "DELETE",
        jar: admin.jar,
      })).status,
    ).toBe(200);
    const aliceDetailDelTask = (await (await req(h.app, `/api/v1/projects/${prjId}/messages/${convSrc2.id}`, { jar: alice.jar })).json()) as ProjectMessageDetailResponse;
    expect(aliceDetailDelTask.message.convertedTask).toMatchObject({
      id: conv2Data.task.id,
      deleted: true,
      title: "",
    });

    // T4: pin boundary + equal-timestamp cursor pagination (limit=1)
    const pMsgs: ProjectMessageResponse["message"][] = [];
    for (let i = 0; i < 4; i++) {
      const r = await req(h.app, `/api/v1/projects/${prjId}/messages`, {
        method: "POST",
        jar: admin.jar,
        json: { title: `Page ${i}`, body: `Body ${i}` },
      });
      expect(r.status).toBe(201);
      pMsgs.push(((await r.json()) as ProjectMessageResponse).message);
    }
    const pinned1 = pMsgs[0]!;
    const pinned2 = pMsgs[1]!;
    const unpinned1 = pMsgs[2]!;
    const unpinned2 = pMsgs[3]!;
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${pinned1.id}/pin`, {
        method: "POST",
        jar: admin.jar,
        json: { expectedVersion: pinned1.version, pinned: true },
      })).status,
    ).toBe(200);
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/messages/${pinned2.id}/pin`, {
        method: "POST",
        jar: admin.jar,
        json: { expectedVersion: pinned2.version, pinned: true },
      })).status,
    ).toBe(200);

    const samePinnedAt = "2026-12-22T12:00:00.000Z";
    const sameCreatedAt = "2026-12-22T11:00:00.000Z";
    await h.db.kysely
      .updateTable("project_messages")
      .set({ pinned_at: samePinnedAt })
      .where("id", "in", [pinned1.id, pinned2.id])
      .execute();
    await h.db.kysely
      .updateTable("project_messages")
      .set({ created_at: sameCreatedAt })
      .where("id", "in", [unpinned1.id, unpinned2.id])
      .execute();

    const collected: string[] = [];
    let cursor: string | null = null;
    for (let step = 0; step < 12; step++) {
      const qs = cursor ? `?limit=1&cursor=${encodeURIComponent(cursor)}` : "?limit=1";
      const page = (await (await req(h.app, `/api/v1/projects/${prjId}/messages${qs}`, { jar: admin.jar })).json()) as ListProjectMessagesResponse;
      collected.push(...page.items.map((m) => m.id));
      cursor = page.nextCursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(new Set(collected).size).toBe(collected.length);
    for (const id of [pinned1.id, pinned2.id, unpinned1.id, unpinned2.id]) {
      expect(collected).toContain(id);
    }
    // Both pinned messages must appear before both unpinned messages
    expect(collected.slice(0, 2).sort()).toEqual([pinned1.id, pinned2.id].sort());

    // T8 (H3): enable dev projects + dev prefix "MSG", archive project -> prefix read returns 200, write returns 409
    expect(
      (await req(h.app, `/api/v1/workspaces/${wsId}/settings`, {
        method: "PATCH",
        jar: admin.jar,
        json: {
          expectedUpdatedAt: (await (await req(h.app, `/api/v1/workspaces/${wsId}/settings`, { jar: admin.jar })).json() as {settings: {updatedAt: string}}).settings.updatedAt,
          devProjectsEnabled: true },
      })).status,
    ).toBe(200);
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/dev-settings/enable`, {
        method: "POST",
        jar: admin.jar,
        json: { prefix: "MSG" },
      })).status,
    ).toBe(200);
    const projVer = await h.db.kysely
      .selectFrom("projects")
      .select("version")
      .where("id", "=", prjId)
      .executeTakeFirstOrThrow();
    expect(
      (await req(h.app, `/api/v1/projects/${prjId}/archive`, {
        method: "POST",
        jar: admin.jar,
        json: { expectedVersion: Number(projVer.version) },
      })).status,
    ).toBe(200);

    expect((await req(h.app, "/api/v1/projects/MSG/messages", { jar: admin.jar })).status).toBe(200);
    expect(
      (await req(h.app, "/api/v1/projects/MSG/messages", {
        method: "POST",
        jar: admin.jar,
        json: { title: "Archived via prefix", body: "Should fail" },
      })).status,
    ).toBe(409);

    // Codex P2 #3: idempotency replay rechecks live task authz (404 after move) & returns live title after edit
    const replayPrjRes = await req(h.app, `/api/v1/workspaces/${wsId}/projects`, {
      method: "POST",
      jar: admin.jar,
      json: { name: "Replay Active", visibility: "private" },
    });
    expect(replayPrjRes.status).toBe(201);
    const replayPrjId = ((await replayPrjRes.json()) as { project: { id: ProjectId } }).project.id;
    expect(
      (await req(h.app, `/api/v1/projects/${replayPrjId}/members`, {
        method: "POST",
        jar: admin.jar,
        json: { userId: alice.userId, role: "member" },
      })).status,
    ).toBe(201);

    const replayMsg = ((await (await req(h.app, `/api/v1/projects/${replayPrjId}/messages`, {
      method: "POST",
      jar: alice.jar,
      json: { title: "Replay Msg", body: "Convert by Alice" },
    })).json()) as ProjectMessageResponse).message;

    const aliceIdemKey = `alice-conv-${Date.now()}`;
    const aliceConv = (await (await req(h.app, `/api/v1/projects/${replayPrjId}/messages/${replayMsg.id}/convert-to-task`, {
      method: "POST",
      jar: alice.jar,
      json: { expectedVersion: replayMsg.version, idempotencyKey: aliceIdemKey },
    })).json()) as ConvertProjectMessageToTaskResponse;

    // Edit source message title -> retrying identical request with omitted title still replays 201
    const editSourceRes = await req(h.app, `/api/v1/projects/${replayPrjId}/messages/${replayMsg.id}`, {
      method: "PATCH",
      jar: alice.jar,
      json: { expectedVersion: aliceConv.message!.version, title: "Source Message Renamed" },
    });
    expect(editSourceRes.status).toBe(200);

    // Edit task title -> replay returns live updated title
    const patchTaskRes = await req(h.app, `/api/v1/tasks/${aliceConv.task.id}`, {
      method: "PATCH",
      jar: admin.jar,
      json: { expectedVersion: aliceConv.task.version, title: "Live Renamed Title" },
    });
    expect(patchTaskRes.status).toBe(200);
    const patchedTaskVer = ((await patchTaskRes.json()) as { task: { version: number } }).task.version;

    const replayLiveRes = await req(h.app, `/api/v1/projects/${replayPrjId}/messages/${replayMsg.id}/convert-to-task`, {
      method: "POST",
      jar: alice.jar,
      json: { expectedVersion: replayMsg.version, idempotencyKey: aliceIdemKey },
    });
    expect(replayLiveRes.status).toBe(201);
    expect(((await replayLiveRes.json()) as ConvertProjectMessageToTaskResponse).task.title).toBe(
      "Live Renamed Title",
    );

    // Move task into secretPrjId -> Alice replay returns 404 (no leaked cached TaskDto)
    expect(
      (await req(h.app, `/api/v1/tasks/${aliceConv.task.id}/move`, {
        method: "POST",
        jar: admin.jar,
        json: { projectId: secretPrjId, expectedVersion: patchedTaskVer },
      })).status,
    ).toBe(200);
    const verifyMoved = await guardRejectedWrite(h.db, [...messageTargets, "issue_key_counters"], {
      workspace_id: wsId, actor_user_id: alice.userId, channel: "web",
      event_type: "task.read.denied", target_id: aliceConv.task.id, reason_code: "FORBIDDEN",
    });
    expect(
      (await req(h.app, `/api/v1/projects/${replayPrjId}/messages/${replayMsg.id}/convert-to-task`, {
        method: "POST",
        jar: alice.jar,
        json: { expectedVersion: replayMsg.version, idempotencyKey: aliceIdemKey },
      })).status,
    ).toBe(404);
    await verifyMoved();

    // Codex P2 #1: 101 messages with limit=100 preserves lookahead sentinel row and non-null nextCursor
    const bulkPrjRes = await req(h.app, `/api/v1/workspaces/${wsId}/projects`, {
      method: "POST",
      jar: admin.jar,
      json: { name: "Bulk Paging", visibility: "private" },
    });
    expect(bulkPrjRes.status).toBe(201);
    const bulkPrjId = ((await bulkPrjRes.json()) as { project: { id: ProjectId } }).project.id;
    const baseTime = Date.parse("2026-12-01T00:00:00.000Z");
    await h.db.uow.run(async (repos) => {
      for (let i = 0; i < 101; i++) {
        const ts = new Date(baseTime + i * 1000).toISOString();
        await repos.projectMessages.create({
          id: idGen.next("msg"),
          workspaceId: wsId,
          projectId: bulkPrjId,
          authorUserId: admin.userId,
          title: `Bulk ${i}`,
          body: `Body ${i}`,
          createdAt: ts,
        });
      }
    });
    const page100 = (await (await req(h.app, `/api/v1/projects/${bulkPrjId}/messages?limit=100`, {
      jar: admin.jar,
    })).json()) as ListProjectMessagesResponse;
    expect(page100.items).toHaveLength(100);
    expect(page100.nextCursor).not.toBeNull();
    const page101 = (await (await req(h.app, `/api/v1/projects/${bulkPrjId}/messages?limit=100&cursor=${encodeURIComponent(page100.nextCursor!)}`, {
      jar: admin.jar,
    })).json()) as ListProjectMessagesResponse;
    expect(page101.items).toHaveLength(1);
    expect(page101.nextCursor).toBeNull();
  });
});
