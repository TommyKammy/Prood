import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, noteTargets } from "./rejected-write.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  createWorkUseCases,
  type AttachmentStoragePort,
} from "@prood/application";
import type {
  DbDriverKind,
  DeleteNoteResponse,
  ListNoteRevisionsResponse,
  NotePageSuggestionsResponse,
  NoteResponse,
  NoteRevisionResponse,
  SearchNotesResponse,
  UploadAttachmentResponse,
} from "@prood/contracts";
import type { AuditActorContext, UserId } from "@prood/domain";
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
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
} from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-stage3-18-knowledge-secret-at-least-32";

const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const VALID_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8");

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

interface Harness {
  driver: DbDriverKind;
  db: KyselyBackedDatabaseClient;
  storageDir: string;
  storage: AttachmentStoragePort;
  app: ReturnType<typeof createApp>;
  clock: { now: () => Date; set: (iso: string) => void };
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];
const extraTempDirs: string[] = [];
const extraSchemas: string[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    const h = activeHarnesses.pop()!;
    await h.close();
  }
  while (extraTempDirs.length > 0) {
    const dir = extraTempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
  if (targetDriver() === "postgres" && process.env.DATABASE_URL) {
    while (extraSchemas.length > 0) {
      const schema = extraSchemas.pop()!;
      await dropPostgresSchema(process.env.DATABASE_URL, schema).catch(() => undefined);
    }
  }
});

