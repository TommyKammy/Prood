import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { createReplayKey } from "@prood/domain";
import { fixtureWrite } from "../fixture-submission.js";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createAttachmentGcUseCase,
  createAttachmentUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
  type AttachmentStoragePort,
  type StorageReadResult,
  type StoredObjectInfo,
  type TransactionRepositories,
  type UnitOfWork,
} from "@prood/application";
import type {
  AttachmentDto,
  DbDriverKind,
  DeleteAttachmentResponse,
  ListAttachmentsResponse,
  UploadAttachmentResponse,
} from "@prood/contracts";
import type {
  AttachmentId,
  AuditActorContext,
  ProjectId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import {
  parseBackupKeyMaterial,
  type KyselyBackedDatabaseClient,
} from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
  exportPostgresSchemaSnapshot,
  importPostgresSchemaSnapshot,
  POSTGRES_MIGRATIONS,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
  SQLITE_MIGRATIONS,
} from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { createProodWorker } from "@prood/worker";

const AUTH_SECRET = "prood-stage3-17-attachments-secret-at-least-32";

const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const VALID_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8");
const FAKE_SVG_PNG = Buffer.from(
  '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>',
  "utf8",
);
const FAKE_HTML_PNG = Buffer.from(
  "<!DOCTYPE html><html><body><script>alert(1)</script></body></html>",
  "utf8",
);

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

interface TestHarness {
  driver: DbDriverKind;
  db: KyselyBackedDatabaseClient;
  sqlitePath: string | null;
  pgSchema: string | null;
  storageDir: string;
  storage: AttachmentStoragePort;
  app: ReturnType<typeof createApp>;
  clock: { now: () => Date; set: (iso: string) => void };
  close(): Promise<void>;
}

const activeHarnesses: TestHarness[] = [];
const extraTempDirs: string[] = [];
const extraSchemas: string[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const harness = activeHarnesses.pop()!;
    await harness.close().catch(() => undefined);
  }
  while (extraTempDirs.length > 0) {
    rmSync(extraTempDirs.pop()!, { recursive: true, force: true });
  }
  while (extraSchemas.length > 0) {
    const schema = extraSchemas.pop()!;
    if (process.env.DATABASE_URL) {
      await dropPostgresSchema(process.env.DATABASE_URL, schema).catch(() => undefined);
    }
  }
});

