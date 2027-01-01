import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite, taskTargets } from "./rejected-write.js";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createSystemIdGenerator, createWorkUseCases } from "@prood/application";
import type {
  DbDriverKind,
  ListProjectFilesResponse,
  RestoreAttachmentResponse,
  UploadAttachmentResponse,
} from "@prood/contracts";
import type { ProjectId, TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-phase30a-project-files-secret-at-least-32";
const BASE_URL = "http://127.0.0.1:3000";

const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const VALID_PDF = Buffer.from("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n", "utf8");
const VALID_TXT = Buffer.from("hello project files\n", "utf8");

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

interface Harness {
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  cleanup: () => Promise<void>;
}

async function createHarness(): Promise<Harness> {
  const driver = targetDriver();
  const dir = mkdtempSync(join(tmpdir(), "prood-p30a-"));
  const storage = createLocalFsAttachmentStorage({ rootDir: join(dir, "attachments") });
  let db: KyselyBackedDatabaseClient;
  let schemaName: string | null = null;
  let pgUrl: string | null = null;

  if (driver === "sqlite") {
    db = createSqliteDatabase({ filePath: join(dir, "test.sqlite") });
  } else {
    pgUrl = process.env.DATABASE_URL ?? "postgresql://postgres:postgres@127.0.0.1:5432/prood_test";
    schemaName = `p30a_${Date.now().toString(36)}_${randomBytes(4).toString("hex")}`;
    await createPostgresSchema(pgUrl, schemaName);
    db = createPostgresDatabase({ connectionString: pgUrl, schema: schemaName });
  }
  await db.migrate();

  const clock = { now: () => new Date() };
  const idGenerator = createSystemIdGenerator();
  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: BASE_URL,
    trustedOrigins: [BASE_URL],
    mcpResource: `${BASE_URL}/mcp`,
  });

  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator,
    trustedOrigins: [BASE_URL],
    attachmentStorage: storage,
    attachmentMaxBytes: 1024 * 1024,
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
  opts: {
    method?: string;
    jar?: CookieJar;
    json?: unknown;
    form?: FormData;
    headers?: Record<string, string>;
  } = {},
): Promise<Response> {
  const headers = new Headers(opts.headers);
  if (opts.jar) {
    const cookie = opts.jar.toHeader();
    if (cookie) headers.set("cookie", cookie);
  }
  let body: BodyInit | undefined;
  if (opts.form) {
    headers.set("x-prood-upload", "1");
    body = opts.form;
  } else if (opts.json !== undefined) {
    headers.set("content-type", "application/json");
    body = JSON.stringify(opts.json);
  }
  const method = opts.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    headers.set("origin", BASE_URL);
  }
  const res = await app.request(`${BASE_URL}${path}`, fixtureWrite(path, { method, headers, body }));
  opts.jar?.updateFrom(res);
  return res;
}

async function upload(
  app: ReturnType<typeof createApp>,
  jar: CookieJar,
  workspaceId: WorkspaceId,
  ownerType: "task" | "note",
  ownerId: string,
  filename: string,
  mime: string,
  data: Buffer,
) {
  const form = new FormData();
  form.set("workspaceId", workspaceId);
  form.set("ownerType", ownerType);
  form.set("ownerId", ownerId);
  form.set("file", new File([new Uint8Array(data)], filename, { type: mime }));
  const res = await req(app, "/api/v1/attachments", { method: "POST", jar, form });
  expect(res.status).toBe(201);
  return ((await res.json()) as UploadAttachmentResponse).attachment;
}

let harness: Harness | null = null;
afterEach(async () => {
  if (harness) {
    await harness.cleanup();
    harness = null;
  }
});