async function createHarness(options?: { noteMaxBytes?: number }): Promise<Harness> {
  const driver = targetDriver();
  let currentMs = Date.parse("2026-12-02T09:00:00.000Z");
  const clock = {
    now: () => new Date(currentMs),
    set: (iso: string) => {
      currentMs = Date.parse(iso);
    },
  };
  const storageDir = mkdtempSync(join(tmpdir(), "prood-18-att-"));
  const storage = createLocalFsAttachmentStorage({ rootDir: storageDir });
  let db: KyselyBackedDatabaseClient;
  let sqliteDir: string | null = null;
  let pgSchema: string | null = null;

  if (driver === "sqlite") {
    sqliteDir = mkdtempSync(join(tmpdir(), "prood-18-sqlite-"));
    db = createSqliteDatabase({ filePath: join(sqliteDir, "test.sqlite") });
  } else {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error("DATABASE_URL required for postgres");
    pgSchema = `prood_18_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    await createPostgresSchema(url, pgSchema);
    db = createPostgresDatabase({ connectionString: url, schema: pgSchema });
  }
  await db.migrate();
  await db.uow.run(async (repos) => {
    await repos.instanceSettings.update({
      signupMode: "allowed_domains",
      allowedDomains: ["example.com"],
      updatedAt: clock.now().toISOString(),
    });
  });

  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: "http://prood.test",
    trustedOrigins: ["http://prood.test"],
  });

  const app = createApp({
    clock,
    dbHealth: { driver, ping: async () => ({ ok: true }) },
    auth,
    uow: db.uow,
    idGenerator: createSystemIdGenerator(),
    trustedOrigins: ["http://prood.test"],
    attachmentStorage: storage,
    ...(options?.noteMaxBytes !== undefined
      ? { noteMaxBytes: options.noteMaxBytes }
      : {}),
  });

  const harness: Harness = {
    driver,
    db,
    storageDir,
    storage,
    app,
    clock,
    async close() {
      await db.close();
      rmSync(storageDir, { recursive: true, force: true });
      if (sqliteDir) rmSync(sqliteDir, { recursive: true, force: true });
      if (pgSchema && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, pgSchema).catch(() => undefined);
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

async function signUpUser(
  harness: Harness,
  email: string,
  name: string,
): Promise<{ userId: UserId; jar: CookieJar }> {
  const res = await harness.app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password: "Password1234!", name }),
  });
  expect(res.status).toBe(200);
  const jar = new CookieJar();
  jar.updateFrom(res);
  const meRes = await harness.app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(meRes.status).toBe(200);
  const me = (await meRes.json()) as { user: { id: UserId } };
  return { userId: me.user.id, jar };
}

async function uploadAttachment(
  app: ReturnType<typeof createApp>,
  jar: CookieJar,
  input: {
    workspaceId: string;
    ownerType: "task" | "note";
    ownerId: string;
    filename: string;
    mimeType: string;
    bytes: Uint8Array;
  },
): Promise<Response> {
  const form = new FormData();
  form.set("workspaceId", input.workspaceId);
  form.set("ownerType", input.ownerType);
  form.set("ownerId", input.ownerId);
  form.set("filename", input.filename);
  const copy = new Uint8Array(input.bytes.byteLength);
  copy.set(input.bytes);
  form.set("file", new Blob([copy.buffer], { type: input.mimeType }), input.filename);
  return app.request("http://prood.test/api/v1/attachments", fixtureWrite("http://prood.test/api/v1/attachments", {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      cookie: jar.toHeader(),
      "X-Prood-Upload": "1",
    },
    body: form,
  }));
}

async function setupEnv(harness: Harness) {
  const admin = await signUpUser(harness, "admin@example.com", "Admin");
  await harness.db.uow.run(async (repos) => {
    await repos.users.setInstanceAdmin(admin.userId, true, harness.clock.now().toISOString());
  });
  const editorA = await signUpUser(harness, "editor-a@example.com", "Editor A");
  const memberB = await signUpUser(harness, "member-b@example.com", "Member B");
  const viewer = await signUpUser(harness, "viewer@example.com", "Viewer");
  const outsider = await signUpUser(harness, "outsider@example.com", "Outsider");

  const idGen = createSystemIdGenerator();
  const work = createWorkUseCases({
    uow: harness.db.uow,
    idGenerator: idGen,
    clock: harness.clock,
  });
  const adminActor: AuditActorContext = {
    userId: admin.userId,
    actorType: "user",
    channel: "web",
  };
  const wsRes = await work.createWorkspace(adminActor, { name: "Knowledge WS" });
  if (!wsRes.ok) throw new Error("createWorkspace failed");
  const workspaceId = wsRes.data.workspace.id;

  await harness.db.uow.run(async (repos) => {
    const nowIso = harness.clock.now().toISOString();
    await repos.memberships.create({
      id: idGen.next("mbr"),
      workspaceId,
      userId: editorA.userId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: idGen.next("mbr"),
      workspaceId,
      userId: memberB.userId,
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

  // Public workspace project
  const pubPrj = await work.createProject(adminActor, workspaceId, {
    name: "Shared Project",
    visibility: "workspace",
    kind: "general",
  });
  if (!pubPrj.ok) throw new Error("createProject public failed");

  // Private project accessible ONLY to admin and editorA (NOT memberB or viewer)
  const privPrj = await work.createProject(adminActor, workspaceId, {
    name: "Classified Vault",
    visibility: "private",
    kind: "general",
  });
  if (!privPrj.ok) throw new Error("createProject private failed");

  await harness.db.uow.run(async (repos) => {
    await repos.projects.upsertMembership({
      id: idGen.next("mbr"),
      projectId: privPrj.data.project.id,
      userId: editorA.userId,
      role: "member",
      createdAt: harness.clock.now().toISOString(),
    });
  });

  const privTask = await work.createTask(adminActor, privPrj.data.project.id, {
    title: "DELTA_SECRET_TASK_888",
  });
  if (!privTask.ok) throw new Error("createTask private failed");

  return {
    admin,
    editorA,
    memberB,
    viewer,
    outsider,
    workspaceId,
    publicProjectId: pubPrj.data.project.id,
    privateProjectId: privPrj.data.project.id,
    privateTaskId: privTask.data.task.id,
  };
}

describe(`Stage 3 PR 18 Knowledge contracts (${process.env.PROOD_TEST_DB})`, () => {
  it("handles note CRUD, idempotency, 409 optimistic locking, revision restore, note-owned attachment 404 isolation, and RBAC", async () => {
    const harness = await createHarness();
    const env = await setupEnv(harness);

    // 1. Viewer cannot create a note (403); outsider gets 404
    const verifyViewerCreate = await guardRejectedWrite(harness.db, noteTargets, {
      workspace_id: env.workspaceId, event_type: "note.create.denied", channel: "web",
      actor_user_id: env.viewer.userId, target_id: null, reason_code: "FORBIDDEN",
    });
    const viewerCreate = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`,
      fixtureWrite(`http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`, {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.viewer.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Viewer Attempt" }),
      }),
    );
    expect(viewerCreate.status).toBe(403);
    await verifyViewerCreate();

    const outsiderCreate = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`,
      fixtureWrite(`http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`, {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.outsider.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Outsider Attempt" }),
      }),
    );
    expect(outsiderCreate.status).toBe(404);

    // 2. Editor A creates a note with Idempotency-Key + replay
    const createBody = JSON.stringify({
      projectId: env.publicProjectId,
      title: "Architecture Spec",
    });
    const c1 = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.editorA.jar.toHeader(),
          "content-type": "application/json",
          "Idempotency-Key": "create-note-k1",
        },
        body: createBody,
      },
    );
    expect(c1.status).toBe(201);
    const created = ((await c1.json()) as NoteResponse).note;
    expect(created.version).toBe(1);

    const c1Replay = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.editorA.jar.toHeader(),
          "content-type": "application/json",
          "Idempotency-Key": "create-note-k1",
        },
        body: createBody,
      },
    );
    expect(c1Replay.status).toBe(200);
    const replayPayload = (await c1Replay.json()) as NoteResponse;
    expect(replayPayload.note.id).toBe(created.id);
    expect(replayPayload.idempotentReplay).toBe(true);

    // 3. Upload a note-owned image attachment and verify proxy delivery + security headers
    const attRes = await uploadAttachment(harness.app, env.editorA.jar, {
      workspaceId: env.workspaceId,
      ownerType: "note",
      ownerId: created.id,
      filename: "diagram.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    expect(attRes.status).toBe(201);
    const att = ((await attRes.json()) as UploadAttachmentResponse).attachment;

    const dlRes = await harness.app.request(`http://prood.test${att.url}`, {
      headers: { cookie: env.viewer.jar.toHeader() },
    });
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(dlRes.headers.get("x-content-type-options")).toBe("nosniff");

    // 4. Two concurrent editors: Editor A saves v1 -> v2; Member B saves with stale expectedVersion=1 -> 409!
    const rejectedNote = async (method: string, suffix: string, body: Record<string, unknown>) => {
      const verify = await guardRejectedWrite(harness.db, noteTargets);
      const response = await harness.app.request(`http://prood.test/api/v1/notes/${created.id}${suffix}`, {
        method, body: JSON.stringify(body),
        headers: { origin: "http://prood.test", cookie: env.editorA.jar.toHeader(), "content-type": "application/json" },
      });
      await verify();
      return response;
    };
    expect((await rejectedNote("PATCH", "", { title: "Rejected" })).status).toBe(400);
    const v2Doc = JSON.stringify({
      version: 1,
      id: created.id,
      title: "Architecture Spec v2",
      blocks: [
        { id: "b1", type: "paragraph", text: [{ text: "Editor A content" }], props: {}, children: [] },
        { id: "b_img", type: "image", text: [], props: { src: att.url }, children: [] },
      ],
    });
    const verifyViewerUpdate = await guardRejectedWrite(harness.db, noteTargets, {
      workspace_id: env.workspaceId, event_type: "note.update.denied", channel: "web",
      actor_user_id: env.viewer.userId, target_id: created.id, reason_code: "FORBIDDEN",
    });
    const viewerEdit = await harness.app.request(`http://prood.test/api/v1/notes/${created.id}`, {
      method: "PATCH",
      headers: { origin: "http://prood.test", cookie: env.viewer.jar.toHeader(), "content-type": "application/json" },
      body: JSON.stringify({ title: "Restricted edit", expectedVersion: 1 }),
    });
    expect(viewerEdit.status).toBe(403);
    await verifyViewerUpdate();
    const viewerEvents = (await harness.db.uow.run(r => r.outbox.listAll()))
      .filter(e => e.actorUserId === env.viewer.userId);
    for (const [eventType, targetId] of [["note.create.denied", null], ["note.update.denied", created.id]]) {
      expect(viewerEvents.filter(e => e.eventType === eventType)).toEqual([
        expect.objectContaining({ targetId, reasonCode: "FORBIDDEN", outcome: "denied" }),
      ]);
    }
    const upA = await harness.app.request(`http://prood.test/api/v1/notes/${created.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: env.editorA.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Architecture Spec v2", docJson: v2Doc, expectedVersion: 1 }),
    });
    expect(upA.status).toBe(200);
    const noteV2 = ((await upA.json()) as NoteResponse).note;
    expect(noteV2.version).toBe(2);

    const verifyStale = await guardRejectedWrite(harness.db, noteTargets);
    const staleB = await harness.app.request(`http://prood.test/api/v1/notes/${created.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: env.memberB.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({ title: "Stale Overwrite", expectedVersion: 1 }),
    });
    expect(staleB.status).toBe(409);
    await verifyStale();
    const staleErr = (await staleB.json()) as { error: { code: string; currentVersion: number } };
    expect(staleErr.error.code).toBe("VERSION_CONFLICT");
    expect(staleErr.error.currentVersion).toBe(2);

    // 5. Revisions list & restore v1 -> v3
    const revListRes = await harness.app.request(
      `http://prood.test/api/v1/notes/${created.id}/revisions`,
      { headers: { cookie: env.viewer.jar.toHeader() } },
    );
    expect(revListRes.status).toBe(200);
    const revList = (await revListRes.json()) as ListNoteRevisionsResponse;
    expect(revList.revisions.map((r) => r.version)).toEqual([2, 1]);
    const rev1 = revList.revisions.find((r) => r.version === 1)!;

    const restorePath = "/revisions/" + rev1.id + "/restore";
    expect((await rejectedNote("POST", restorePath, {})).status).toBe(400);
    expect((await rejectedNote("POST", restorePath, { expectedVersion: 1 })).status).toBe(409);
    const restoreRes = await harness.app.request(
      `http://prood.test/api/v1/notes/${created.id}/revisions/${rev1.id}/restore`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.memberB.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 2 }),
      },
    );
    expect(restoreRes.status).toBe(200);
    const restored = ((await restoreRes.json()) as NoteResponse).note;
    expect(restored.version).toBe(3);
    expect(restored.title).toBe("Architecture Spec");

    expect((await rejectedNote("DELETE", "", {})).status).toBe(400);
    expect((await rejectedNote("DELETE", "", { expectedVersion: 2 })).status).toBe(409);
    // 6. Concurrent same-key DELETE replays 200 and immediately causes note & note-owned attachment GET -> 404
    const delOpts = {
      method: "DELETE",
      headers: {
        origin: "http://prood.test",
        cookie: env.editorA.jar.toHeader(),
        "content-type": "application/json",
        "Idempotency-Key": "del-note-race",
      },
      body: JSON.stringify({ expectedVersion: 3 }),
    };
    const [d1, d2] = await Promise.all([
      harness.app.request(`http://prood.test/api/v1/notes/${created.id}`, delOpts),
      harness.app.request(`http://prood.test/api/v1/notes/${created.id}`, delOpts),
    ]);
    expect([d1.status, d2.status]).toEqual([200, 200]);
    const delBodies = [
      (await d1.json()) as DeleteNoteResponse,
      (await d2.json()) as DeleteNoteResponse,
    ];
    expect(delBodies.map((b) => b.idempotentReplay).sort()).toEqual([false, true]);

    const afterDelNote = await harness.app.request(
      `http://prood.test/api/v1/notes/${created.id}`,
      { headers: { cookie: env.editorA.jar.toHeader() } },
    );
    expect(afterDelNote.status).toBe(404);
    const noteEvents = await harness.db.uow.run(r => r.outbox.listAll());
    for (const [eventType, actorUserId] of [
      ["note.created", env.editorA.userId], ["note.updated", env.editorA.userId],
      ["note.restored", env.memberB.userId], ["note.deleted", env.editorA.userId],
    ] as const) {
      expect(noteEvents.filter(e => e.eventType === eventType && e.targetId === created.id), eventType)
        .toEqual([expect.objectContaining({ actorUserId, outcome: "succeeded" })]);
    }

    // Note-owned attachment immediately returns 404 after note deletion!
    const afterDelAtt = await harness.app.request(`http://prood.test${att.url}`, {
      headers: { cookie: env.editorA.jar.toHeader() },
    });
    expect(afterDelAtt.status).toBe(404);
  });

  it("enforces ADR-0004 §3.1 media validation: blocks external URLs, PDF-as-image reuse (a), revoked ref duplication (b), allows unchanged revoked edits/reorders/restore (c), and normalizes missing file.id (d)", async () => {
    const harness = await createHarness();
    const env = await setupEnv(harness);

    // Create a note in the shared project
    const cRes = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`,
      fixtureWrite(`http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`, {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.editorA.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ projectId: env.publicProjectId, title: "Media Policy Note" }),
      }),
    );
    expect(cRes.status).toBe(201);
    const note = ((await cRes.json()) as NoteResponse).note;

    // Upload a PDF and an Image on the private task (editorA has access initially)
    const pdfUp = await uploadAttachment(harness.app, env.editorA.jar, {
      workspaceId: env.workspaceId,
      ownerType: "task",
      ownerId: env.privateTaskId,
      filename: "manual.pdf",
      mimeType: "application/pdf",
      bytes: VALID_PDF,
    });
    expect(pdfUp.status).toBe(201);
    const pdfAtt = ((await pdfUp.json()) as UploadAttachmentResponse).attachment;

    const imgUp = await uploadAttachment(harness.app, env.editorA.jar, {
      workspaceId: env.workspaceId,
      ownerType: "task",
      ownerId: env.privateTaskId,
      filename: "chart.png",
      mimeType: "image/png",
      bytes: VALID_PNG,
    });
    expect(imgUp.status).toBe(201);
    const imgAtt = ((await imgUp.json()) as UploadAttachmentResponse).attachment;

    // External image URL is rejected with 422
    const extRes = await harness.app.request(`http://prood.test/api/v1/notes/${note.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: env.editorA.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 1,
        docJson: JSON.stringify({
          version: 1,
          id: note.id,
          title: note.title,
          blocks: [
            { id: "b_ext", type: "image", text: [], props: { src: "https://evil.example/p.png" }, children: [] },
          ],
        }),
      }),
    });
    expect(extRes.status).toBe(422);

    // (d) Save initial doc with:
    //  - an image block referencing imgAtt
    //  - a Database files cell referencing pdfAtt WITHOUT `file.id`!
    const v2Res = await harness.app.request(`http://prood.test/api/v1/notes/${note.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: env.editorA.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 1,
        docJson: JSON.stringify({
          version: 1,
          id: note.id,
          title: note.title,
          blocks: [
            { id: "b_p", type: "paragraph", text: [{ text: "Intro" }], props: {}, children: [] },
            { id: "b_img", type: "image", text: [], props: { src: imgAtt.url }, children: [] },
            {
              id: "b_db",
              type: "database",
              text: [],
              props: {
                database: {
                  variant: "database",
                  columns: [{ id: "c_files", name: "Docs", type: "files" }],
                  rows: [
                    {
                      id: "r1",
                      cells: {
                        // Deliberately omit `id` on DatabaseFile per ADR-0004 §3.1 (d)!
                        c_files: { files: [{ name: "manual.pdf", url: pdfAtt.url }] },
                      },
                    },
                  ],
                },
              },
              children: [],
            },
          ],
        }),
      }),
    });
    expect(v2Res.status).toBe(200);
    const noteV2 = ((await v2Res.json()) as NoteResponse).note;
    const parsedV2 = JSON.parse(noteV2.docJson) as {
      blocks: Array<{ id: string; props: { database?: { rows: Array<{ cells: { c_files: { files: Array<{ id?: string; name: string; url: string }> } } }> } } }>;
    };
    const assignedFileId = parsedV2.blocks.find((b) => b.id === "b_db")!.props.database!.rows[0]!.cells.c_files.files[0]!.id;
    expect(typeof assignedFileId).toBe("string");
    expect(assignedFileId!.length).toBeGreaterThan(0);

    // (a) Reusing the PDF attachment ID from the `files` cell in an `image` block MUST fail with 422!
    const pdfAsImage = await harness.app.request(`http://prood.test/api/v1/notes/${note.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: env.editorA.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 2,
        docJson: JSON.stringify({
          ...parsedV2,
          blocks: [
            ...parsedV2.blocks,
            { id: "b_bad_img", type: "image", text: [], props: { src: pdfAtt.url }, children: [] },
          ],
        }),
      }),
    });
    expect(pdfAsImage.status).toBe(422);

    // Revoke editorA's access to privateProject (so both imgAtt & pdfAtt become unreadable to editorA -> proxy 404)
    await harness.db.uow.run(async (repos) => {
      await repos.projects.deleteMembership(env.privateProjectId, env.editorA.userId);
    });
    expect(
      (await harness.app.request(`http://prood.test${imgAtt.url}`, { headers: { cookie: env.editorA.jar.toHeader() } })).status,
    ).toBe(404);
    expect(
      (await harness.app.request(`http://prood.test${pdfAtt.url}`, { headers: { cookie: env.editorA.jar.toHeader() } })).status,
    ).toBe(404);

    // (b) Duplicating the revoked image ref into a new block MUST fail with 422!
    const dupRevoked = await harness.app.request(`http://prood.test/api/v1/notes/${note.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: env.editorA.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 2,
        docJson: JSON.stringify({
          ...parsedV2,
          blocks: [
            ...parsedV2.blocks,
            { id: "b_dup_img", type: "image", text: [], props: { src: imgAtt.url }, children: [] },
          ],
        }),
      }),
    });
    expect(dupRevoked.status).toBe(422);

    // (c) & (d) Editing body text AND reordering blocks while leaving BOTH revoked refs (including the server-assigned file.id!)
    // untouched MUST SUCCEED (200)!
    const reorderedBlocks = [
      parsedV2.blocks[2]!,
      parsedV2.blocks[1]!,
      { id: "b_p", type: "paragraph", text: [{ text: "Edited after revocation" }], props: {}, children: [] },
    ];
    const v3Res = await harness.app.request(`http://prood.test/api/v1/notes/${note.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: env.editorA.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 2,
        docJson: JSON.stringify({ ...parsedV2, blocks: reorderedBlocks }),
      }),
    });
    expect(v3Res.status).toBe(200);

    // Removing the revoked refs succeeds (v3 -> v4)
    const v4Res = await harness.app.request(`http://prood.test/api/v1/notes/${note.id}`, {
      method: "PATCH",
      headers: {
        origin: "http://prood.test",
        cookie: env.editorA.jar.toHeader(),
        "content-type": "application/json",
      },
      body: JSON.stringify({
        expectedVersion: 3,
        docJson: JSON.stringify({
          version: 1,
          id: note.id,
          title: note.title,
          blocks: [{ id: "b_p", type: "paragraph", text: [{ text: "Cleaned up" }], props: {}, children: [] }],
        }),
      }),
    });
    expect(v4Res.status).toBe(200);

    // Restoring revision v2 (which contains the now-revoked attachments) MUST SUCCEED (200) per ADR-0004 §3.1 (c)!
    const revsRes = await harness.app.request(`http://prood.test/api/v1/notes/${note.id}/revisions`, {
      headers: { cookie: env.editorA.jar.toHeader() },
    });
    const revs = ((await revsRes.json()) as ListNoteRevisionsResponse).revisions;
    const revV2 = revs.find((r) => r.version === 2)!;
    const restoreRev2 = await harness.app.request(
      `http://prood.test/api/v1/notes/${note.id}/revisions/${revV2.id}/restore`,
      {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.editorA.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ expectedVersion: 4 }),
      },
    );
    expect(restoreRev2.status).toBe(200);
  });

  it("enforces ADR-0004 §5.1 read-time sanitization (current + revision raw JSON) and §5.2 search oracle exclusion", async () => {
    const harness = await createHarness();
    const env = await setupEnv(harness);

    // 1. Editor A creates a private note inside the private project
    const privNoteRes = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`,
      fixtureWrite(`http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`, {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.editorA.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectId: env.privateProjectId,
          title: "OMEGA_SECRET_NOTE_999",
          icon: "🔒",
        }),
      }),
    );
    expect(privNoteRes.status).toBe(201);
    const privNote = ((await privNoteRes.json()) as NoteResponse).note;

    // 2. Editor A (who HAS access to private project!) saves a shared workspace note linking to
    //    privateNote & privateTask across ALL 6 ADR-0004 §5.1 locations.
    const sharedDoc = JSON.stringify({
      version: 1,
      id: "doc_shared",
      title: "Public Weekly Sync",
      blocks: [
        {
          id: "b1",
          type: "paragraph",
          text: [
            { text: "Agenda item AlphaKeyword and " },
            {
              text: "DELTA_SECRET_TASK_888",
              marks: { page: { id: env.privateTaskId, title: "DELTA_SECRET_TASK_888" } },
            },
          ],
          props: {},
          children: [],
        },
        {
          id: "b2",
          type: "page",
          text: [],
          props: {
            pageId: privNote.id,
            pageTitle: "OMEGA_SECRET_NOTE_999",
            pageIcon: "🔒",
          },
          children: [],
        },
        {
          id: "b3",
          type: "table",
          text: [],
          props: {
            table: {
              columns: [{ id: "tc1" }],
              rows: [
                {
                  id: "tr1",
                  cells: {
                    tc1: {
                      text: "Link: OMEGA_SECRET_NOTE_999",
                      runs: [
                        { text: "Link: " },
                        {
                          text: "OMEGA_SECRET_NOTE_999",
                          marks: { page: { id: privNote.id, title: "OMEGA_SECRET_NOTE_999" } },
                        },
                      ],
                    },
                  },
                },
              ],
            },
          },
          children: [],
        },
        {
          id: "b4",
          type: "database",
          text: [],
          props: {
            database: {
              variant: "database",
              columns: [
                { id: "c_txt", name: "Summary", type: "text" },
                {
                  id: "c_rel",
                  name: "ExternalRel",
                  type: "relation",
                  relation: { databaseId: "db_priv", pageId: privNote.id },
                },
              ],
              rows: [
                {
                  id: "r1",
                  cells: {
                    c_txt: {
                      text: "TaskRef DELTA_SECRET_TASK_888",
                      runs: [
                        { text: "TaskRef " },
                        {
                          text: "DELTA_SECRET_TASK_888",
                          marks: { page: { id: env.privateTaskId, title: "DELTA_SECRET_TASK_888" } },
                        },
                      ],
                    },
                    c_rel: {
                      relations: [{ rowId: "er1", label: "SECRET_REL_LABEL_777" }],
                    },
                  },
                  page: {
                    content: [
                      { text: "RowDetail " },
                      {
                        text: "OMEGA_SECRET_NOTE_999",
                        marks: { page: { id: privNote.id, title: "OMEGA_SECRET_NOTE_999" } },
                      },
                    ],
                  },
                },
              ],
            },
          },
          children: [],
        },
      ],
    });

    const sharedCreate = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`,
      fixtureWrite(`http://prood.test/api/v1/workspaces/${env.workspaceId}/notes`, {
        method: "POST",
        headers: {
          origin: "http://prood.test",
          cookie: env.editorA.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({
          projectId: null,
          title: "Public Weekly Sync",
          docJson: sharedDoc,
        }),
      }),
    );
    expect(sharedCreate.status).toBe(201);
    const sharedNote = ((await sharedCreate.json()) as NoteResponse).note;

    // 3. Authorized Editor A sees live titles in current note
    expect(sharedNote.docJson).toContain("OMEGA_SECRET_NOTE_999");
    expect(sharedNote.docJson).toContain("DELTA_SECRET_TASK_888");

    // 4. Non-viewer Member B fetches BOTH current note API AND revision API -> ZERO occurrences of any secret title/label in raw JSON!
    const bGet = await harness.app.request(`http://prood.test/api/v1/notes/${sharedNote.id}`, {
      headers: { cookie: env.memberB.jar.toHeader() },
    });
    expect(bGet.status).toBe(200);
    const bRawJson = await bGet.text();
    expect(bRawJson).not.toContain("OMEGA_SECRET_NOTE_999");
    expect(bRawJson).not.toContain("DELTA_SECRET_TASK_888");
    expect(bRawJson).not.toContain("SECRET_REL_LABEL_777");
    expect(bRawJson).toContain("Restricted");

    const bRevsRes = await harness.app.request(
      `http://prood.test/api/v1/notes/${sharedNote.id}/revisions`,
      { headers: { cookie: env.memberB.jar.toHeader() } },
    );
    const bRevId = ((await bRevsRes.json()) as ListNoteRevisionsResponse).revisions[0]!.id;
    const bRevGet = await harness.app.request(
      `http://prood.test/api/v1/notes/${sharedNote.id}/revisions/${bRevId}`,
      { headers: { cookie: env.memberB.jar.toHeader() } },
    );
    expect(bRevGet.status).toBe(200);
    const bRevRaw = await bRevGet.text();
    expect(bRevRaw).not.toContain("OMEGA_SECRET_NOTE_999");
    expect(bRevRaw).not.toContain("DELTA_SECRET_TASK_888");
    expect(bRevRaw).not.toContain("SECRET_REL_LABEL_777");
    const bRevParsed = JSON.parse(bRevRaw) as NoteRevisionResponse;
    expect(bRevParsed.revision.resolvedPages).toEqual({});

    // 5. ADR-0004 §5.2 Search Oracle Prevention:
    //    Non-viewer B searches for secret note title, secret task title, and cross-page relation label -> 0 hits & total=0!
    for (const secretTerm of [
      "OMEGA_SECRET_NOTE_999",
      "DELTA_SECRET_TASK_888",
      "SECRET_REL_LABEL_777",
    ]) {
      const sRes = await harness.app.request(
        `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes/search?q=${encodeURIComponent(secretTerm)}`,
        { headers: { cookie: env.memberB.jar.toHeader() } },
      );
      expect(sRes.status).toBe(200);
      const sBody = (await sRes.json()) as SearchNotesResponse;
      expect(sBody.total).toBe(0);
      expect(sBody.notes).toHaveLength(0);
    }

    // Normal body term DOES hit the shared note
    const normalSearch = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes/search?q=AlphaKeyword`,
      { headers: { cookie: env.memberB.jar.toHeader() } },
    );
    expect(normalSearch.status).toBe(200);
    const normalBody = (await normalSearch.json()) as SearchNotesResponse;
    expect(normalBody.total).toBe(1);
    expect(normalBody.notes[0]!.id).toBe(sharedNote.id);

    // 6. Revoke Editor A's access to privateProject -> Editor A ALSO gets 0 hits and Restricted titles!
    await harness.db.uow.run(async (repos) => {
      await repos.projects.deleteMembership(env.privateProjectId, env.editorA.userId);
    });
    const aAfterRevokeSearch = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes/search?q=SECRET_REL_LABEL_777`,
      { headers: { cookie: env.editorA.jar.toHeader() } },
    );
    expect(((await aAfterRevokeSearch.json()) as SearchNotesResponse).total).toBe(0);

    const aAfterRevokeGet = await harness.app.request(
      `http://prood.test/api/v1/notes/${sharedNote.id}`,
      { headers: { cookie: env.editorA.jar.toHeader() } },
    );
    const aRevokedRaw = await aAfterRevokeGet.text();
    expect(aRevokedRaw).not.toContain("OMEGA_SECRET_NOTE_999");
    expect(aRevokedRaw).not.toContain("DELTA_SECRET_TASK_888");
    expect(aRevokedRaw).not.toContain("SECRET_REL_LABEL_777");

    // 7. Page suggestions only return viewer-authorized notes & tasks
    const adminSuggest = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/pages/suggest?q=SECRET`,
      { headers: { cookie: env.admin.jar.toHeader() } },
    );
    const adminPages = ((await adminSuggest.json()) as NotePageSuggestionsResponse).pages;
    expect(adminPages.some((p) => p.id === privNote.id)).toBe(true);
    expect(adminPages.some((p) => p.id === env.privateTaskId)).toBe(true);

    const bSuggest = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/pages/suggest?q=SECRET`,
      { headers: { cookie: env.memberB.jar.toHeader() } },
    );
    const bPages = ((await bSuggest.json()) as NotePageSuggestionsResponse).pages;
    expect(bPages).toHaveLength(0);
  });

  it("finds older non-ASCII (Japanese) notes beyond 200 newer notes and accepts quote-heavy valid docs under noteMaxBytes (4764429837 / 4764429842)", async () => {
    const harness = await createHarness({ noteMaxBytes: 100_000 });
    const env = await setupEnv(harness);
    const idGen = createSystemIdGenerator();

    // 1. Seed an older note with Japanese text, then 215 newer unrelated notes in the same workspace.
    const oldNoteId = idGen.next("not");
    const oldDoc = JSON.stringify({
      version: 1,
      id: oldNoteId,
      title: "設計メモ",
      blocks: [
        { id: "b1", type: "paragraph", text: [{ text: "古い日本語仕様書の詳細" }], props: {}, children: [] },
      ],
    });
    await harness.db.uow.run(async (repos) => {
      await repos.notes.create({
        id: oldNoteId,
        workspaceId: env.workspaceId,
        projectId: null,
        title: "設計メモ",
        icon: null,
        docJson: oldDoc,
        searchText: "古い日本語仕様書の詳細",
        createdBy: env.editorA.userId,
        createdAt: "2026-12-01T00:00:00.000Z",
      });
      for (let i = 0; i < 215; i += 1) {
        const nid = idGen.next("not");
        const ts = new Date(Date.parse("2026-12-02T00:00:00.000Z") + i * 1000).toISOString();
        await repos.notes.create({
          id: nid,
          workspaceId: env.workspaceId,
          projectId: null,
          title: `Recent English Note ${i}`,
          icon: null,
          docJson: JSON.stringify({ version: 1, id: nid, title: `Recent English Note ${i}`, blocks: [] }),
          searchText: `Recent English content ${i}`,
          createdBy: env.editorA.userId,
          createdAt: ts,
        });
      }
    });

    const jpSearch = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/notes/search?q=${encodeURIComponent("日本語仕様書")}`,
      { headers: { cookie: env.memberB.jar.toHeader() } },
    );
    expect(jpSearch.status).toBe(200);
    const jpBody = (await jpSearch.json()) as SearchNotesResponse;
    expect(jpBody.total).toBe(1);
    expect(jpBody.notes[0]!.id).toBe(oldNoteId);

    // 2. Quote-heavy valid docJson (< noteMaxBytes decoded, > noteMaxBytes + 64KiB when JSON-escaped in outer body)
    //    Wait: 45,000 raw quotes -> docJson ~90,100 bytes (< 100,000), outer JSON body ~180,200 bytes (> 100,000 + 64 KiB = 165,536)!
    const quoteDoc = JSON.stringify({
      version: 1,
      id: oldNoteId,
      title: "Quote Heavy",
      blocks: [
        { id: "b1", type: "paragraph", text: [{ text: '"'.repeat(45_000) }], props: {}, children: [] },
      ],
    });
    expect(Buffer.byteLength(quoteDoc, "utf8")).toBeLessThan(100_000);
    const outerBody = JSON.stringify({
      title: "Quote Heavy",
      docJson: quoteDoc,
      expectedVersion: 1,
    });
    expect(Buffer.byteLength(outerBody, "utf8")).toBeGreaterThan(100_000 + 64 * 1024);

    const saveQuoteRes = await harness.app.request(
      `http://prood.test/api/v1/notes/${oldNoteId}`,
      {
        method: "PATCH",
        headers: {
          origin: "http://prood.test",
          cookie: env.editorA.jar.toHeader(),
          "content-type": "application/json",
        },
        body: outerBody,
      },
    );
    expect(saveQuoteRes.status).toBe(200);

    // Oversized decoded docJson (> 100,000 bytes) is still rejected with 413.
    const tooBigDoc = JSON.stringify({
      version: 1,
      id: oldNoteId,
      title: "Too Big",
      blocks: [
        { id: "b1", type: "paragraph", text: [{ text: "x".repeat(105_000) }], props: {}, children: [] },
      ],
    });
    const tooBigRes = await harness.app.request(
      `http://prood.test/api/v1/notes/${oldNoteId}`,
      {
        method: "PATCH",
        headers: {
          origin: "http://prood.test",
          cookie: env.editorA.jar.toHeader(),
          "content-type": "application/json",
        },
        body: JSON.stringify({ title: "Too Big", docJson: tooBigDoc, expectedVersion: 2 }),
      },
    );
    expect(tooBigRes.status).toBe(413);

    // 3. Task page-suggestions apply title matching BEFORE limiting candidates (4764593321):
    //    45 newer tasks whose descriptions mention "runbook" (and "手順書") must not hide an older
    //    task whose title matches.
    const statusId = (
      await harness.db.uow.run((repos) => repos.statuses.listByProject(env.publicProjectId))
    )[0]!.id;
    const taskIds = createSystemIdGenerator();
    const oldTaskId = taskIds.next("tsk");
    const oldJpTaskId = taskIds.next("tsk");
    await harness.db.uow.run(async (repos) => {
      await repos.tasks.create({
        id: oldTaskId,
        workspaceId: env.workspaceId,
        projectId: env.publicProjectId,
        parentTaskId: null,
        title: "Runbook Deployment Checklist",
        description: "old ascii match",
        statusId,
        assigneeId: null,
        dueOn: null,
        position: 0,
        sortOrder: "a0",
        createdBy: env.editorA.userId,
        createdAt: "2026-01-01T00:00:00.000Z",
      });
      await repos.tasks.create({
        id: oldJpTaskId,
        workspaceId: env.workspaceId,
        projectId: env.publicProjectId,
        parentTaskId: null,
        title: "障害対応手順書",
        description: "old jp match",
        statusId,
        assigneeId: null,
        dueOn: null,
        position: 1,
        sortOrder: "a1",
        createdBy: env.editorA.userId,
        createdAt: "2026-01-01T00:00:01.000Z",
      });
      for (let i = 0; i < 45; i += 1) {
        const ts = new Date(Date.UTC(2026, 5, 1, 0, 0, i)).toISOString();
        await repos.tasks.create({
          id: taskIds.next("tsk"),
          workspaceId: env.workspaceId,
          projectId: env.publicProjectId,
          parentTaskId: null,
          title: `Unrelated Ticket ${i}`,
          description: `See runbook and 手順書 details #${i}`,
          statusId,
          assigneeId: null,
          dueOn: null,
          position: i + 2,
          sortOrder: `b${String(i).padStart(3, "0")}`,
          createdBy: env.editorA.userId,
          createdAt: ts,
        });
      }
    });

    const asciiSuggestRes = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/pages/suggest?q=runbook&limit=20`,
      { headers: { cookie: env.editorA.jar.toHeader() } },
    );
    expect(asciiSuggestRes.status).toBe(200);
    const asciiSuggest = (await asciiSuggestRes.json()) as NotePageSuggestionsResponse;
    expect(asciiSuggest.pages.some((p) => p.kind === "task" && p.id === oldTaskId)).toBe(true);

    const jpSuggestRes = await harness.app.request(
      `http://prood.test/api/v1/workspaces/${env.workspaceId}/pages/suggest?q=${encodeURIComponent("手順書")}&limit=20`,
      { headers: { cookie: env.editorA.jar.toHeader() } },
    );
    expect(jpSuggestRes.status).toBe(200);
    const jpSuggest = (await jpSuggestRes.json()) as NotePageSuggestionsResponse;
    expect(jpSuggest.pages.some((p) => p.kind === "task" && p.id === oldJpTaskId)).toBe(true);
  });

  it("migrates cleanly from v15 to v16 and preserves notes and revisions across encrypted backup and restore", async () => {
    const driver = targetDriver();
    const keyMaterial = parseBackupKeyMaterial(randomBytes(32).toString("hex"));
    const idGen = createSystemIdGenerator();
    const wsId = idGen.next("wks");
    const noteId = idGen.next("not");
    const revId = idGen.next("nrv");
    const nowIso = "2026-12-02T09:00:00.000Z";
    const docJson = JSON.stringify({ version: 1, id: noteId, title: "Restored Spec", blocks: [] });

    if (driver === "sqlite") {
      const dir = mkdtempSync(join(tmpdir(), "prood-18-mig-sqlite-"));
      extraTempDirs.push(dir);
      const srcPath = join(dir, "src.sqlite");
      const dstPath = join(dir, "dst.sqlite");
      const bakPath = join(dir, "backup.proodbak");

      const srcDb = createSqliteDatabase({ filePath: srcPath });
      await srcDb.migrate({ targetVersion: 15 });
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({ appliedVersions: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

      await srcDb.uow.run(async (repos) => {
        await repos.workspaces.create({ id: wsId, slug: "mig-18", name: "Mig 18", createdAt: nowIso });
        await repos.notes.create({
          id: noteId,
          workspaceId: wsId,
          projectId: null,
          title: "Restored Spec",
          icon: "📘",
          docJson,
          searchText: "Restored body",
          createdBy: null,
          createdAt: nowIso,
        });
        await repos.notes.createRevision({
          id: revId,
          noteId,
          workspaceId: wsId,
          version: 1,
          title: "Restored Spec",
          docJson,
          createdBy: null,
          createdAt: nowIso,
        });
      });

      await backupSqliteDatabase({ sourcePath: srcPath, outputPath: bakPath, encryptionKey: keyMaterial });
      await srcDb.close();

      await restoreSqliteDatabase({ inputPath: bakPath, targetPath: dstPath, decryptionKey: keyMaterial });
      const dstDb = createSqliteDatabase({ filePath: dstPath });
      const restored = await dstDb.uow.run(async (r) => ({
        note: await r.notes.findById(noteId),
        revs: await r.notes.listRevisions(noteId),
      }));
      await dstDb.close();
      expect(restored.note?.title).toBe("Restored Spec");
      expect(restored.revs).toHaveLength(1);
      expect(restored.revs[0]!.id).toBe(revId);
    } else {
      const url = process.env.DATABASE_URL!;
      const dir = mkdtempSync(join(tmpdir(), "prood-18-mig-pg-"));
      extraTempDirs.push(dir);
      const snapshotPath = join(dir, "snapshot.proodbak");
      const srcSchema = `prood_18_mig_src_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
      const dstSchema = `prood_18_mig_dst_${Date.now().toString(36)}_${randomBytes(3).toString("hex")}`;
      extraSchemas.push(srcSchema, dstSchema);

      await createPostgresSchema(url, srcSchema);
      await createPostgresSchema(url, dstSchema);

      const srcDb = createPostgresDatabase({ connectionString: url, schema: srcSchema });
      await srcDb.migrate({ targetVersion: 15 });
      const upgraded = await srcDb.migrate();
      expect(upgraded).toEqual({ appliedVersions: [16, 17, 18, 19, 20, 21, 22, 23, 24, 25, 26, 27, 28, 29, 30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

      await srcDb.uow.run(async (repos) => {
        await repos.workspaces.create({ id: wsId, slug: "mig-18-pg", name: "Mig 18 PG", createdAt: nowIso });
        await repos.notes.create({
          id: noteId,
          workspaceId: wsId,
          projectId: null,
          title: "Restored Spec PG",
          icon: null,
          docJson,
          searchText: "Restored PG body",
          createdBy: null,
          createdAt: nowIso,
        });
        await repos.notes.createRevision({
          id: revId,
          noteId,
          workspaceId: wsId,
          version: 1,
          title: "Restored Spec PG",
          docJson,
          createdBy: null,
          createdAt: nowIso,
        });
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
      const restored = await dstDb.uow.run(async (r) => ({
        note: await r.notes.findById(noteId),
        revs: await r.notes.listRevisions(noteId),
      }));
      await dstDb.close();
      expect(restored.note?.title).toBe("Restored Spec PG");
      expect(restored.revs).toHaveLength(1);
      expect(restored.revs[0]!.id).toBe(revId);
    }
  });
});