async function createHarness(options?: {
  storage?: AttachmentStoragePort;
  maxBytes?: number;
}): Promise<TestHarness> {
  const driver = targetDriver();
  let db: KyselyBackedDatabaseClient;
  let sqliteDir: string | null = null;
  let sqlitePath: string | null = null;
  let pgSchema: string | null = null;

  if (driver === "sqlite") {
    sqliteDir = mkdtempSync(join(tmpdir(), "prood-17-sqlite-"));
    sqlitePath = join(sqliteDir, "prood.sqlite");
    db = createSqliteDatabase({ filePath: sqlitePath });
  } else {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL is required for postgres tests");
    pgSchema = `prood_17_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    await createPostgresSchema(url, pgSchema);
    db = createPostgresDatabase({ connectionString: url, schema: pgSchema });
  }
  await db.migrate();

  const storageDir = mkdtempSync(join(tmpdir(), "prood-17-storage-"));
  const storage =
    options?.storage ?? createLocalFsAttachmentStorage({ rootDir: storageDir });

  let currentTime = new Date("2026-12-02T08:00:00.000Z");
  const clock = {
    now: () => new Date(currentTime.getTime()),
    set: (iso: string) => {
      currentTime = new Date(iso);
    },
  };
  const idGenerator = createSystemIdGenerator();
  const baseURL = "http://prood.test";
  const auth = createBetterAuthAdapter({
    db,
    baseURL,
    secret: AUTH_SECRET,
    trustedOrigins: [baseURL],
    mcpResource: `${baseURL}/mcp`,
  });

  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    trustedOrigins: [baseURL],
    attachmentStorage: storage,
    ...(options?.maxBytes !== undefined
      ? { attachmentMaxBytes: options.maxBytes }
      : {}),
  });

  const harness: TestHarness = {
    driver,
    db,
    sqlitePath,
    pgSchema,
    storageDir,
    storage,
    app,
    clock,
    async close() {
      await db.close();
      rmSync(storageDir, { recursive: true, force: true });
      if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
      if (pgSchema && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, pgSchema);
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

async function seedUserWithSession(
  harness: TestHarness,
  input: { email: string; name: string; password?: string },
): Promise<{ userId: UserId; jar: CookieJar }> {
  const password = input.password ?? "password-123456";
  // Allow sign-up in tests via direct instance_settings update when needed.
  await harness.db.uow.run(async (repos) => {
    await repos.instanceSettings.update({
      signupMode: "allowed_domains",
      allowedDomains: ["example.com"],
      updatedAt: harness.clock.now().toISOString(),
    });
  });

  const signUpRes = await harness.app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      email: input.email,
      password,
      name: input.name,
    }),
  });
  expect(signUpRes.status).toBe(200);
  const jar = new CookieJar();
  jar.updateFrom(signUpRes);

  const meRes = await harness.app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(meRes.status).toBe(200);
  const me = (await meRes.json()) as { user: { id: UserId } };
  return { userId: me.user.id, jar };
}

async function uploadViaHttp(
  app: ReturnType<typeof createApp>,
  jar: CookieJar,
  input: {
    workspaceId: string;
    ownerType: string;
    ownerId: string;
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
    idempotencyKey?: string;
    unexpectedField?: boolean;
    omitUploadHeader?: boolean;
    secFetchSite?: string;
  },
): Promise<Response> {
  const form = new FormData();
  if (input.unexpectedField) form.set("unexpected145", "not-for-output");
  form.set("workspaceId", input.workspaceId);
  form.set("ownerType", input.ownerType);
  form.set("ownerId", input.ownerId);
  form.set("filename", input.filename);
  const copy = new Uint8Array(input.bytes.byteLength);
  copy.set(input.bytes);
  form.set("file", new Blob([copy.buffer], { type: input.mimeType }), input.filename);

  const headers: Record<string, string> = {
    origin: "http://prood.test",
    cookie: jar.toHeader(),
  };
  if (!input.omitUploadHeader) {
    headers["X-Prood-Upload"] = "1";
  }
  if (input.idempotencyKey) {
    headers["Idempotency-Key"] = input.idempotencyKey;
  }
  if (input.secFetchSite) {
    headers["Sec-Fetch-Site"] = input.secFetchSite;
  }

  return app.request("http://prood.test/api/v1/attachments", fixtureWrite("http://prood.test/api/v1/attachments", {
    method: "POST",
    headers,
    body: form,
  }));
}

async function setupWorkspaceProjectAndTask(harness: TestHarness) {
  const admin = await seedUserWithSession(harness, {
    email: "admin@example.com",
    name: "Admin User",
  });
  await harness.db.uow.run(async (repos) => {
    await repos.users.setInstanceAdmin(
      admin.userId,
      true,
      harness.clock.now().toISOString(),
    );
  });
  const member = await seedUserWithSession(harness, {
    email: "member@example.com",
    name: "Member User",
  });
  const viewer = await seedUserWithSession(harness, {
    email: "viewer@example.com",
    name: "Viewer User",
  });
  const outsider = await seedUserWithSession(harness, {
    email: "outsider@example.com",
    name: "Outsider User",
  });

  const work = createWorkUseCases({
    uow: harness.db.uow,
    idGenerator: createSystemIdGenerator(),
    clock: harness.clock,
  });
  const adminActor: AuditActorContext = {
    userId: admin.userId,
    actorType: "user",
    channel: "web",
  };

  const wsRes = await work.createWorkspace(adminActor, { name: "WS Alpha" });
  if (!wsRes.ok) throw new Error("createWorkspace failed");
  const workspaceId = wsRes.data.workspace.id;

  // Add member and viewer to workspace
  await harness.db.uow.run(async (repos) => {
    const idGen = createSystemIdGenerator();
    const nowIso = harness.clock.now().toISOString();
    await repos.memberships.create({
      id: idGen.next("mbr"),
      workspaceId,
      userId: member.userId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: idGen.next("mbr"),
      workspaceId,
      userId: viewer.userId,
      role: "viewer",
      createdAt: nowIso,
    });
  });

  // Create a private project and add member + viewer explicitly
  const prjRes = await work.createProject(adminActor, workspaceId, {
    name: "Private Vault",
    visibility: "private",
    kind: "general",
  });
  if (!prjRes.ok) throw new Error("createProject failed");
  const projectId = prjRes.data.project.id;

  await harness.db.uow.run(async (repos) => {
    const idGen = createSystemIdGenerator();
    const nowIso = harness.clock.now().toISOString();
    await repos.projects.upsertMembership({
      id: idGen.next("mbr"),
      projectId,
      userId: member.userId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.projects.upsertMembership({
      id: idGen.next("mbr"),
      projectId,
      userId: viewer.userId,
      role: "viewer",
      createdAt: nowIso,
    });
  });

  const taskRes = await work.createTask(adminActor, projectId, {
    title: "Attachment target task",
  });
  if (!taskRes.ok) throw new Error("createTask failed");
  const taskId = taskRes.data.task.id;

  return {
    admin,
    member,
    viewer,
    outsider,
    workspaceId,
    projectId,
    taskId,
    work,
    adminActor,
  };
}

describe(`Stage 3 PR 17 attachments contracts (${process.env.PROOD_TEST_DB})`, () => {
  it.each(["upload", "delete", "restore"])("rechecks attachment %s on replay after membership removal", async action => {
    const harness = await createHarness();
    const { workspaceId, member, taskId } = await setupWorkspaceProjectAndTask(harness);
    const upload = () => uploadViaHttp(harness.app, member.jar, {
      workspaceId, ownerType: "task", ownerId: taskId, idempotencyKey: "receipt-upload",
      filename: "receipt.png", mimeType: "image/png", bytes: VALID_PNG,
    });
    const initial = await upload();
    expect(initial.status).toBe(201);
    const { id } = ((await initial.json()) as UploadAttachmentResponse).attachment;
    const mutate = (restore: boolean) => harness.app.request(
      "http://prood.test/api/v1/attachments/" + id + (restore ? "/restore" : ""), {
        method: restore ? "POST" : "DELETE",
        headers: { origin: "http://prood.test", cookie: member.jar.toHeader(), "content-type": "application/json",
          "Idempotency-Key": restore ? "receipt-restore" : "receipt-delete" },
        body: JSON.stringify({ expectedVersion: restore ? 2 : 1 }),
      });
    if (action !== "upload") expect((await mutate(false)).status).toBe(200);
    if (action === "restore") expect((await mutate(true)).status).toBe(200);
    const send = () => action === "upload" ? upload() : mutate(action === "restore");
    const receipt = await send();
    expect(receipt.status).toBe(200);
    expect(await receipt.json()).toMatchObject({ idempotentReplay: true });
    const revoked = await harness.db.kysely.deleteFrom("workspace_memberships")
      .where("workspace_id", "=", workspaceId).where("user_id", "=", member.userId).executeTakeFirst();
    expect(Number(revoked.numDeletedRows)).toBe(1);
    const verify = await guardRejectedWrite(harness.db, ["attachments", ...taskTargets], {
      workspace_id: action === "upload" ? null : workspaceId, actor_user_id: member.userId, channel: "web",
      event_type: "attachment." + action + ".denied", target_id: action === "upload" ? null : id,
      reason_code: "NOT_FOUND",
    });
    const denied = await send();
    expect(denied.status).toBe(404);
    expect(await denied.json()).not.toHaveProperty("attachment");
    await verify();
  });

  it("verifies attachment deletion and restoration audits and unchanged rows on viewer denial", async () => {
    const harness = await createHarness();
    const ctx = await setupWorkspaceProjectAndTask(harness);
    const upload = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId, ownerType: "task", ownerId: ctx.taskId,
      filename: "audit.png", mimeType: "image/png", bytes: VALID_PNG,
    });
    expect(upload.status).toBe(201);
    const { id } = ((await upload.json()) as UploadAttachmentResponse).attachment;
    const read = () => harness.db.uow.run(repos => repos.attachments.findById(id));
    for (const [action, method, suffix, version, denied, success] of [
      ["attachment.delete", "DELETE", "", 1, "attachment.delete.denied", "attachment.deleted"],
      ["attachment.restore", "POST", "/restore", 2, "attachment.restore.denied", "attachment.restored"],
    ] as const) {
      const request = (cookie: string) => harness.app.request(`http://prood.test/api/v1/attachments/${id}${suffix}`, {
        method, headers: { origin: "http://prood.test", cookie, "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: version }),
      });
      const events = async () => (await harness.db.uow.run(repos => repos.outbox.listAll()))
        .filter(e => e.targetId === id && e.action === action);
      const before = await read();
      const verifyAttachment = await guardRejectedWrite(harness.db, ["attachments"], {
        workspace_id: ctx.workspaceId, event_type: denied, channel: "web",
        actor_user_id: ctx.viewer.userId, target_id: id, reason_code: "FORBIDDEN",
      });
      expect((await request(ctx.viewer.jar.toHeader())).status).toBe(403);
      await verifyAttachment();
      expect(await read()).toEqual(before);
      expect(await events()).toEqual([expect.objectContaining({
        eventType: denied, actorUserId: ctx.viewer.userId, outcome: "denied", reasonCode: "FORBIDDEN",
      })]);
      expect((await request(ctx.member.jar.toHeader())).status).toBe(200);
      const after = await read();
      expect(after?.version).toBe(version + 1);
      expect(after?.deletedAt !== null).toBe(method === "DELETE");
      const recorded = await events();
      expect(recorded).toHaveLength(2);
      expect(recorded).toContainEqual(expect.objectContaining({
        eventType: success, actorUserId: ctx.member.userId, outcome: "succeeded",
      }));
    }
  });

  it("uploads, lists, serves via same-origin auth proxy with security headers, enforces revocation/deletion 404, and records audit events", async () => {
    const harness = await createHarness();
    const ctx = await setupWorkspaceProjectAndTask(harness);

    // 1. CSRF guards reject missing custom header or cross-site Sec-Fetch-Site.
    const noHeaderRes = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "diagram.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
      omitUploadHeader: true,
    });
    expect(noHeaderRes.status).toBe(400);

    const crossSiteRes = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "diagram.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
      secFetchSite: "cross-site",
    });
    expect(crossSiteRes.status).toBe(403);

    const malformed = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId, ownerType: "task", ownerId: ctx.taskId,
      filename: "diagram.png", mimeType: "image/png", bytes: VALID_PNG, unexpectedField: true,
    });
    expect(malformed.status).toBe(400);
    const rejected = await malformed.json();
    expect(rejected).toMatchObject({ error: { details: { fields: ["unexpected145"] } } });
    expect(JSON.stringify(rejected)).not.toContain("not-for-output");

    // 2. Active content / masqueraded uploads (HTML/SVG) are rejected with 415 and never stored.
    for (const bad of [
      { filename: "evil.png", mimeType: "image/png", bytes: FAKE_SVG_PNG },
      { filename: "evil2.png", mimeType: "image/png", bytes: FAKE_HTML_PNG },
      { filename: "page.html", mimeType: "text/html", bytes: FAKE_HTML_PNG },
    ]) {
      const badRes = await uploadViaHttp(harness.app, ctx.member.jar, {
        workspaceId: ctx.workspaceId,
        ownerType: "task",
        ownerId: ctx.taskId,
        ...bad,
      });
      expect(badRes.status).toBe(415);
    }
    const storedAfterBad: StoredObjectInfo[] = [];
    for await (const obj of harness.storage.list("ws/")) {
      storedAfterBad.push(obj);
    }
    expect(storedAfterBad).toHaveLength(0);

    // 3. Viewer cannot upload (403); outsider cannot upload (404).
    const verifyUpload = await guardRejectedWrite(harness.db, ["attachments", ...taskTargets], {
      workspace_id: ctx.workspaceId, event_type: "attachment.upload.denied", channel: "web",
      actor_user_id: ctx.viewer.userId, target_id: ctx.taskId, reason_code: "FORBIDDEN",
    });
    const viewerUpload = await uploadViaHttp(harness.app, ctx.viewer.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "diagram.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    expect(viewerUpload.status).toBe(403);
    await verifyUpload();

    const outsiderUpload = await uploadViaHttp(harness.app, ctx.outsider.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "diagram.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    expect(outsiderUpload.status).toBe(404);

    // Bypass fixture defaults and send a valid multipart payload without a key.
    const missing = () => {
      const form = new FormData();
      form.set("workspaceId", ctx.workspaceId);
      form.set("ownerType", "task");
      form.set("ownerId", ctx.taskId);
      form.set("file", new Blob([new Uint8Array(VALID_PNG)], { type: "image/png" }), "same.png");
      return harness.app.request("http://prood.test/api/v1/attachments", {
        method: "POST", body: form,
        headers: { origin: "http://prood.test", cookie: ctx.member.jar.toHeader(), "X-Prood-Upload": "1" },
      });
    };
    expect((await Promise.all([missing(), missing()])).map(r => r.status)).toEqual([400, 400]);
    expect(await harness.db.kysely.selectFrom("attachments").select("id").execute()).toEqual([]);

    // 4. Member uploads valid PNG with Idempotency-Key.
    const submitOnce = (idempotencyKey = "upload-key-1") => uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "仕様書.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
      idempotencyKey,
    });
    const pair = await Promise.all([submitOnce(), submitOnce()]);
    expect(pair.filter(r => r.status === 201)).toHaveLength(1);
    const upBody = await pair.find(r => r.status === 201)!.json() as UploadAttachmentResponse;
    const duplicate = pair.find(r => r.status !== 201)!;
    if (duplicate.status === 409) {
      // Storage I/O happens between reservation and publication.
      expect(await duplicate.json()).toMatchObject({ error: { messageKey: "error.attachmentUploadInProgress" } });
    } else {
      expect(duplicate.status).toBe(200);
      expect(await duplicate.json()).toMatchObject({ idempotentReplay: true, attachment: { id: upBody.attachment.id } });
    }
    expect(upBody.attachment.mimeType).toBe("image/png");
    expect(upBody.attachment.isInlineImage).toBe(true);
    expect(upBody.attachment.version).toBe(1);
    expect(upBody.attachment.url).toBe(`/api/v1/attachments/${upBody.attachment.id}`);

    // 5. Same-origin proxy GET returns exact payload and all 7 mandatory security headers.
    const dlRes = await harness.app.request(
      `http://prood.test${upBody.attachment.url}`,
      { headers: { cookie: ctx.viewer.jar.toHeader() } },
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-type")).toBe("image/png");
    expect(dlRes.headers.get("content-disposition")).toMatch(/^attachment; filename="/);
    expect(dlRes.headers.get("content-disposition")).toContain("filename*=UTF-8''");
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(dlRes.headers.get("content-security-policy")).toBe(
      "sandbox; default-src 'none'; frame-ancestors 'none'",
    );
    expect(dlRes.headers.get("cache-control")).toBe("private, no-store");
    expect(dlRes.headers.get("referrer-policy")).toBe("no-referrer");
    expect(dlRes.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    expect(Buffer.from(await dlRes.arrayBuffer())).toEqual(VALID_PNG);

    // 6. List task attachments returns the uploaded attachment.
    const listRes = await harness.app.request(
      `http://prood.test/api/v1/tasks/${ctx.taskId}/attachments`,
      { headers: { cookie: ctx.member.jar.toHeader() } },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as ListAttachmentsResponse;
    expect(listBody.attachments.map((a) => a.id)).toEqual([upBody.attachment.id]);

    // 7. Outsider (other workspace / non-member of private project) gets 404 immediately.
    const outsiderDl = await harness.app.request(
      `http://prood.test${upBody.attachment.url}`,
      { headers: { cookie: ctx.outsider.jar.toHeader() } },
    );
    expect(outsiderDl.status).toBe(404);

    // 8. Access revocation immediately blocks viewer with 404 (no presigned URL leakage).
    await harness.db.uow.run(async (repos) => {
      await repos.projects.deleteMembership(ctx.projectId, ctx.viewer.userId);
    });
    const revokedDl = await harness.app.request(
      `http://prood.test${upBody.attachment.url}`,
      { headers: { cookie: ctx.viewer.jar.toHeader() } },
    );
    expect(revokedDl.status).toBe(404);

    // 9. Idempotent POST replay returns identical attachmentId without duplicate upload;
    //    different content under same key returns 409.
    const replayRes = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "仕様書.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
      idempotencyKey: "upload-key-1",
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as UploadAttachmentResponse;
    expect(replayBody.attachment.id).toBe(upBody.attachment.id);
    expect(replayBody.idempotentReplay).toBe(true);

    const conflictKeyRes = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "other.pdf",
      mimeType: "application/pdf",
      bytes: VALID_PDF,
      idempotencyKey: "upload-key-1",
    });
    expect(conflictKeyRes.status).toBe(409);

    // 10. DELETE checks expectedVersion (409 VERSION_CONFLICT), supports idempotent replay,
    //     and immediately returns 404 on subsequent GET or keyless DELETE.
    const wrongVerRes = await harness.app.request(
      `http://prood.test/api/v1/attachments/${upBody.attachment.id}`,
      {
        method: "DELETE",
        headers: {
          origin: "http://prood.test",
          cookie: ctx.member.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 99 }),
      },
    );
    expect(wrongVerRes.status).toBe(409);
    const wrongVerBody = (await wrongVerRes.json()) as {
      error: { code: string; currentVersion: number };
    };
    expect(wrongVerBody.error.code).toBe("VERSION_CONFLICT");
    expect(wrongVerBody.error.currentVersion).toBe(1);

    const delRes = await harness.app.request(
      `http://prood.test/api/v1/attachments/${upBody.attachment.id}`,
      {
        method: "DELETE",
        headers: {
          origin: "http://prood.test",
          cookie: ctx.member.jar.toHeader(),
          "content-type": "application/json",
          "Idempotency-Key": "del-key-1",
        },
        body: JSON.stringify({ expectedVersion: 1 }),
      },
    );
    expect(delRes.status).toBe(200);
    const delBody = (await delRes.json()) as DeleteAttachmentResponse;
    expect(delBody.version).toBe(2);
    expect(delBody.deletedAt).toBeTruthy();

    const delReplay = await harness.app.request(
      `http://prood.test/api/v1/attachments/${upBody.attachment.id}`,
      {
        method: "DELETE",
        headers: {
          origin: "http://prood.test",
          cookie: ctx.member.jar.toHeader(),
          "content-type": "application/json",
          "Idempotency-Key": "del-key-1",
        },
        body: JSON.stringify({ expectedVersion: 1 }),
      },
    );
    expect(delReplay.status).toBe(200);
    expect(((await delReplay.json()) as DeleteAttachmentResponse).idempotentReplay).toBe(true);

    const keylessSecondDel = await harness.app.request(
      `http://prood.test/api/v1/attachments/${upBody.attachment.id}`,
      {
        method: "DELETE",
        headers: {
          origin: "http://prood.test",
          cookie: ctx.member.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 2 }),
      },
    );
    expect(keylessSecondDel.status).toBe(404);

    const deletedDl = await harness.app.request(
      `http://prood.test${upBody.attachment.url}`,
      { headers: { cookie: ctx.member.jar.toHeader() } },
    );
    expect(deletedDl.status).toBe(404);

    // 11. Outbox contains uploaded, downloaded, download.denied, upload.denied, and deleted events (no duplicates on replay).
    const outboxEvents = await harness.db.uow.run(async (repos) =>
      repos.outbox.listAll(),
    );
    const attEvents = outboxEvents.filter((e) => e.targetType === "attachment");
    expect(attEvents.filter((e) => e.eventType === "attachment.uploaded")).toHaveLength(1);
    expect(attEvents.filter((e) => e.eventType === "attachment.downloaded")).toHaveLength(1);
    expect(attEvents.filter((e) => e.eventType === "attachment.deleted")).toHaveLength(1);
    expect(
      attEvents.filter((e) => e.eventType === "attachment.download.denied").length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      attEvents.filter((e) => e.eventType === "attachment.upload.denied").length,
    ).toBeGreaterThanOrEqual(3);
    const policy = await (await harness.app.request("http://prood.test/api/v1/replay-policy")).json();
    const versioned = createReplayKey(policy.generation, policy.serverTimeMs, crypto.randomUUID());
    expect((await submitOnce("p1.invalid")).status).toBe(400);
    const fresh = await submitOnce(versioned);
    expect((await submitOnce(versioned)).status).toBe(200);
    const receipts = await harness.db.kysely.selectFrom("idempotency_records")
      .selectAll().where("operation", "=", "attachment.upload").where("replay_expires_at", "is not", null).execute();
    expect(receipts).toHaveLength(1);
    expect(receipts[0]!.idempotency_key).not.toBe(versioned);
    expect(fresh.status).toBe(201);
    expect(((await fresh.json()) as UploadAttachmentResponse).attachment.id).not.toBe(upBody.attachment.id);
  });

  it("enforces ADR-0004 §4.4: DB failure rollback cleanup, ambiguous commit reconciliation, Step 3 vs GC exclusion, and delayed put sweep", async () => {
    const harness = await createHarness();
    const ctx = await setupWorkspaceProjectAndTask(harness);
    const idGenerator = createSystemIdGenerator();
    const memberActor: AuditActorContext = {
      userId: ctx.member.userId,
      actorType: "user",
      channel: "web",
    };

    // --- Case A: Step 3 deterministic permission loss rolls back DB and compensates storage ---
    const caseAStorage: AttachmentStoragePort = {
      ...harness.storage,
      async put(key, body, opts) {
        await harness.storage.put(key, body, opts);
        // Revoke member's access while Step 2 storage write is in flight.
        await harness.db.uow.run(async (repos) => {
          await repos.projects.deleteMembership(ctx.projectId, ctx.member.userId);
        });
      },
    };
    const ucCaseA = createAttachmentUseCases({
      uow: harness.db.uow,
      idGenerator,
      clock: harness.clock,
      storage: caseAStorage,
    });
    const resA = await ucCaseA.uploadAttachment(memberActor, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "revoked.png",
      declaredMime: "image/png",
      bytes: VALID_PNG,
    });
    expect(resA.ok).toBe(false);
    if (!resA.ok) expect(resA.status).toBe(404);
    const objectsAfterA: StoredObjectInfo[] = [];
    for await (const obj of harness.storage.list("ws/")) {
      objectsAfterA.push(obj);
    }
    expect(objectsAfterA).toHaveLength(0);

    // Restore member access for subsequent cases.
    await harness.db.uow.run(async (repos) => {
      await repos.projects.upsertMembership({
        id: idGenerator.next("mbr"),
        projectId: ctx.projectId,
        userId: ctx.member.userId,
        role: "member",
        createdAt: harness.clock.now().toISOString(),
      });
    });

    // --- Case B: Ambiguous commit error after Step 3 actually committed protects the ready file ---
    let step3Intercepted = false;
    const ambiguousUow: UnitOfWork = {
      async run<T>(fn: (repos: TransactionRepositories) => Promise<T>): Promise<T> {
        let sawReadyTransition = false;
        const result = await harness.db.uow.run(async (repos) => {
          const wrappedRepos: TransactionRepositories = {
            ...repos,
            attachments: {
              ...repos.attachments,
              async markReadyFromUploading(id, updatedAt) {
                const updated = await repos.attachments.markReadyFromUploading(
                  id,
                  updatedAt,
                );
                if (updated) sawReadyTransition = true;
                return updated;
              },
            },
          };
          return fn(wrappedRepos);
        });
        if (sawReadyTransition && !step3Intercepted) {
          step3Intercepted = true;
          throw new Error("Simulated connection reset after DB commit");
        }
        return result;
      },
      runReadOnly: harness.db.uow.runReadOnly?.bind(harness.db.uow),
    };
    const ucAmbiguous = createAttachmentUseCases({
      uow: ambiguousUow,
      idGenerator,
      clock: harness.clock,
      storage: harness.storage,
    });
    const resB = await ucAmbiguous.uploadAttachment(memberActor, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "protected.png",
      declaredMime: "image/png",
      bytes: VALID_PNG,
    });
    expect(resB.ok).toBe(true);
    if (!resB.ok) throw new Error("Expected reconciled ready attachment");
    const protectedId = resB.data.attachment.id;
    const protectedRow = await harness.db.uow.run((r) =>
      r.attachments.findById(protectedId),
    );
    expect(protectedRow?.uploadStatus).toBe("ready");
    expect(await harness.storage.get(protectedRow!.storageKey)).not.toBeNull();

    // --- Case C: Step 3 vs GC exclusion (GC wins on expired uploading -> Step 3 returns 409 and never publishes) ---
    const gc = createAttachmentGcUseCase({
      uow: harness.db.uow,
      storage: harness.storage,
      clock: harness.clock,
      uploadGraceMs: 60_000,
    });

    let capturedDelayedKey: string | null = null;
    const delayedPutStorage: AttachmentStoragePort = {
      ...harness.storage,
      async put(key, body, opts) {
        capturedDelayedKey = key;
        // Advance clock past grace BEFORE `put` completes and run GC!
        // GC claims `uploading -> deleting`, gets NotFound on delete, and deletes the DB row.
        harness.clock.set("2026-12-02T10:00:00.000Z");
        const gcBeforePut = await gc.runOnce({
          nowIso: "2026-12-02T10:00:00.000Z",
          uploadGraceMs: 60_000,
        });
        expect(gcBeforePut.expiredUploadingClaimed).toBe(1);
        expect(gcBeforePut.deletingPurged).toBe(1);

        // Now the slow `put` finally finishes after DB row deletion!
        await harness.storage.put(key, body, opts);
      },
    };
    const ucDelayed = createAttachmentUseCases({
      uow: harness.db.uow,
      idGenerator,
      clock: harness.clock,
      storage: delayedPutStorage,
    });
    // Reset clock to t0 for Step 1 reservation.
    harness.clock.set("2026-12-02T08:00:00.000Z");
    const resDelayed = await ucDelayed.uploadAttachment(memberActor, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "slow.png",
      declaredMime: "image/png",
      bytes: VALID_PNG,
    });
    expect(resDelayed.ok).toBe(false);
    if (!resDelayed.ok) expect(resDelayed.status).toBe(409);
    expect(capturedDelayedKey).toBeTruthy();

    // --- Case D: Mandatory unregistered sweep reclaims delayed `put` object after grace while preserving `ready` ---
    // Simulate an unregistered object written by a crashed/delayed `put` (even if Step 3 process crashed before best-effort delete).
    const orphanKey = `ws/${ctx.workspaceId}/att/${idGenerator.next("att")}`;
    await harness.storage.put(orphanKey, VALID_PNG, { contentType: "image/png" });
    // Backdate mtime of orphan object beyond grace window on local FS.
    const orphanAbsPath = join(harness.storageDir, ...orphanKey.split("/"));
    const oldTime = new Date("2026-12-02T08:00:00.000Z");
    utimesSync(orphanAbsPath, oldTime, oldTime);

    // Run GC via unified ProodWorker to verify worker integration too.
    const worker = createProodWorker({
      uow: harness.db.uow,
      clock: { now: () => new Date("2026-12-02T12:00:00.000Z") },
      attachmentStorage: harness.storage,
      attachmentGc: { uploadGraceMs: 60_000 },
    });
    const gcSweep = await worker.runAttachmentGcOnce();
    expect(gcSweep).not.toBeNull();
    expect(gcSweep!.unregisteredSwept).toBeGreaterThanOrEqual(1);
    expect(await harness.storage.get(orphanKey)).toBeNull();
    // Ready attachment from Case B MUST remain untouched.
    expect(await harness.storage.get(protectedRow!.storageKey)).not.toBeNull();
    const stillReady = await harness.db.uow.run((r) =>
      r.attachments.findById(protectedId),
    );
    expect(stillReady?.uploadStatus).toBe("ready");
  });

  it("bounds streaming multipart uploads before buffering, rolls back losing concurrent DELETE idempotency races, and advances orphan sweep cursor past registered objects", async () => {
    const harness = await createHarness({ maxBytes: 1024 });
    const ctx = await setupWorkspaceProjectAndTask(harness);
    const idGenerator = createSystemIdGenerator();

    // 1. Streaming multipart request WITHOUT Content-Length exceeding maxBytes + overhead is aborted with 413.
    const oversizedChunk = new Uint8Array(64 * 1024).fill(0x41);
    let chunksProduced = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (chunksProduced >= 10) {
          controller.close();
          return;
        }
        chunksProduced += 1;
        controller.enqueue(oversizedChunk);
      },
    });
    const streamReq = new Request("http://prood.test/api/v1/attachments", fixtureWrite("http://prood.test/api/v1/attachments", {
      method: "POST",
      headers: {
        origin: "http://prood.test",
        cookie: ctx.member.jar.toHeader(),
        "content-type": "multipart/form-data; boundary=----proodtest",
        "X-Prood-Upload": "1",
      },
      body: stream,
      // Node fetch/Request requires duplex: "half" for ReadableStream bodies
      ...({ duplex: "half" } as Record<string, unknown>),
    }));
    const streamRes = await harness.app.request(streamReq);
    expect(streamRes.status).toBe(413);
    // Stream was cancelled early rather than buffering all 10 chunks (640 KiB > 257 KiB limit).
    expect(chunksProduced).toBeLessThan(10);

    // 2. Concurrent DELETE requests with same Idempotency-Key for two different attachments:
    //    exactly one succeeds and the losing attachment remains undeleted.
    const up1 = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "first.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    const up2 = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "second.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    expect(up1.status).toBe(201);
    expect(up2.status).toBe(201);
    const att1 = ((await up1.json()) as UploadAttachmentResponse).attachment;
    const att2 = ((await up2.json()) as UploadAttachmentResponse).attachment;

    const delOpts = (expectedVersion: number) => ({
      method: "DELETE",
      headers: {
        origin: "http://prood.test",
        cookie: ctx.member.jar.toHeader(),
        "content-type": "application/json",
        "Idempotency-Key": "shared-delete-race-key",
      },
      body: JSON.stringify({ expectedVersion }),
    });
    const [r1, r2] = await Promise.all([
      harness.app.request(`http://prood.test/api/v1/attachments/${att1.id}`, delOpts(1)),
      harness.app.request(`http://prood.test/api/v1/attachments/${att2.id}`, delOpts(1)),
    ]);
    const statuses = [r1.status, r2.status].sort((a, b) => a - b);
    expect(statuses).toEqual([200, 409]);

    const [row1, row2] = await harness.db.uow.run(async (repos) =>
      Promise.all([
        repos.attachments.findById(att1.id),
        repos.attachments.findById(att2.id),
      ]),
    );
    const deletedCount = [row1, row2].filter((r) => r?.deletedAt !== null).length;
    expect(deletedCount).toBe(1);

    // 3. Concurrent DELETE requests for the SAME attachment with the SAME Idempotency-Key:
    //    both MUST return 200 (one fresh delete, one idempotent replay), never 404.
    const upSame = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "same-delete-race.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    expect(upSame.status).toBe(201);
    const attSame = ((await upSame.json()) as UploadAttachmentResponse).attachment;

    const sameDelOpts = {
      method: "DELETE",
      headers: {
        origin: "http://prood.test",
        cookie: ctx.member.jar.toHeader(),
        "content-type": "application/json",
        "Idempotency-Key": "same-attachment-delete-race",
      },
      body: JSON.stringify({ expectedVersion: 1 }),
    };
    const [sameR1, sameR2] = await Promise.all([
      harness.app.request(`http://prood.test/api/v1/attachments/${attSame.id}`, sameDelOpts),
      harness.app.request(`http://prood.test/api/v1/attachments/${attSame.id}`, sameDelOpts),
    ]);
    expect([sameR1.status, sameR2.status]).toEqual([200, 200]);
    const sameBodies = [
      (await sameR1.json()) as DeleteAttachmentResponse,
      (await sameR2.json()) as DeleteAttachmentResponse,
    ];
    expect(sameBodies.map((b) => b.idempotentReplay).sort()).toEqual([false, true]);

    const restore = () => harness.app.request(`http://prood.test/api/v1/attachments/${attSame.id}/restore`, {
      method: "POST",
      headers: { ...sameDelOpts.headers, "Idempotency-Key": "same-attachment-restore" },
      body: JSON.stringify({ expectedVersion: 2 }),
    });
    const restored = await Promise.all([restore(), restore()]);
    expect(restored.map(r => r.status)).toEqual([200, 200]);
    const results = await Promise.all(restored.map(r => r.json()));
    expect(results.map(r => r.idempotentReplay).sort()).toEqual([false, true]);
    expect(await (await restore()).json()).toMatchObject({
      attachment: { id: attSame.id, version: 3 }, idempotentReplay: true,
    });
    expect(await harness.db.kysely.selectFrom("outbox_events").select("event_id")
      .where("event_type", "=", "attachment.restored").where("target_id", "=", attSame.id).execute()).toHaveLength(1);

    // 4. Orphan sweep cursor advances across batches so earlier registered objects never starve later orphans,
    //    and abandoned local temp files older than grace are reclaimed while fresh ones stay untouched.
    const trailingOrphanKey = `ws/${ctx.workspaceId}/att/att_zzzzzzzzzzzzzzzzzzzzzzzzzz`;
    await harness.storage.put(trailingOrphanKey, VALID_PNG, { contentType: "image/png" });
    const orphanAbs = join(harness.storageDir, ...trailingOrphanKey.split("/"));
    const expiredAt = new Date("2026-12-02T07:00:00.000Z");
    utimesSync(orphanAbs, expiredAt, expiredAt);

    const attDir = join(harness.storageDir, "ws", ctx.workspaceId, "att");
    mkdirSync(attDir, { recursive: true });
    const staleTmp = join(attDir, ".prood-tmp-crashed-upload");
    const freshTmp = join(attDir, ".prood-tmp-active-upload");
    writeFileSync(staleTmp, VALID_PNG);
    writeFileSync(freshTmp, VALID_PNG);
    utimesSync(staleTmp, expiredAt, expiredAt);
    const recentAt = new Date("2026-12-02T11:59:30.000Z");
    utimesSync(freshTmp, recentAt, recentAt);

    const gc = createAttachmentGcUseCase({
      uow: harness.db.uow,
      storage: harness.storage,
      clock: { now: () => new Date("2026-12-02T12:00:00.000Z") },
      uploadGraceMs: 60_000,
    });
    // Batch size 1 forces multiple batches to walk past earlier objects before reaching trailingOrphanKey.
    let totalSwept = 0;
    let totalTempRemoved = 0;
    for (let i = 0; i < 8; i += 1) {
      const res = await gc.runOnce({
        nowIso: "2026-12-02T12:00:00.000Z",
        uploadGraceMs: 60_000,
        sweepBatchSize: 1,
      });
      totalSwept += res.unregisteredSwept;
      totalTempRemoved += res.abandonedTempFilesRemoved;
      if (totalSwept > 0) break;
    }
    expect(totalSwept).toBe(1);
    expect(totalTempRemoved).toBe(1);
    expect(existsSync(staleTmp)).toBe(false);
    expect(existsSync(freshTmp)).toBe(true);
    expect(await harness.storage.get(trailingOrphanKey)).toBeNull();
    // Registered attachment remains untouched.
    const survivingId = row1?.deletedAt === null ? att1.id : att2.id;
    const survivingRow = await harness.db.uow.run((r) => r.attachments.findById(survivingId));
    expect(await harness.storage.get(survivingRow!.storageKey)).not.toBeNull();
    void idGenerator;
  });

  it("attributes attachment audit events to the task's current project after cross-project move", async () => {
    const harness = await createHarness();
    const ctx = await setupWorkspaceProjectAndTask(harness);
    const idGenerator = createSystemIdGenerator();

    // Create a second private project B in the same workspace and add admin + member.
    const work = createWorkUseCases({
      uow: harness.db.uow,
      idGenerator,
      clock: harness.clock,
    });
    const adminActor: AuditActorContext = {
      userId: ctx.admin.userId,
      actorType: "user",
      channel: "web",
    };
    const prjBRes = await work.createProject(adminActor, ctx.workspaceId, {
      name: "Project Beta",
      visibility: "private",
      kind: "general",
    });
    if (!prjBRes.ok) throw new Error("createProject B failed");
    const projectBId = prjBRes.data.project.id;
    const projectBTodoStatusId = prjBRes.data.project.statuses[0]!.id;

    await harness.db.uow.run(async (repos) => {
      await repos.projects.upsertMembership({
        id: idGenerator.next("mbr"),
        projectId: projectBId,
        userId: ctx.member.userId,
        role: "member",
        createdAt: harness.clock.now().toISOString(),
      });
    });

    // 1. Upload attachment while task is in Project A.
    const upRes = await uploadViaHttp(harness.app, ctx.member.jar, {
      workspaceId: ctx.workspaceId,
      ownerType: "task",
      ownerId: ctx.taskId,
      filename: "moved.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    expect(upRes.status).toBe(201);
    const att = ((await upRes.json()) as UploadAttachmentResponse).attachment;
    expect(att.projectId).toBe(ctx.projectId);

    // 2. Move the task from Project A -> Project B.
    const moveRes = await work.moveTask(adminActor, ctx.taskId, {
      projectId: projectBId,
      statusId: projectBTodoStatusId,
      expectedVersion: 1,
    });
    if (!moveRes.ok) throw new Error(`moveTask failed: ${moveRes.code}`);

    // 3. Download (allowed as member, denied as outsider) and delete (as member) AFTER move.
    const downloads = async () => (await harness.db.uow.run(r => r.outbox.listAll()))
      .filter(e => e.targetId === att.id && e.action === "attachment.download");
    const allowedReceipt = expect.objectContaining({
      eventType: "attachment.downloaded", actorUserId: ctx.member.userId, targetId: att.id,
      outcome: "succeeded", reasonCode: null,
    });
    const deniedReceipt = (actorUserId: string) => expect.objectContaining({
      eventType: "attachment.download.denied", actorUserId, targetId: att.id,
      outcome: "denied", reasonCode: "NOT_FOUND",
    });
    const dlAllowed = await harness.app.request(
      `http://prood.test/api/v1/attachments/${att.id}`,
      { headers: { cookie: ctx.member.jar.toHeader() } },
    );
    expect(dlAllowed.status).toBe(200);
    expect(await downloads()).toEqual(expect.arrayContaining([allowedReceipt]));
    expect(await downloads()).toHaveLength(1);

    const dlDenied = await harness.app.request(
      `http://prood.test/api/v1/attachments/${att.id}`,
      { headers: { cookie: ctx.outsider.jar.toHeader() } },
    );
    expect(dlDenied.status).toBe(404);
    expect(await downloads()).toEqual(expect.arrayContaining([allowedReceipt, deniedReceipt(ctx.outsider.userId)]));
    expect(await downloads()).toHaveLength(2);

    const delRes = await harness.app.request(
      `http://prood.test/api/v1/attachments/${att.id}`,
      {
        method: "DELETE",
        headers: {
          origin: "http://prood.test",
          cookie: ctx.member.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 1 }),
      },
    );
    expect(delRes.status).toBe(200);

    // Post-delete download attempt is also denied against current project B.
    const dlPostDelete = await harness.app.request(
      `http://prood.test/api/v1/attachments/${att.id}`,
      { headers: { cookie: ctx.member.jar.toHeader() } },
    );
    expect(dlPostDelete.status).toBe(404);
    expect(await downloads()).toEqual(expect.arrayContaining([allowedReceipt, deniedReceipt(ctx.outsider.userId), deniedReceipt(ctx.member.userId)]));
    expect(await downloads()).toHaveLength(3);

    // 4. Inspect audit outbox events for this attachment.
    const events = await harness.db.uow.run(async (repos) =>
      repos.outbox.listAll(),
    );
    const attEvents = events.filter((e) => e.targetId === att.id);
    const byType = (type: string) => attEvents.filter((e) => e.eventType === type);

    const uploaded = byType("attachment.uploaded");
    expect(uploaded).toHaveLength(1);
    expect(uploaded[0]!.projectId).toBe(ctx.projectId);

    const downloaded = byType("attachment.downloaded");
    expect(downloaded).toHaveLength(1);
    expect(downloaded[0]!.projectId).toBe(projectBId);
    expect(downloaded[0]!.payload.projectId).toBe(projectBId);

    const denied = byType("attachment.download.denied");
    expect(denied).toHaveLength(2);
    for (const row of denied) {
      expect(row.projectId).toBe(projectBId);
      expect(row.payload.projectId).toBe(projectBId);
    }

    const deleted = byType("attachment.deleted");
    expect(deleted).toHaveLength(1);
    expect(deleted[0]!.projectId).toBe(projectBId);
    expect(deleted[0]!.payload.projectId).toBe(projectBId);
  });

  it("migrates cleanly from v14 to v15 and preserves attachments across encrypted backup and restore", async () => {
    const driver = targetDriver();
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-17-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "backup.proodbak");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      // Migrate up to v14 first, then upgrade to v15.
      await srcDb.migrate({ targetVersion: 14 });
      await srcDb.migrate();

      const idGen = createSystemIdGenerator();
      const wsId = idGen.next("wks");
      const attId = idGen.next("att");
      const nowIso = "2026-12-02T09:00:00.000Z";
      await srcDb.uow.run(async (repos) => {
        await repos.workspaces.create({
          id: wsId,
          slug: "mig-ws",
          name: "Migration WS",
          createdAt: nowIso,
        });
        await repos.attachments.createUploading({
          id: attId,
          workspaceId: wsId,
          projectId: null,
          ownerType: "task",
          ownerId: idGen.next("tsk"),
          storageKey: `ws/${wsId}/att/${attId}`,
          filename: "keep.png",
          declaredMime: "image/png",
          verifiedMime: "image/png",
          isInlineImage: true,
          sizeBytes: VALID_PNG.byteLength,
          sha256: "abc123",
          uploadedBy: null,
          idempotencyActorId: null,
          idempotencyKey: null,
          createdAt: nowIso,
        });
        await repos.attachments.markReadyFromUploading(attId, nowIso);
      });

      await backupSqliteDatabase({
        sourcePath: srcPath,
        outputPath: bakPath,
        encryptionKey: keyMaterial,
      });
      await srcDb.close();

      await restoreSqliteDatabase({
        inputPath: bakPath,
        targetPath: dstPath,
        decryptionKey: keyMaterial,
      });
      const dstDb = createSqliteDatabase({ filePath: dstPath });
      const restored = await dstDb.uow.run((r) => r.attachments.findById(attId));
      await dstDb.close();
      expect(restored?.filename).toBe("keep.png");
      expect(restored?.uploadStatus).toBe("ready");
      expect(restored?.sha256).toBe("abc123");
    } else {
      const url = process.env.DATABASE_URL!;
      const dir = mkdtempSync(join(tmpdir(), "prood-17-mig-pg-"));
      extraTempDirs.push(dir);
      const snapshotPath = join(dir, "snapshot.proodbak");
      const srcSchema = `prood_17_mig_src_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
      const dstSchema = `prood_17_mig_dst_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
      extraSchemas.push(srcSchema, dstSchema);

      await createPostgresSchema(url, srcSchema);
      await createPostgresSchema(url, dstSchema);

      const srcDb = createPostgresDatabase({ connectionString: url, schema: srcSchema });
      await srcDb.migrate({ targetVersion: 14 });
      await srcDb.migrate();

      const idGen = createSystemIdGenerator();
      const wsId = idGen.next("wks");
      const attId = idGen.next("att");
      const nowIso = "2026-12-02T09:00:00.000Z";
      await srcDb.uow.run(async (repos) => {
        await repos.workspaces.create({
          id: wsId,
          slug: "mig-ws-pg",
          name: "Migration WS PG",
          createdAt: nowIso,
        });
        await repos.attachments.createUploading({
          id: attId,
          workspaceId: wsId,
          projectId: null,
          ownerType: "task",
          ownerId: idGen.next("tsk"),
          storageKey: `ws/${wsId}/att/${attId}`,
          filename: "keep-pg.png",
          declaredMime: "image/png",
          verifiedMime: "image/png",
          isInlineImage: true,
          sizeBytes: VALID_PNG.byteLength,
          sha256: "def456",
          uploadedBy: null,
          idempotencyActorId: null,
          idempotencyKey: null,
          createdAt: nowIso,
        });
        await repos.attachments.markReadyFromUploading(attId, nowIso);
      });

      await exportPostgresSchemaSnapshot({
        connectionString: url,
        schema: srcSchema,
        outputPath: snapshotPath,
        encryptionKey: keyMaterial,
      });
      await srcDb.close();

      const dstDb = createPostgresDatabase({ connectionString: url, schema: dstSchema });
      await dstDb.migrate();
      await importPostgresSchemaSnapshot({
        connectionString: url,
        schema: dstSchema,
        inputPath: snapshotPath,
        decryptionKey: keyMaterial,
      });
      const restored = await dstDb.uow.run((r) => r.attachments.findById(attId));
      await dstDb.close();
      expect(restored?.filename).toBe("keep-pg.png");
      expect(restored?.uploadStatus).toBe("ready");
      expect(restored?.sha256).toBe("def456");
    }
  });
});