describe("Phase 30 PR-A: Project Files tab, restore API, and inline PDF preview security", () => {
  it("aggregates direct task, multi-homed task, and note attachments with filters, search, cursor pagination, trash linkage, authz, restore, and strict ?preview=inline headers", async () => {
    harness = await createHarness();
    const { app, db } = harness;

    await db.uow.run(async (repos) => {
      await repos.instanceSettings.update({
        signupMode: "allowed_domains",
        allowedDomains: ["example.com"],
        updatedAt: new Date().toISOString(),
      });
    });

    const signUp = async (email: string, name: string) => {
      const jar = new CookieJar();
      const res = await req(app, "/api/auth/sign-up/email", {
        method: "POST",
        jar,
        json: { email, password: "TestPassword123!", name },
      });
      expect(res.status).toBe(200);
      const me = (await (await req(app, "/api/v1/me", { jar })).json()) as {
        user: { id: UserId };
      };
      return { jar, userId: me.user.id };
    };

    const admin = await signUp("admin@example.com", "Admin");
    const adminJar = admin.jar;
    await db.uow.run(async (repos) => {
      await repos.users.setInstanceAdmin(admin.userId, true, new Date().toISOString());
    });
    const viewer = await signUp("viewer@example.com", "Viewer");
    const viewerJar = viewer.jar;
    const outsider = await signUp("outsider@example.com", "Outsider");
    const outsiderJar = outsider.jar;

    const work = createWorkUseCases({
      uow: db.uow,
      idGenerator: createSystemIdGenerator(),
      clock: { now: () => new Date() },
    });
    const wsCreated = await work.createWorkspace(
      { userId: admin.userId, actorType: "user", channel: "web" },
      { name: "Files WS" },
    );
    if (!wsCreated.ok) throw new Error("createWorkspace failed");
    const workspaceId = wsCreated.data.workspace.id;

    // Add viewer and outsider as workspace members
    await db.uow.run(async (repos) => {
      const idGen = createSystemIdGenerator();
      const nowIso = new Date().toISOString();
      await repos.memberships.create({
        id: idGen.next("mbr"),
        workspaceId,
        userId: viewer.userId,
        role: "viewer",
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: idGen.next("mbr"),
        workspaceId,
        userId: outsider.userId,
        role: "member",
        createdAt: nowIso,
      });
    });

    // Private project A & workspace project B
    const prjARes = await req(app, `/api/v1/workspaces/${workspaceId}/projects`, {
      method: "POST",
      jar: adminJar,
      json: { name: "Proj A", visibility: "private", kind: "general" },
    });
    const prjA = ((await prjARes.json()) as { project: { id: ProjectId } }).project;
    const prjBRes = await req(app, `/api/v1/workspaces/${workspaceId}/projects`, {
      method: "POST",
      jar: adminJar,
      json: { name: "Proj B", visibility: "workspace", kind: "general" },
    });
    const prjB = ((await prjBRes.json()) as { project: { id: ProjectId } }).project;

    // Add viewer explicitly to private project A (outsider stays out!)
    const meViewer = (await (await req(app, "/api/v1/me", { jar: viewerJar })).json()) as { user: { id: string } };
    const memRes = await req(app, `/api/v1/projects/${prjA.id}/members`, {
      method: "POST",
      jar: adminJar,
      json: { userId: meViewer.user.id, role: "viewer" },
    });
    expect(memRes.status).toBe(201);

    // Direct task in A, multi-homed task in B -> also placed in A, and note in A
    const taskARes = await req(app, `/api/v1/projects/${prjA.id}/tasks`, {
      method: "POST",
      jar: adminJar,
      json: { title: "Task Alpha" },
    });
    const taskA = ((await taskARes.json()) as { task: { id: TaskPublicId } }).task;

    const taskBRes = await req(app, `/api/v1/projects/${prjB.id}/tasks`, {
      method: "POST",
      jar: adminJar,
      json: { title: "Shared Task" },
    });
    const taskB = ((await taskBRes.json()) as { task: { id: TaskPublicId; version: number } }).task;
    const verifyPlacement = await guardRejectedWrite(db, taskTargets);
    expect((await req(app, `/api/v1/tasks/${taskB.id}/placements`, {
      method: "POST", jar: adminJar, json: { action: "add", projectId: prjA.id, sectionId: null },
    })).status).toBe(400);
    await verifyPlacement();
    expect((await req(app, `/api/v1/tasks/${taskB.id}/placements`, {
      method: "POST", jar: adminJar,
      json: { action: "add", projectId: prjA.id, sectionId: null, expectedVersion: taskB.version + 1 },
    })).status).toBe(409);
    await verifyPlacement();
    const placeRes = await req(app, `/api/v1/tasks/${taskB.id}/placements`, {
      method: "POST",
      jar: adminJar,
      json: { action: "add", projectId: prjA.id, sectionId: null, expectedVersion: taskB.version },
    });
    expect(placeRes.status).toBe(200);

    const noteRes = await req(app, `/api/v1/workspaces/${workspaceId}/notes`, {
      method: "POST",
      jar: adminJar,
      json: { projectId: prjA.id, title: "Spec Note" },
    });
    expect(noteRes.status).toBe(201);
    const noteId = ((await noteRes.json()) as { note: { id: string } }).note.id;

    // Upload PNG (direct task), PDF (multi-homed task), TXT (note)
    const pngAtt = await upload(app, adminJar, workspaceId, "task", taskA.id, "cover.png", "image/png", VALID_PNG);
    const pdfAtt = await upload(app, adminJar, workspaceId, "task", taskB.id, "design-spec.pdf", "application/pdf", VALID_PDF);
    const txtAtt = await upload(app, adminJar, workspaceId, "note", noteId, "notes.txt", "text/plain", VALID_TXT);

    // 1. List all active project files (includes direct task, multi-homed task, and note)
    const allRes = await req(app, `/api/v1/projects/${prjA.id}/files`, { jar: viewerJar });
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as ListProjectFilesResponse;
    expect(allBody.items.map((i) => i.attachment.id).sort()).toEqual(
      [pngAtt.id, pdfAtt.id, txtAtt.id].sort(),
    );

    // 2. Type filters & search (case-insensitive)
    const imgBody = (await (await req(app, `/api/v1/projects/${prjA.id}/files?type=image`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(imgBody.items.map((i) => i.attachment.id)).toEqual([pngAtt.id]);
    const pdfBody = (await (await req(app, `/api/v1/projects/${prjA.id}/files?type=pdf`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(pdfBody.items.map((i) => i.attachment.id)).toEqual([pdfAtt.id]);
    const otherBody = (await (await req(app, `/api/v1/projects/${prjA.id}/files?type=other`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(otherBody.items.map((i) => i.attachment.id)).toEqual([txtAtt.id]);
    const qBody = (await (await req(app, `/api/v1/projects/${prjA.id}/files?q=SPEC`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(qBody.items.map((i) => i.attachment.id)).toEqual([pdfAtt.id]);

    // 3. Cursor pagination (limit=2 -> 2 + 1)
    const page1 = (await (await req(app, `/api/v1/projects/${prjA.id}/files?limit=2`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(page1.items).toHaveLength(2);
    expect(page1.nextCursor).not.toBeNull();
    const page2 = (await (await req(app, `/api/v1/projects/${prjA.id}/files?limit=2&cursor=${encodeURIComponent(page1.nextCursor!)}`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(page2.items).toHaveLength(1);
    expect(page2.nextCursor).toBeNull();

    // 4. Malformed cursor -> 400
    expect((await req(app, `/api/v1/projects/${prjA.id}/files?cursor=bad`, { jar: adminJar })).status).toBe(400);

    // 5. Authz: outsider -> 404; viewer deleted list -> 403
    expect((await req(app, `/api/v1/projects/${prjA.id}/files`, { jar: outsiderJar })).status).toBe(404);
    expect((await req(app, `/api/v1/projects/${prjA.id}/files?status=deleted`, { jar: viewerJar })).status).toBe(403);

    // 6. ?preview=inline security matrix
    const pdfInline = await req(app, `/api/v1/attachments/${pdfAtt.id}?preview=inline`, { jar: viewerJar });
    expect(pdfInline.status).toBe(200);
    expect(pdfInline.headers.get("content-disposition")).toMatch(/^inline;/);
    expect(pdfInline.headers.get("content-security-policy")).toBe("default-src 'none'; frame-ancestors 'self'");
    expect(pdfInline.headers.get("x-content-type-options")).toBe("nosniff");
    expect(pdfInline.headers.get("cross-origin-resource-policy")).toBe("same-origin");

    const pdfDownload = await req(app, `/api/v1/attachments/${pdfAtt.id}`, { jar: viewerJar });
    expect(pdfDownload.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(pdfDownload.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'; frame-ancestors 'none'");

    const pngInlineAttempt = await req(app, `/api/v1/attachments/${pngAtt.id}?preview=inline`, { jar: viewerJar });
    expect(pngInlineAttempt.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(pngInlineAttempt.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'; frame-ancestors 'none'");

    const txtInlineAttempt = await req(app, `/api/v1/attachments/${txtAtt.id}?preview=inline`, { jar: viewerJar });
    expect(txtInlineAttempt.headers.get("content-disposition")).toMatch(/^attachment;/);
    expect(txtInlineAttempt.headers.get("content-security-policy")).toBe("sandbox; default-src 'none'; frame-ancestors 'none'");

    // 7. Soft-delete PDF -> hidden from active, visible in deleted -> viewer 403 on restore -> 409 conflict -> idempotent restore
    const verifyDelete = await guardRejectedWrite(db, ["attachments", "tasks"]);
    expect((await req(app, `/api/v1/attachments/${pdfAtt.id}`, {
      method: "DELETE", jar: adminJar, json: {},
    })).status).toBe(400);
    await verifyDelete();
    expect((await req(app, `/api/v1/attachments/${pdfAtt.id}`, {
      method: "DELETE", jar: adminJar, json: { expectedVersion: pdfAtt.version + 1 },
    })).status).toBe(409);
    await verifyDelete();
    const delRes = await req(app, `/api/v1/attachments/${pdfAtt.id}`, {
      method: "DELETE",
      jar: adminJar,
      json: { expectedVersion: pdfAtt.version },
    });
    expect(delRes.status).toBe(200);
    const delVersion = ((await delRes.json()) as { version: number }).version;

    const deletedList = (await (await req(app, `/api/v1/projects/${prjA.id}/files?status=deleted`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(deletedList.items.map((i) => i.attachment.id)).toEqual([pdfAtt.id]);

    expect((await req(app, `/api/v1/attachments/${pdfAtt.id}/restore`, { method: "POST", jar: viewerJar, json: { expectedVersion: delVersion } })).status).toBe(403);
    const verifyRestore = await guardRejectedWrite(db, ["attachments", "tasks"]);
    expect((await req(app, `/api/v1/attachments/${pdfAtt.id}/restore`, { method: "POST", jar: adminJar, json: { expectedVersion: 99 } })).status).toBe(409);

    await verifyRestore();
    const idemKey = "restore-pdf-key-1";
    expect((await req(app, `/api/v1/attachments/${pdfAtt.id}/restore`, {
      method: "POST", jar: adminJar, json: {},
    })).status).toBe(400);
    await verifyRestore();
    const restoreRes = await req(app, `/api/v1/attachments/${pdfAtt.id}/restore`, {
      method: "POST",
      jar: adminJar,
      headers: { "idempotency-key": idemKey },
      json: { expectedVersion: delVersion },
    });
    expect(restoreRes.status).toBe(200);
    const restored = (await restoreRes.json()) as RestoreAttachmentResponse;
    expect(restored.attachment.deletedAt).toBeNull();
    expect(restored.idempotentReplay).toBe(false);

    const replayRes = await req(app, `/api/v1/attachments/${pdfAtt.id}/restore`, {
      method: "POST",
      jar: adminJar,
      headers: { "idempotency-key": idemKey },
      json: { expectedVersion: delVersion },
    });
    expect(replayRes.status).toBe(200);
    expect(((await replayRes.json()) as RestoreAttachmentResponse).idempotentReplay).toBe(true);

    // 8. H1: Reverse placement leak (private Project C -> placed into workspace Project A)
    const prjCRes = await req(app, `/api/v1/workspaces/${workspaceId}/projects`, {
      method: "POST",
      jar: adminJar,
      json: { name: "Secret C", visibility: "private", kind: "general" },
    });
    const prjC = ((await prjCRes.json()) as { project: { id: ProjectId } }).project;
    const secretTaskRes = await req(app, `/api/v1/projects/${prjC.id}/tasks`, {
      method: "POST",
      jar: adminJar,
      json: { title: "Secret C Task" },
    });
    const secretTask = ((await secretTaskRes.json()) as { task: { id: TaskPublicId; version: number } }).task;
    // Place secret task into workspace-visible project B (which outsider CAN read, unlike private C)
    const placeSecretRes = await req(app, `/api/v1/tasks/${secretTask.id}/placements`, {
      method: "POST",
      jar: adminJar,
      json: { action: "add", projectId: prjB.id, sectionId: null, expectedVersion: secretTask.version },
    });
    expect(placeSecretRes.status).toBe(200);
    const secretAtt = await upload(app, adminJar, workspaceId, "task", secretTask.id, "secret_100%.txt", "text/plain", VALID_TXT);

    const shared = await upload(app, adminJar, workspaceId, "task", taskB.id, "shared.txt", "text/plain", VALID_TXT);

    // Outsider (member of workspace, can read/write B, CANNOT read C) must NOT see C's file in B (active or deleted)
    const outsiderBActive = (await (await req(app, `/api/v1/projects/${prjB.id}/files`, { jar: outsiderJar })).json()) as ListProjectFilesResponse;
    expect(outsiderBActive.items.some((i) => i.attachment.id === secretAtt.id)).toBe(false);
    // The hidden upload must neither consume a slot nor leave a phantom page.
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const url: string = `/api/v1/projects/${prjB.id}/files?limit=1` +
        (cursor ? "&cursor=" + encodeURIComponent(cursor) : "");
      const response = await req(app, url, { jar: outsiderJar });
      expect(response.status).toBe(200);
      const page = (await response.json()) as ListProjectFilesResponse;
      expect(page.items).toHaveLength(1);
      seen.push(page.items[0]!.attachment.id);
      expect(seen.length).toBeLessThanOrEqual(outsiderBActive.items.length);
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(outsiderBActive.items.map(item => item.attachment.id));
    expect(seen.sort()).toEqual([pdfAtt.id, shared.id].sort());
    expect(cursor).toBeNull();

    // Admin (can read C) DOES see C's file in B with canWrite: true
    const adminBActive = (await (await req(app, `/api/v1/projects/${prjB.id}/files`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    const adminSecretItem = adminBActive.items.find((i) => i.attachment.id === secretAtt.id);
    expect(adminSecretItem?.canWrite).toBe(true);

    // Give viewer read-only access to C -> sees active file in B with canWrite: false
    const addViewerCRes = await req(app, `/api/v1/projects/${prjC.id}/members`, {
      method: "POST",
      jar: adminJar,
      json: { userId: viewer.userId, role: "viewer" },
    });
    expect(addViewerCRes.status).toBe(201);
    const viewerBActive = (await (await req(app, `/api/v1/projects/${prjB.id}/files`, { jar: viewerJar })).json()) as ListProjectFilesResponse;
    const viewerSecretItem = viewerBActive.items.find((i) => i.attachment.id === secretAtt.id);
    expect(viewerSecretItem).toBeDefined();
    expect(viewerSecretItem?.canWrite).toBe(false);

    // T5: Literal %, _, \ search escaping matches only secret_100%.txt
    const escSearch = (await (await req(app, `/api/v1/projects/${prjB.id}/files?q=${encodeURIComponent("_100%")}`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(escSearch.items.map((i) => i.attachment.id)).toEqual([secretAtt.id]);

    // Soft-delete secretAtt -> outsider still cannot see it in B's deleted list
    const delSecretRes = await req(app, `/api/v1/attachments/${secretAtt.id}`, {
      method: "DELETE",
      jar: adminJar,
      json: { expectedVersion: secretAtt.version },
    });
    expect(delSecretRes.status).toBe(200);
    const outsiderBDeleted = (await (await req(app, `/api/v1/projects/${prjB.id}/files?status=deleted`, { jar: outsiderJar })).json()) as ListProjectFilesResponse;
    expect(outsiderBDeleted.items.some((i) => i.attachment.id === secretAtt.id)).toBe(false);

    // 9. H2: Inherited subtask (project_id = NULL) attachments appear in project A files (active & deleted)
    const subtaskRes = await req(app, `/api/v1/projects/${prjA.id}/tasks`, {
      method: "POST",
      jar: adminJar,
      json: { title: "Inherited Subtask", parentTaskId: taskA.id },
    });
    expect(subtaskRes.status).toBe(201);
    const subtask = ((await subtaskRes.json()) as { task: { id: TaskPublicId } }).task;
    const subAtt = await upload(app, adminJar, workspaceId, "task", subtask.id, "subtask-shot.png", "image/png", VALID_PNG);
    const withSubActive = (await (await req(app, `/api/v1/projects/${prjA.id}/files`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(withSubActive.items.some((i) => i.attachment.id === subAtt.id)).toBe(true);

    // 10. L2: status=deleted orders by deleted_at DESC (newer deletion first)
    const delPngRes = await req(app, `/api/v1/attachments/${pngAtt.id}`, {
      method: "DELETE",
      jar: adminJar,
      json: { expectedVersion: pngAtt.version },
    });
    expect(delPngRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 15));
    const delSubRes = await req(app, `/api/v1/attachments/${subAtt.id}`, {
      method: "DELETE",
      jar: adminJar,
      json: { expectedVersion: subAtt.version },
    });
    expect(delSubRes.status).toBe(200);
    const deletedOrder = (await (await req(app, `/api/v1/projects/${prjA.id}/files?status=deleted`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(deletedOrder.items.slice(0, 2).map((i) => i.attachment.id)).toEqual([subAtt.id, pngAtt.id]);

    // 11. Trash linkage: trashing parent task hides its files & blocks restore
    const trashTaskRes = await req(app, `/api/v1/tasks/${taskA.id}?expectedVersion=1`, { method: "DELETE", jar: adminJar });
    expect(trashTaskRes.status).toBe(200);
    const afterTrashDeleted = (await (await req(app, `/api/v1/projects/${prjA.id}/files?status=deleted`, { jar: adminJar })).json()) as ListProjectFilesResponse;
    expect(afterTrashDeleted.items).toHaveLength(0);
    expect((await req(app, `/api/v1/attachments/${pngAtt.id}/restore`, { method: "POST", jar: adminJar })).status).toBe(404);
  });
});
