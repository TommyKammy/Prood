import { guardRejectedWrite } from "./rejected-write.js";
import { fixtureWrite } from "../fixture-submission.js";
import { rejectDisclosure } from "./reject-disclosure.js";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createSystemIdGenerator,
  type AuthPort,
  type AuthSessionInfo,
} from "@prood/application";
import type {
  AiExecutionLogListResponse,
  AiGenerationResponse,
  AiProposalListResponse,
  DbDriverKind,
  NoteResponse,
  TaskResponse,
  WorkspaceAiSettingsResponse,
} from "@prood/contracts";
import type {
  NoteId,
  ProjectId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import {
  createAiSecretCipher,
  createOpenAiCompatibleLlmClient,
} from "@prood/integration-llm";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const aiDenialTargets = [
  "workspace_ai_settings", "ai_proposals", "ai_execution_logs", "notes", "note_revisions", "tasks", "automation_rules",
] as const;

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

interface IsolatedDb {
  openClient: () => KyselyBackedDatabaseClient;
}

async function createIsolatedDb(): Promise<IsolatedDb> {
  const dir = mkdtempSync(join(tmpdir(), "prood-26-"));
  const opened: KyselyBackedDatabaseClient[] = [];
  if (targetDb === "sqlite") {
    const filePath = join(dir, "prood.sqlite");
    cleanups.push(async () => {
      for (const c of opened) await c.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });
    return {
      openClient: () => {
        const c = createSqliteDatabase({ filePath });
        opened.push(c);
        return c;
      },
    };
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_26_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, schema);
  cleanups.push(async () => {
    for (const c of opened) await c.close().catch(() => undefined);
    await dropPostgresSchema(url, schema);
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    openClient: () => {
      const c = createPostgresDatabase({ connectionString: url, schema });
      opened.push(c);
      return c;
    },
  };
}

interface CapturedLlmRequest {
  url: string;
  authHeader: string | undefined;
  body: {
    model: string;
    messages: Array<{ role: string; content: string }>;
    response_format?: { type: string };
  };
}

interface MockLlmController {
  baseUrl: string;
  captured: CapturedLlmRequest[];
  mode: "ok" | "503" | "slow" | "invalid_rule";
  nextCostUsd: string;
  nextPromptTokens: number;
  nextCompletionTokens: number;
  beforeReply?: () => Promise<void>;
  customResponse: ((req: CapturedLlmRequest) => string) | null;
}

async function startMockLlmServer(): Promise<MockLlmController> {
  const controller: MockLlmController = {
    baseUrl: "",
    captured: [],
    mode: "ok",
    nextCostUsd: "0.0015",
    nextPromptTokens: 100,
    nextCompletionTokens: 50,
    customResponse: null,
  };

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", async () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const parsed = JSON.parse(raw) as CapturedLlmRequest["body"];
      const entry: CapturedLlmRequest = {
        url: req.url ?? "",
        authHeader: req.headers.authorization,
        body: parsed,
      };
      controller.captured.push(entry);
      await controller.beforeReply?.();

      if (controller.mode === "503") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "gateway unavailable" }));
        return;
      }
      if (controller.mode === "slow") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "too late" } }] }));
        }, 1_500);
        return;
      }

      const content = controller.customResponse
        ? controller.customResponse(entry)
        : controller.mode === "invalid_rule"
          ? JSON.stringify({
              name: "Bad Rule",
              definition: { when: "unknown.event", action: { field: "bad", value: 123 } },
            })
          : "Generated AI content for workspace.";

      res.writeHead(200, {
        "content-type": "application/json",
        "x-litellm-response-cost": controller.nextCostUsd,
      });
      res.end(
        JSON.stringify({
          model: parsed.model,
          choices: [{ message: { content } }],
          usage: {
            prompt_tokens: controller.nextPromptTokens,
            completion_tokens: controller.nextCompletionTokens,
            total_tokens:
              controller.nextPromptTokens + controller.nextCompletionTokens,
          },
        }),
      );
    });
  });

  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address");
  }
  controller.baseUrl = `http://127.0.0.1:${addr.port}`;
  cleanups.push(
    () => new Promise<void>((resolve) => server.close(() => resolve())),
  );
  return controller;
}

function createHeaderAuthPort(
  sessionsByToken: Record<string, AuthSessionInfo>,
): AuthPort {
  return {
    async handler() {
      return new Response("not used", { status: 404 });
    },
    async getSession(headers: Headers) {
      const token = headers.get("x-test-session");
      if (!token) return null;
      return sessionsByToken[token] ?? null;
    },
  };
}

interface TestHarness {
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  ids: ReturnType<typeof createSystemIdGenerator>;
  workspaceId: WorkspaceId;
  otherWorkspaceId: WorkspaceId;
  publicProjectId: ProjectId;
  privateProjectId: ProjectId;
  otherProjectId: ProjectId;
  todoStatusId: StatusId;
  doneStatusId: StatusId;
  privateStatusId: StatusId;
  otherStatusId: StatusId;
  adminId: UserId;
  memberId: UserId;
  viewerId: UserId;
  outsiderId: UserId;
  reqAs: (
    role: "admin" | "member" | "viewer" | "outsider",
    method: string,
    path: string,
    body?: unknown,
  ) => Promise<Response>;
}

async function setupHarness(
  options: {
    now?: Date;
    gateway?: ReturnType<typeof createOpenAiCompatibleLlmClient>;
    includeLlmGateway?: boolean;
    includeCipher?: boolean;
  } = {},
): Promise<TestHarness> {
  const iso = await createIsolatedDb();
  const db = iso.openClient();
  await db.migrate();

  const ids = createSystemIdGenerator();
  const now = options.now ?? new Date("2026-12-06T01:00:00.000Z");
  const nowIso = now.toISOString();

  const workspaceId = ids.next("wks");
  const otherWorkspaceId = ids.next("wks");
  const publicProjectId = ids.next("prj");
  const privateProjectId = ids.next("prj");
  const otherProjectId = ids.next("prj");
  const todoStatusId = ids.next("sts");
  const doneStatusId = ids.next("sts");
  const privateStatusId = ids.next("sts");
  const otherStatusId = ids.next("sts");
  const adminId = ids.next("usr");
  const memberId = ids.next("usr");
  const viewerId = ids.next("usr");
  const outsiderId = ids.next("usr");

  const users = [
    { id: adminId, email: "admin26@example.com", name: "Admin 26", authSub: "auth-admin-26", token: "tok-admin" },
    { id: memberId, email: "member26@example.com", name: "Member 26", authSub: "auth-member-26", token: "tok-member" },
    { id: viewerId, email: "viewer26@example.com", name: "Viewer 26", authSub: "auth-viewer-26", token: "tok-viewer" },
    { id: outsiderId, email: "outsider26@example.com", name: "Outsider 26", authSub: "auth-outsider-26", token: "tok-outsider" },
  ] as const;

  await db.uow.run(async (repos) => {
    for (const u of users) {
      await repos.users.create({
        id: u.id,
        email: u.email,
        displayName: u.name,
        isInstanceAdmin: u.id === adminId,
        createdAt: nowIso,
      });
      await repos.users.linkAuthIdentity({
        authProvider: "better-auth",
        authSubject: u.authSub,
        userId: u.id,
        createdAt: nowIso,
      });
    }

    await repos.workspaces.create({
      id: workspaceId,
      slug: "ai-test-workspace",
      name: "AI Test Workspace",
      createdAt: nowIso,
    });
    await repos.workspaceSettings.upsert({
      workspaceId,
      defaultLocale: "en",
      devProjectsEnabled: false,
      timezone: "Asia/Tokyo",
      updatedAt: nowIso,
    });

    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: adminId,
      role: "admin",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: memberId,
      role: "member",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId,
      userId: viewerId,
      role: "viewer",
      createdAt: nowIso,
    });

    await repos.projects.create({
      id: publicProjectId,
      workspaceId,
      name: "Public Engineering",
      description: "Workspace-visible project",
      kind: "general",
      visibility: "workspace",
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: todoStatusId,
      workspaceId,
      projectId: publicProjectId,
      name: "To Do",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: doneStatusId,
      workspaceId,
      projectId: publicProjectId,
      name: "Done",
      category: "done",
      position: 1,
      createdAt: nowIso,
    });

    await repos.projects.create({
      id: privateProjectId,
      workspaceId,
      name: "Executive Private",
      description: "Private project visible only to admin",
      kind: "general",
      visibility: "private",
      createdAt: nowIso,
    });
    await repos.projects.upsertMembership({
      id: ids.next("mbr"),
      projectId: privateProjectId,
      userId: adminId,
      role: "admin",
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: privateStatusId,
      workspaceId,
      projectId: privateProjectId,
      name: "Private Open",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });

    // Second isolated workspace owned by outsider
    await repos.workspaces.create({
      id: otherWorkspaceId,
      slug: "other-workspace",
      name: "Other Workspace",
      createdAt: nowIso,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId: otherWorkspaceId,
      userId: outsiderId,
      role: "admin",
      createdAt: nowIso,
    });
    await repos.projects.create({
      id: otherProjectId,
      workspaceId: otherWorkspaceId,
      name: "Other Project",
      description: "Other workspace project",
      kind: "general",
      visibility: "workspace",
      createdAt: nowIso,
    });
    await repos.statuses.create({
      id: otherStatusId,
      workspaceId: otherWorkspaceId,
      projectId: otherProjectId,
      name: "Open",
      category: "todo",
      position: 0,
      createdAt: nowIso,
    });
  });

  const sessions: Record<string, AuthSessionInfo> = {};
  for (const u of users) {
    sessions[u.token] = {
      sessionId: `sess_${u.id}`,
      authProvider: "better-auth",
      authSubject: u.authSub,
      email: u.email,
      name: u.name,
      emailVerified: true,
      expiresAt: "2027-01-01T00:00:00.000Z",
    };
  }

  const app = createApp({
    clock: { now: () => now },
    dbHealth: db,
    auth: createHeaderAuthPort(sessions),
    uow: db.uow,
    idGenerator: ids,
    ...(options.includeLlmGateway !== false
      ? {
          llmGateway: options.gateway ?? createOpenAiCompatibleLlmClient({
            allowedHosts: ["127.0.0.1"],
          }),
        }
      : {}),
    ...(options.includeCipher !== false
      ? {
          aiSecretCipher: createAiSecretCipher(
            "contract-test-ai-encryption-secret-32-chars",
          ),
        }
      : {}),
  });

  const tokenMap = {
    admin: "tok-admin",
    member: "tok-member",
    viewer: "tok-viewer",
    outsider: "tok-outsider",
  } as const;

  return {
    db,
    app,
    ids,
    workspaceId,
    otherWorkspaceId,
    publicProjectId,
    privateProjectId,
    otherProjectId,
    todoStatusId,
    doneStatusId,
    privateStatusId,
    otherStatusId,
    adminId,
    memberId,
    viewerId,
    outsiderId,
    reqAs(role, method, path, body) {
      const headers = new Headers({
        "x-test-session": tokenMap[role],
      });
      if (body !== undefined) {
        headers.set("content-type", "application/json");
      }
      return Promise.resolve(
        app.request(path, fixtureWrite(path, {
          method,
          headers,
          ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
        })),
      );
    },
  };
}

describe(`Stage 4 PR 26 AI Gateway contracts [${targetDb}]`, () => {
  it("upgrades cleanly from v29 to v30 and re-runs idempotently", async () => {
    const iso = await createIsolatedDb();
    const db = iso.openClient();

    const atV29 = await db.migrate({ targetVersion: 29 });
    expect(atV29.currentVersion).toBe(29);

    const upgraded = await db.migrate();
    expect(upgraded).toEqual({ appliedVersions: [30, 31, 32, 33, 34, 35, 36, 37, 38, 39, 40, 41, 42, 43, 44, 45, 46, 47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90], currentVersion: 90 });

    const again = await db.migrate();
    expect(again).toEqual({ appliedVersions: [], currentVersion: 90 });
  });

  it("uses the saved model and never substitutes a missing model on refresh", async () => {
    const generated: string[] = [];
    let ids = ["deepseek-v4.1-flash", "glm-5.3", "unknown"];
    const h = await setupHarness({
      gateway: {
        async listCloudModels() {
          return ids;
        },
        async completeChat(req) {
          generated.push(req.cloudProvider + "/" + req.model);
          return {
            content: "OK",
            model: req.model,
            promptTokens: 10,
            completionTokens: 2,
            totalTokens: 12,
            estimatedCostMicros: 3,
          };
        },
      },
    });
    const root = `/api/v1/workspaces/${h.workspaceId}/ai/`;
    const patch = async (payload: object) => {
      const res = await h.reqAs("admin", "PATCH", root + "settings", payload);
      expect(res.status).toBe(200);
      return ((await res.json()) as WorkspaceAiSettingsResponse).settings!;
    };
    const provider = "opencode_go";
    const first = await patch({
      enabled: true,
      cloudKeys: { opencode_go: "test-go-only" },
      cloudRoutes: { worker: provider },
    });
    for (const model of ["unknown", "gpt-6-luna", "kimi-k2.5"]) {
      expect(
        (
          await h.reqAs("admin", "PATCH", root + "settings", {
            expectedUpdatedAt: first.updatedAt,
            selectCloudModel: { provider, model },
          })
        ).status,
      ).toBe(400);
    }
    const second = await patch({
      expectedUpdatedAt: first.updatedAt,
      selectCloudModel: { provider, model: "glm-5.3" },
    });
    const probe = (expectedUpdatedAt: string | null) =>
      h.reqAs("admin", "POST", root + "connection-test", { provider, expectedUpdatedAt });
    expect((await probe(second.updatedAt)).status).toBe(200);
    ids = ["unpriced-model"];
    const third = await patch({ expectedUpdatedAt: second.updatedAt, refreshProvider: provider });
    expect(third.cloud?.catalogs?.opencode_go?.selected).toBeNull();
    expect((await probe(third.updatedAt)).status).toBe(503);
    expect(generated).toEqual(["opencode_go/glm-5.3"]);
  });

  it("checks catalogs before saving and preserves the previous key on failure", async () => {
    const calls: string[] = [];
    const h = await setupHarness({
      gateway: {
        async completeChat() {
          throw Error("must not generate");
        },
        async listCloudModels(_, key) {
          calls.push(key);
          return key === "accepted-key" ? ["gpt-6-luna", "other-model"] : ["other-model"];
        },
      },
    });
    const path = `/api/v1/workspaces/${h.workspaceId}/ai/settings`;
    const cloudKeys = { openai: "accepted-key" };
    expect((await h.reqAs("member", "PATCH", path, { cloudKeys })).status).toBe(403);
    expect(calls).toHaveLength(0);
    const first = await h.reqAs("admin", "PATCH", path, { cloudKeys });
    expect(first.status).toBe(200);
    const data = (await first.json()) as WorkspaceAiSettingsResponse;
    expect(data.settings?.cloud?.catalogs?.openai?.count).toBe(2);
    const expectedUpdatedAt = data.settings?.updatedAt;
    expect(
      (await h.reqAs("admin", "PATCH", path, { expectedUpdatedAt, cloudKeys: { openai: "wrong-key" } }))
        .status,
    ).toBe(400);
    expect(
      (await h.reqAs("admin", "PATCH", path, { expectedUpdatedAt, refreshProvider: "openai" })).status,
    ).toBe(200);
    expect(
      (await h.reqAs("admin", "PATCH", path, { expectedUpdatedAt, refreshProvider: "openai" })).status,
    ).toBe(409);
    expect(calls).toEqual(["accepted-key", "wrong-key", "accepted-key"]);
  });

  it("tests saved cloud connections with admin rights, current version and shared usage", async () => {
    const calls:string[]=[];
    const h=await setupHarness({gateway:{async listCloudModels(){return ["gpt-6-luna","deepseek-v4.1-flash"];},async completeChat(req){
      calls.push(req.apiKey ?? "");
      return {content:"private output",model:req.model,promptTokens:10,completionTokens:1,totalTokens:11,estimatedCostMicros:4};
    }}});
    const root=`/api/v1/workspaces/${h.workspaceId}/ai/`;
    const saved=await h.reqAs("admin","PATCH",root+"settings",{enabled:true,
      cloudKeys:{openai:"test-key-one",opencode:"test-key-two"},cloudRoutes:{task_summary:"openai"}});
    expect(saved.status).toBe(200);
    const data=await saved.json() as WorkspaceAiSettingsResponse;
    expect(data.availability.configuredPurposes).toEqual(["task_summary"]);
    const body={expectedUpdatedAt:data.settings?.updatedAt,provider:"openai"};
    const path=root+"connection-test";
    const verifyDeniedConnectionTestPost = await guardRejectedWrite(h.db, aiDenialTargets, {
      workspace_id: h.workspaceId, event_type: "ai.connection.test.denied", channel: "web",
      actor_user_id: h.memberId, target_id: h.workspaceId, reason_code: "FORBIDDEN",
    }, "ai.connection.test");
    expect((await h.reqAs("member","POST",path,body)).status).toBe(403);
    await verifyDeniedConnectionTestPost();
    expect((await h.reqAs("admin","POST",path,{...body,expectedUpdatedAt:"old"})).status).toBe(409);
    for(const provider of ["openai","opencode"]){
      const response=await h.reqAs("admin","POST",path,{...body,provider});
      expect(response.status).toBe(200);
      expect(await response.text()).not.toContain("private output");
    }
    expect(calls).toEqual(["test-key-one","test-key-two"]);
    expect((await h.db.uow.run(r=>r.ai.getUsageTotalsSince(h.workspaceId,"2000-01-01T00:00:00.000Z"))).totalTokens).toBe(22);
  });

  it("enforces admin-only AI settings, encrypts API keys at rest, and never leaks secrets", async () => {
    const h = await setupHarness({gateway:{...createOpenAiCompatibleLlmClient({allowedHosts:["127.0.0.1"]}),
      async listCloudModels(){return ["gpt-6-luna","deepseek-v4.1-flash"];}}});
    const secretKey = "sk-litellm-prod-secret-7788";

    // Member cannot PATCH settings (403), outsider gets 404
    const verifySettings = await guardRejectedWrite(h.db, ["workspace_ai_settings"], {
      workspace_id: h.workspaceId, event_type: "ai.settings.update.denied", channel: "web",
      actor_user_id: h.memberId, target_id: h.workspaceId, reason_code: "FORBIDDEN",
    });
    const memberPatch = await h.reqAs(
      "member",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { enabled: true, baseUrl: "http://127.0.0.1:4000" },
    );
    expect(memberPatch.status).toBe(403);
    await verifySettings();
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "ai.settings.update.denied" && e.actorUserId === h.memberId))
      .toEqual([expect.objectContaining({ targetId: h.workspaceId, outcome: "denied", reasonCode: "FORBIDDEN" })]);

    const outsiderGet = await h.reqAs(
      "outsider",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
    );
    expect(outsiderGet.status).toBe(404);

    // Admin configures gateway + API key + models + caps
    const adminPatch = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "litellm",
        baseUrl: "http://127.0.0.1:4000/",
        apiKey: secretKey,
        cloudKeys: { openai: "test-cloud-1234", opencode: "test-cloud-5678" },
        cloudRoutes: { worker: "opencode" },
        models: {
          task_summary: "gpt-4o-mini",
          note_draft: "gpt-4o-mini",
          search_assist: "gpt-4o-mini",
          automation_rule_draft: "gpt-4o-mini",
        },
        monthlyBudgetMicros: 5_000_000,
        monthlyTokenLimit: 100_000,
        timeoutMs: 15_000,
      },
    );
    expect(adminPatch.status).toBe(200);
    expect((await h.db.uow.run(r => r.outbox.listAll())).filter(e =>
      e.eventType === "ai.settings.updated" && e.targetId === h.workspaceId))
      .toEqual([expect.objectContaining({ actorUserId: h.adminId, outcome: "succeeded" })]);
    const adminJson = (await adminPatch.json()) as WorkspaceAiSettingsResponse;
    expect(adminJson.settings?.cloud?.last4).toEqual({openai:"1234",opencode:"5678"});
    expect(JSON.stringify(adminJson)).not.toContain("test-cloud");
    expect(adminJson.isAdminView).toBe(true);
    expect(adminJson.settings?.baseUrl).toBe("http://127.0.0.1:4000");
    expect(adminJson.settings?.hasApiKey).toBe(true);
    expect(adminJson.settings?.apiKeyLast4).toBe("7788");
    expect(JSON.stringify(adminJson)).not.toContain(secretKey);

    // Inspect persisted row directly: ciphertext is stored, NEVER plaintext
    const stored = await h.db.uow.run((repos) =>
      repos.ai.findSettings(h.workspaceId),
    );
    expect(JSON.stringify(stored)).not.toContain("test-cloud");
    expect(stored?.cloud?.keys.openai?.encrypted).toMatch(/^v2:/);
    expect((await h.reqAs("admin","PATCH",`/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {expectedUpdatedAt:stored?.updatedAt, cloudKeys:{opencode:null}})).status).toBe(400);
    expect(stored?.apiKeyEncrypted).toBeTruthy();
    expect(stored?.apiKeyEncrypted?.startsWith("v2:")).toBe(true);
    expect(stored?.apiKeyEncrypted).not.toContain(secretKey);

    // Member GET sees availability only (no baseUrl, no apiKeyLast4, no settings)
    const memberGet = await h.reqAs(
      "member",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
    );
    expect(memberGet.status).toBe(200);
    const memberJson = (await memberGet.json()) as WorkspaceAiSettingsResponse;
    expect(memberJson.isAdminView).toBe(false);
    expect(memberJson.settings).toBeUndefined();
    expect(memberJson.usage).toBeUndefined();
    expect(memberJson.availability.enabled).toBe(true);
    expect(memberJson.availability.configuredPurposes).toHaveLength(4);
    expect(JSON.stringify(memberJson)).not.toContain("127.0.0.1:4000");
    expect(JSON.stringify(memberJson)).not.toContain("7788");

    // Outbox events never contain the API key or ciphertext
    const outbox = await h.db.uow.run((repos) =>
      repos.outbox.listByWorkspace(h.workspaceId),
    );
    expect(JSON.stringify(outbox)).not.toContain(secretKey);
    expect(JSON.stringify(outbox)).not.toContain(stored!.apiKeyEncrypted!);

    // Clear API key
    const cleared = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { expectedUpdatedAt: (await h.db.uow.run(r => r.ai.findSettings(h.workspaceId)))?.updatedAt ?? null, clearApiKey: true },
    );
    expect(cleared.status).toBe(200);
    const clearedJson = (await cleared.json()) as WorkspaceAiSettingsResponse;
    expect(clearedJson.settings?.hasApiKey).toBe(false);
    expect(clearedJson.settings?.apiKeyLast4).toBeNull();
  });

  async function configuredMockAi() {
    const h = await setupHarness();
    const mockLlm = await startMockLlmServer();
    const secretKey = "sk-litellm-e2e-4321";

    // Configure workspace AI settings pointing to our local OpenAI-compatible mock server
    const cfgRes = await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { expectedUpdatedAt: (await h.db.uow.run(r => r.ai.findSettings(h.workspaceId)))?.updatedAt ?? null,
        enabled: true,
        providerKind: "litellm",
        baseUrl: mockLlm.baseUrl,
        apiKey: secretKey,
        models: {
          task_summary: "gpt-4o-mini",
          note_draft: "llama3.2",
          search_assist: "gpt-4o-mini",
          automation_rule_draft: "gpt-4o-mini",
        },
        monthlyBudgetMicros: 10_000_000,
        monthlyTokenLimit: 500_000,
        timeoutMs: 10_000,
      },
    );
    expect(cfgRes.status).toBe(200);

    return { h, mockLlm, secretKey };
  }

  it.each([false, true])("discards late AI output after permanent purge (saveAsNewNote=%s)", async (saveAsNewNote) => {
    const { h, mockLlm } = await configuredMockAi();
    const task = await h.reqAs("admin", "POST", `/api/v1/projects/${h.publicProjectId}/tasks`,
      { title: "Late summary", statusId: h.todoStatusId });
    expect(task.status).toBe(201);
    const taskId = ((await task.json()) as TaskResponse).task.id;
    let release!: () => void;
    const reply = new Promise<void>(resolve => { release = resolve; });
    const captured = new Promise<void>(resolve => {
      mockLlm.beforeReply = () => { resolve(); return reply; };
    });
    const pending = h.reqAs("admin", "POST", `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`, { taskId, saveAsNewNote });
    try {
      await Promise.race([captured, pending.then(res => { throw new Error("Unexpected response " + res.status); })]);
      expect((await h.reqAs("admin", "DELETE", `/api/v1/tasks/${taskId}?expectedVersion=1`)).status).toBe(200);
      expect((await h.reqAs("admin", "DELETE",
        `/api/v1/workspaces/${h.workspaceId}/trash/task/${taskId}`)).status).toBe(200);
    } finally {
      release();
    }
    expect((await pending).status).toBe(404);
    expect(await h.db.kysely.selectFrom("notes").select("id")
      .where("title", "=", "Summary: Late summary").execute()).toEqual([]);
    expect(await h.db.kysely.selectFrom("ai_proposals").select("id")
      .where("source_id", "=", taskId).execute()).toEqual([]);
  });

  it("executes all 4 AI capabilities non-destructively (separate Nobita notes, uncommitted rule drafts, Retraced audit)", async () => {
    const { h, mockLlm, secretKey } = await configuredMockAi();
    // Seed an authorized task + comment + authorized note
    const taskRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/projects/${h.publicProjectId}/tasks`,
      {
        title: "Launch Q1 Billing Migration",
        description: "Migrate invoices to Stripe v2 without downtime.",
        statusId: h.todoStatusId,
      },
    );
    expect(taskRes.status).toBe(201);
    const createdTask = ((await taskRes.json()) as TaskResponse).task;

    const commentRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/tasks/${createdTask.id}/comments`,
      { body: "Staging dry-run passed with zero errors." },
    );
    expect(commentRes.status).toBe(201);

    const sourceNoteRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/notes`,
      {
        projectId: h.publicProjectId,
        title: "Existing Runbook",
      },
    );
    expect(sourceNoteRes.status).toBe(201);
    const sourceNote = ((await sourceNoteRes.json()) as NoteResponse).note;

    const restore = await rejectDisclosure(h.db);
    try {
      const blocked = await h.reqAs("member", "POST",
        `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`, { taskId: createdTask.id });
      expect(blocked.status).toBe(503);
      expect(mockLlm.captured).toHaveLength(0);
    } finally { await restore(); }

    // 1) Task summary -> creates SEPARATE new Nobita note, leaves source task untouched!
    mockLlm.customResponse = () =>
      "Billing migration is on track.\nNext step: schedule production cutover.";
    const summaryRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: createdTask.id, saveAsNewNote: true },
    );
    expect(summaryRes.status).toBe(201);
    const summaryData = (await summaryRes.json()) as AiGenerationResponse;
    expect(summaryData.createdNote?.id).toMatch(/^not_/);
    expect(summaryData.createdNote?.id).not.toBe(sourceNote.id);
    expect(summaryData.proposal.status).toBe("saved_as_note");
    expect(summaryData.proposal.savedNoteId).toBe(summaryData.createdNote?.id);
    expect(summaryData.execution.outcome).toBe("succeeded");
    expect(summaryData.execution.totalTokens).toBe(150);
    const executionEvents = (await h.db.uow.run(r => r.outbox.listAll()))
      .filter(e => e.payload.executionId === summaryData.execution.id && e.outcome === "succeeded");
    for (const eventType of ["ai.execution.completed", "ai.execution.dispatch_authorized"]) {
      expect(executionEvents.filter(e => e.eventType === eventType), eventType)
        .toEqual([expect.objectContaining({ actorUserId: h.memberId })]);
    }
    expect(summaryData.execution.estimatedCostMicros).toBe(1_500);
    expect(mockLlm.captured[0]?.authHeader).toBe(`Bearer ${secretKey}`);

    // Verify new Nobita note exists & source task is completely untouched
    const fetchedSummaryNote = await h.reqAs(
      "member",
      "GET",
      `/api/v1/notes/${summaryData.createdNote!.id}`,
    );
    expect(fetchedSummaryNote.status).toBe(200);
    const summaryNoteBody = (await fetchedSummaryNote.json()) as NoteResponse;
    expect(summaryNoteBody.note.docJson).toContain("Billing migration is on track.");

    const taskAfter = await h.db.uow.run((repos) =>
      repos.tasks.findById(createdTask.id),
    );
    expect(taskAfter?.title).toBe(createdTask.title);
    expect(taskAfter?.description).toBe(createdTask.description);
    expect(taskAfter?.version).toBe(createdTask.version);

    // 2) Note draft -> creates SEPARATE new Nobita note, leaves source note untouched!
    mockLlm.customResponse = () =>
      "Cutover Checklist\n1. Freeze schema changes.\n2. Verify webhook signatures.";
    const draftRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/note-draft`,
      {
        projectId: h.publicProjectId,
        title: "Cutover Checklist Draft",
        prompt: "Draft a cutover checklist based on the billing task and runbook.",
        sourceTaskIds: [createdTask.id],
        sourceNoteIds: [sourceNote.id],
        saveAsNewNote: true,
      },
    );
    expect(draftRes.status).toBe(201);
    const draftData = (await draftRes.json()) as AiGenerationResponse;
    expect(draftData.createdNote?.id).toMatch(/^not_/);
    expect(draftData.createdNote?.id).not.toBe(sourceNote.id);
    expect(draftData.createdNote?.title).toBe("Cutover Checklist Draft");

    const sourceNoteAfter = await h.db.uow.run((repos) =>
      repos.notes.findById(sourceNote.id),
    );
    expect(sourceNoteAfter?.version).toBe(sourceNote.version);
    expect(sourceNoteAfter?.docJson).toBe(sourceNote.docJson);

    // 3) Search assist -> returns uncommitted proposal with authorized citations
    mockLlm.customResponse = () =>
      `Based on ${createdTask.id}, staging dry-run passed.`;
    const searchAssistRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "Billing Migration" },
    );
    expect(searchAssistRes.status).toBe(201);
    const searchData = (await searchAssistRes.json()) as AiGenerationResponse;
    expect(searchData.createdNote).toBeUndefined();
    expect(searchData.proposal.status).toBe("pending");
    expect(searchData.proposal.savedNoteId).toBeNull();

    // 4) Automation rule draft -> validated against parseRule + Draflow compiler, NEVER writes automation_rules!
    // Non-manager member gets 403
    const verifyDeniedAutomationRuleDraftPost = await guardRejectedWrite(h.db, aiDenialTargets, {
      workspace_id: h.workspaceId, event_type: "ai.automation_rule.draft.denied", channel: "web",
      actor_user_id: h.memberId, target_id: h.workspaceId, reason_code: "FORBIDDEN",
    }, "ai.automation_rule.draft");
    const memberRuleRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/automation-rule-draft`,
      {
        projectId: h.publicProjectId,
        prompt: "When a task moves to Done, leave a comment.",
      },
    );
    expect(memberRuleRes.status).toBe(403);
    await verifyDeniedAutomationRuleDraftPost();

    // Admin gets validated uncommitted draft
    mockLlm.customResponse = () =>
      JSON.stringify({
        name: "Auto-comment on Done",
        definition: {
          when: "status.changed",
          from: h.todoStatusId,
          to: h.doneStatusId,
          action: { field: "statusId", value: h.doneStatusId },
          extraActions: [
            { type: "add_comment", body: "Completed — ready for release review." },
          ],
        },
      });
    const ruleDraftRes = await h.reqAs(
      "admin",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/automation-rule-draft`,
      {
        projectId: h.publicProjectId,
        prompt: "When a task moves from To Do to Done, add a release review comment.",
      },
    );
    expect(ruleDraftRes.status).toBe(201);
    const ruleDraftData = (await ruleDraftRes.json()) as AiGenerationResponse;
    expect(ruleDraftData.proposal.status).toBe("pending");
    expect(ruleDraftData.proposal.content.committed).toBe(false);
    expect(ruleDraftData.proposal.content.workflowPreview).toBeDefined();
    const generated = [summaryData, draftData, searchData, ruleDraftData];
    expect(new Set(generated.map(r => r.proposal.id)).size).toBe(4);
    expect(new Set(generated.map(r => r.execution.id)).size).toBe(4);
    expect(summaryData.createdNote?.id).not.toBe(draftData.createdNote?.id);
    expect(ruleDraftData.createdNote).toBeUndefined();
    expect(ruleDraftData.proposal.savedNoteId).toBeNull();

    // Invalid LLM rule JSON is rejected with 422 and logged as failed
    mockLlm.customResponse = null;
    mockLlm.mode = "invalid_rule";
    const invalidRuleRes = await h.reqAs(
      "admin",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/automation-rule-draft`,
      {
        projectId: h.publicProjectId,
        prompt: "Do something unsupported",
      },
    );
    expect(invalidRuleRes.status).toBe(422);
    mockLlm.mode = "ok";

    // Automation rules table MUST remain completely untouched!
    const activeRules = await h.db.uow.run((repos) =>
      repos.automation.rules(h.publicProjectId),
    );
    expect(activeRules).toHaveLength(0);

    // Proposals & executions listing + Retraced audit verification
    const proposalsRes = await h.reqAs(
      "member",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/proposals`,
    );
    expect(proposalsRes.status).toBe(200);
    const proposalsJson = (await proposalsRes.json()) as AiProposalListResponse;
    expect(proposalsJson.proposals).toHaveLength(3);

    const adminExecsRes = await h.reqAs(
      "admin",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/executions`,
    );
    expect(adminExecsRes.status).toBe(200);
    const adminExecsJson = (await adminExecsRes.json()) as AiExecutionLogListResponse;
    expect(adminExecsJson.executions.length).toBeGreaterThanOrEqual(5);

    const outbox = await h.db.uow.run((repos) =>
      repos.outbox.listByWorkspace(h.workspaceId),
    );
    const dispatches = await h.db.kysely.selectFrom("outbox_events").selectAll()
      .where("event_type", "=", "ai.execution.dispatch_authorized").execute();
    expect(dispatches).toHaveLength(mockLlm.captured.length);
    expect(dispatches.map(row => JSON.parse(row.payload_json))).toContainEqual(expect.objectContaining({
      purpose: "task_summary", requestedModel: "gpt-4o-mini", destinationOrigin: new URL(mockLlm.baseUrl).origin,
    }));
    expect(JSON.stringify(dispatches)).not.toContain(secretKey);
    const aiCompletedEvents = outbox.filter(
      (evt) => evt.eventType === "ai.execution.completed",
    );
    expect(aiCompletedEvents).toHaveLength(4);
    const mapped = mapOutboxEventToRetraced(aiCompletedEvents[0]!);
    expect(mapped.fields["ai.executionId"]).toMatch(/^air_/);
    expect(mapped.fields["ai.purpose"]).toBe("task_summary");
    expect(mapped.fields["ai.model"]).toBe("gpt-4o-mini");
    expect(mapped.fields["ai.resultNoteId"]).toBe(summaryData.createdNote!.id);
  });

  it("guarantees zero unauthorized prompt leakage (private project, deleted items, cross-workspace, attachments) and viewer write guard", async () => {
    const h = await setupHarness();
    const mockLlm = await startMockLlmServer();

    await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: mockLlm.baseUrl,
        models: {
          task_summary: "local-qwen",
          note_draft: "local-qwen",
          search_assist: "local-qwen",
          automation_rule_draft: "local-qwen",
        },
      },
    );

    const nowIso = "2026-12-06T01:00:00.000Z";
    const publicTaskId = h.ids.next("tsk") as TaskPublicId;
    const privateTaskId = h.ids.next("tsk") as TaskPublicId;
    const deletedTaskId = h.ids.next("tsk") as TaskPublicId;
    const otherWsTaskId = h.ids.next("tsk") as TaskPublicId;
    const privateNoteId = h.ids.next("not") as NoteId;
    const deletedNoteId = h.ids.next("not") as NoteId;
    const otherWsNoteId = h.ids.next("not") as NoteId;

    await h.db.uow.run(async (repos) => {
      // Authorized task in public project + attachment that must NEVER enter prompt
      await repos.tasks.create({
        id: publicTaskId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        parentTaskId: null,
        statusId: h.todoStatusId,
        title: "Public Searchable Task SENTINEL_XYZ",
        description: "Authorized public context",
        assigneeId: h.memberId,
        createdBy: h.memberId,
        dueOn: null,
        position: 0,
        sortOrder: "a0",
        createdAt: nowIso,
      });
      const attId = h.ids.next("att");
      await repos.attachments.createUploading({
        id: attId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        ownerType: "task",
        ownerId: publicTaskId,
        uploadedBy: h.memberId,
        filename: "ATTACHMENT_FILENAME_SENTINEL_XYZ.pdf",
        declaredMime: "application/pdf",
        verifiedMime: "application/pdf",
        sizeBytes: 1024,
        sha256: "0".repeat(64),
        storageKey: "test/secret-attachment",
        isInlineImage: false,
        idempotencyActorId: null,
        idempotencyKey: null,
        createdAt: nowIso,
      });
      await repos.attachments.markReadyFromUploading(attId, nowIso);

      // Private project task & note (member is NOT a member of privateProjectId)
      await repos.tasks.create({
        id: privateTaskId,
        workspaceId: h.workspaceId,
        projectId: h.privateProjectId,
        parentTaskId: null,
        statusId: h.privateStatusId,
        title: "PRIVATE_PROJECT_SENTINEL_XYZ",
        description: "Top secret executive plan PRIVATE_PROJECT_SENTINEL_XYZ",
        assigneeId: h.adminId,
        createdBy: h.adminId,
        dueOn: null,
        position: 0,
        sortOrder: "a0",
        createdAt: nowIso,
      });
      await repos.notes.create({
        id: privateNoteId,
        workspaceId: h.workspaceId,
        projectId: h.privateProjectId,
        title: "PRIVATE_NOTE_SENTINEL_XYZ",
        icon: null,
        docJson: JSON.stringify({
          version: 1,
          id: "doc_priv",
          title: "PRIVATE_NOTE_SENTINEL_XYZ",
          blocks: [],
        }),
        searchText: "PRIVATE_NOTE_SENTINEL_XYZ secret body",
        createdBy: h.adminId,
        createdAt: nowIso,
      });

      // Soft-deleted task & note in public project
      await repos.tasks.create({
        id: deletedTaskId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        parentTaskId: null,
        statusId: h.todoStatusId,
        title: "DELETED_TASK_SENTINEL_XYZ",
        description: "Should never appear DELETED_TASK_SENTINEL_XYZ",
        assigneeId: null,
        createdBy: h.adminId,
        dueOn: null,
        position: 1,
        sortOrder: "a1",
        createdAt: nowIso,
      });
      await repos.tasks.softDeleteSubtree(
        [deletedTaskId],
        "batch_del_1",
        nowIso,
      );

      await repos.notes.create({
        id: deletedNoteId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        title: "DELETED_NOTE_SENTINEL_XYZ",
        icon: null,
        docJson: JSON.stringify({
          version: 1,
          id: "doc_del",
          title: "DELETED_NOTE_SENTINEL_XYZ",
          blocks: [],
        }),
        searchText: "DELETED_NOTE_SENTINEL_XYZ deleted content",
        createdBy: h.adminId,
        createdAt: nowIso,
      });
      await repos.notes.softDelete({
        id: deletedNoteId,
        expectedVersion: 1,
        updatedBy: h.adminId,
        deletedAt: nowIso,
      });

      // Other workspace task & note
      await repos.tasks.create({
        id: otherWsTaskId,
        workspaceId: h.otherWorkspaceId,
        projectId: h.otherProjectId,
        parentTaskId: null,
        statusId: h.otherStatusId,
        title: "OTHER_WORKSPACE_SENTINEL_XYZ",
        description: "Other tenant secret OTHER_WORKSPACE_SENTINEL_XYZ",
        assigneeId: null,
        createdBy: h.outsiderId,
        dueOn: null,
        position: 0,
        sortOrder: "a0",
        createdAt: nowIso,
      });
      await repos.notes.create({
        id: otherWsNoteId,
        workspaceId: h.otherWorkspaceId,
        projectId: h.otherProjectId,
        title: "OTHER_WORKSPACE_NOTE_SENTINEL_XYZ",
        icon: null,
        docJson: JSON.stringify({
          version: 1,
          id: "doc_other",
          title: "OTHER_WORKSPACE_NOTE_SENTINEL_XYZ",
          blocks: [],
        }),
        searchText: "OTHER_WORKSPACE_NOTE_SENTINEL_XYZ tenant secret",
        createdBy: h.outsiderId,
        createdAt: nowIso,
      });
    });

    // Unauthorized direct calls MUST fail 404 BEFORE calling LLM!
    for (const badTaskId of [privateTaskId, deletedTaskId, otherWsTaskId]) {
      const res = await h.reqAs(
        "member",
        "POST",
        `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
        { taskId: badTaskId, saveAsNewNote: false },
      );
      expect(res.status).toBe(404);
    }

    for (const badPayload of [
      { prompt: "draft", sourceTaskIds: [privateTaskId], saveAsNewNote: false },
      { prompt: "draft", sourceTaskIds: [deletedTaskId], saveAsNewNote: false },
      { prompt: "draft", sourceTaskIds: [otherWsTaskId], saveAsNewNote: false },
      { prompt: "draft", sourceNoteIds: [privateNoteId], saveAsNewNote: false },
      { prompt: "draft", sourceNoteIds: [deletedNoteId], saveAsNewNote: false },
      { prompt: "draft", sourceNoteIds: [otherWsNoteId], saveAsNewNote: false },
    ]) {
      const verifyDeniedNoteDraftPost = await guardRejectedWrite(h.db, aiDenialTargets, {
        workspace_id: h.workspaceId, event_type: "ai.note.draft.denied", channel: "web",
        actor_user_id: h.memberId, target_id: h.workspaceId, reason_code: "FORBIDDEN",
      }, "ai.note.draft");
      const res = await h.reqAs(
        "member",
        "POST",
        `/api/v1/workspaces/${h.workspaceId}/ai/note-draft`,
        badPayload,
      );
      expect(res.status).toBe(404);
      await verifyDeniedNoteDraftPost();
    }

    // Viewer with saveAsNewNote=true MUST fail 403 BEFORE calling LLM!
    const verifyDeniedTaskSummaryPost = await guardRejectedWrite(h.db, aiDenialTargets, {
      workspace_id: h.workspaceId, event_type: "ai.task_summary.save.denied", channel: "web",
      actor_user_id: h.viewerId, target_id: h.workspaceId, reason_code: "FORBIDDEN",
    }, "ai.task_summary.save");
    const viewerWriteRes = await h.reqAs(
      "viewer",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: publicTaskId, saveAsNewNote: true },
    );
    expect(viewerWriteRes.status).toBe(403);
    await verifyDeniedTaskSummaryPost();
    expect(mockLlm.captured).toHaveLength(0);

    // Viewer with saveAsNewNote=false succeeds as read-only proposal without leaking attachment!
    const viewerReadOnlyRes = await h.reqAs(
      "viewer",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: publicTaskId, saveAsNewNote: false },
    );
    expect(viewerReadOnlyRes.status).toBe(201);
    expect(mockLlm.captured).toHaveLength(1);
    expect(JSON.stringify(mockLlm.captured[0])).not.toContain(
      "ATTACHMENT_FILENAME_SENTINEL_XYZ",
    );

    // Search assist querying SENTINEL_XYZ must ONLY send authorized items to LLM!
    const searchRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "SENTINEL_XYZ" },
    );
    expect(searchRes.status).toBe(201);
    const searchPromptDump = JSON.stringify(mockLlm.captured[1]);
    expect(searchPromptDump).toContain("Public Searchable Task SENTINEL_XYZ");
    expect(searchPromptDump).not.toContain("PRIVATE_PROJECT_SENTINEL_XYZ");
    expect(searchPromptDump).not.toContain("PRIVATE_NOTE_SENTINEL_XYZ");
    expect(searchPromptDump).not.toContain("DELETED_TASK_SENTINEL_XYZ");
    expect(searchPromptDump).not.toContain("DELETED_NOTE_SENTINEL_XYZ");
    expect(searchPromptDump).not.toContain("OTHER_WORKSPACE_SENTINEL_XYZ");
    expect(searchPromptDump).not.toContain("OTHER_WORKSPACE_NOTE_SENTINEL_XYZ");
    expect(searchPromptDump).not.toContain("ATTACHMENT_FILENAME_SENTINEL_XYZ");
  });

  it("isolates AI faults (unconfigured, 503 down, timeout, budget/token caps) without affecting normal Prood APIs", async () => {
    const h = await setupHarness();
    const mockLlm = await startMockLlmServer();

    async function assertCoreProodHealthy(): Promise<TaskPublicId> {
      const tRes = await h.reqAs(
        "member",
        "POST",
        `/api/v1/projects/${h.publicProjectId}/tasks`,
        {
          title: `Core task ${Math.random().toString(36).slice(2, 7)}`,
          statusId: h.todoStatusId,
        },
      );
      expect(tRes.status).toBe(201);
      const t = ((await tRes.json()) as TaskResponse).task;

      const sRes = await h.reqAs(
        "member",
        "GET",
        `/api/v1/workspaces/${h.workspaceId}/search?q=Core`,
      );
      expect(sRes.status).toBe(200);

      const nRes = await h.reqAs(
        "member",
        "POST",
        `/api/v1/workspaces/${h.workspaceId}/notes`,
        { projectId: h.publicProjectId, title: "Core Note" },
      );
      expect(nRes.status).toBe(201);
      return t.id;
    }

    // 1) AI unconfigured -> 503, core Prood works 100%
    const taskId = await assertCoreProodHealthy();
    const unconfiguredRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId, saveAsNewNote: false },
    );
    expect(unconfiguredRes.status).toBe(503);
    await assertCoreProodHealthy();

    // Configure AI with small timeout + monthly budget/token caps
    await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "openai_compatible",
        baseUrl: mockLlm.baseUrl,
        models: {
          task_summary: "local-model",
          search_assist: "local-model",
        },
        monthlyBudgetMicros: 2_000, // $0.002
        monthlyTokenLimit: 500,
        timeoutMs: 1_000,
      },
    );

    // 2) Upstream 503 -> 503 + failed execution log, core Prood unaffected
    mockLlm.mode = "503";
    const downRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId, saveAsNewNote: false },
    );
    expect(downRes.status).toBe(503);
    await assertCoreProodHealthy();

    // 3) Upstream timeout -> 503 + timeout execution log, core Prood unaffected
    mockLlm.mode = "slow";
    const timeoutRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId, saveAsNewNote: false },
    );
    expect(timeoutRes.status).toBe(503);
    await assertCoreProodHealthy();

    // 4) Spend budget via one successful call ($0.0025 > $0.002 cap), then next call MUST return 429 BUDGET_EXCEEDED without calling LLM!
    mockLlm.mode = "ok";
    mockLlm.nextCostUsd = "0.0025";
    mockLlm.nextPromptTokens = 100;
    mockLlm.nextCompletionTokens = 50;
    const firstOk = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "Core" },
    );
    expect(firstOk.status).toBe(201);

    const capturedBeforeCap = mockLlm.captured.length;
    const verifyBudget = await guardRejectedWrite(h.db, ["workspace_ai_settings", "ai_proposals"], {
      workspace_id: h.workspaceId, event_type: "ai.execution.denied", channel: "web",
      actor_user_id: h.memberId, target_id: h.workspaceId, reason_code: "BUDGET_EXCEEDED",
    });
    const cappedRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "Core" },
    );
    expect(cappedRes.status).toBe(429);
    await verifyBudget();
    const cappedBody = (await cappedRes.json()) as { error: { code: string } };
    expect(cappedBody.error.code).toBe("BUDGET_EXCEEDED");
    expect(mockLlm.captured.length).toBe(capturedBeforeCap); // LLM was NOT called!

    // Core Prood continues working 100% normally even when AI budget is exhausted!
    await assertCoreProodHealthy();

    // Verify execution logs & Retraced denied event for budget_exceeded
    const execs = await h.db.uow.run((repos) =>
      repos.ai.listExecutionLogs({ workspaceId: h.workspaceId }),
    );
    const outcomes = execs.map((e) => e.outcome);
    expect(outcomes).toContain("failed");
    expect(outcomes).toContain("timeout");
    expect(outcomes).toContain("succeeded");
    expect(outcomes).toContain("budget_exceeded");

    const outbox = await h.db.uow.run((repos) =>
      repos.outbox.listByWorkspace(h.workspaceId),
    );
    const deniedEvt = outbox.find((e) => e.eventType === "ai.execution.denied");
    expect(deniedEvt).toBeDefined();
    const mappedDenied = mapOutboxEventToRetraced(deniedEvt!);
    expect(mappedDenied.is_failure).toBe(true);
    expect(mappedDenied.fields.prood_reason_code).toBe("BUDGET_EXCEEDED");

    // 5) Charged failed executions (e.g. invalid automation rule draft 422) MUST also count toward monthly usage caps!
    await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { expectedUpdatedAt: (await h.db.uow.run(r => r.ai.findSettings(h.workspaceId)))?.updatedAt ?? null,
        models: {
          task_summary: "local-model",
          search_assist: "local-model",
          automation_rule_draft: "local-model",
        },
        monthlyBudgetMicros: 5_000, // already spent 2,500; 2,500 remaining
        monthlyTokenLimit: 500, // already spent 150; 350 remaining
      },
    );
    mockLlm.mode = "invalid_rule";
    mockLlm.nextCostUsd = "0.0030"; // 3,000 micros -> pushes total to 5,500 >= 5,000 cap
    mockLlm.nextPromptTokens = 100;
    mockLlm.nextCompletionTokens = 50;
    const failedDraftRes = await h.reqAs(
      "admin",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/automation-rule-draft`,
      { projectId: h.publicProjectId, prompt: "Invalid rule" },
    );
    expect(failedDraftRes.status).toBe(422);

    // Admin usage totals MUST include the charged failed draft
    const settingsAfterFailed = await h.reqAs(
      "admin",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
    );
    expect(settingsAfterFailed.status).toBe(200);
    const settingsAfterJson =
      (await settingsAfterFailed.json()) as WorkspaceAiSettingsResponse;
    expect(settingsAfterJson.usage?.estimatedCostMicros).toBe(5_500);
    expect(settingsAfterJson.usage?.totalTokens).toBe(300);

    // Next call MUST be blocked with 429 BUDGET_EXCEEDED without calling LLM
    mockLlm.mode = "ok";
    const capturedAfterFailed = mockLlm.captured.length;
    const blockedAfterFailed = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "Core" },
    );
    expect(blockedAfterFailed.status).toBe(429);
    expect(mockLlm.captured.length).toBe(capturedAfterFailed);
  });

  it("reserves in-flight budget slots against concurrent bursts, records usage when note save fails, and filters visibility before LIMIT", async () => {
    const h = await setupHarness();

    // Custom controllable mock server to hold an in-flight request open on demand
    let releaseHold: (() => void) | null = null;
    let holdFirstRequest = true;
    let onGatewayRequest: (() => Promise<void>) | null = null;
    let llmCallCount = 0;
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        llmCallCount += 1;
        const respond = async () => {
          if (onGatewayRequest) {
            const hook = onGatewayRequest;
            onGatewayRequest = null;
            await hook();
          }
          res.writeHead(200, {
            "content-type": "application/json",
            "x-litellm-response-cost": "0.0020",
          });
          res.end(
            JSON.stringify({
              model: "gpt-4o-mini",
              choices: [{ message: { content: "Concurrently controlled summary" } }],
              usage: { prompt_tokens: 80, completion_tokens: 40, total_tokens: 120 },
            }),
          );
        };
        if (holdFirstRequest) {
          holdFirstRequest = false;
          releaseHold = () => {
            void respond();
          };
          return;
        }
        void respond();
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    const mockBaseUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "litellm",
        baseUrl: mockBaseUrl,
        models: {
          task_summary: "gpt-4o-mini",
          search_assist: "gpt-4o-mini",
        },
        monthlyBudgetMicros: 3_000, // room for 1 completion ($0.002)
        monthlyTokenLimit: 1_000,
        timeoutMs: 10_000,
      },
    );

    // Seed a visible task matching "burst" so search-assist invokes the LLM rather than 0-candidate short-circuiting.
    const burstTaskRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/projects/${h.publicProjectId}/tasks`,
      {
        title: "Handle burst concurrency",
        description: "Verify burst budget reservation under concurrent AI requests",
        statusId: h.todoStatusId,
      },
    );
    expect(burstTaskRes.status).toBe(201);

    // 1) Concurrent burst while first capped request is in-flight -> second gets 429 RATE_LIMITED without calling LLM
    const p1 = h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "burst" },
    );
    // Wait until first request reaches mock gateway
    for (let i = 0; i < 50 && !releaseHold; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(releaseHold).not.toBeNull();

    const p2 = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "burst-2" },
    );
    expect(p2.status).toBe(429);
    const p2Body = (await p2.json()) as { error: { code: string } };
    expect(p2Body.error.code).toBe("RATE_LIMITED");
    expect(llmCallCount).toBe(1);

    // Release first request -> completes cleanly & releases in-flight slot
    const releaseFn = releaseHold as (() => void) | null;
    expect(releaseFn).not.toBeNull();
    releaseFn!();
    const r1 = await p1;
    expect(r1.status).toBe(201);

    // 2) Note save fails after LLM completion (member demoted to viewer mid-flight) -> usage MUST still be recorded!
    const taskRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/projects/${h.publicProjectId}/tasks`,
      { title: "Mid-flight revoke task", statusId: h.todoStatusId },
    );
    expect(taskRes.status).toBe(201);
    const task = ((await taskRes.json()) as TaskResponse).task;

    onGatewayRequest = async () => {
      // Revoke member's write role on public project while LLM request is in-flight
      await h.db.uow.run(async (repos) => {
        await repos.memberships.updateRole(
          h.workspaceId,
          h.memberId,
          "viewer",
          "2026-12-06T01:05:00.000Z",
        );
      });
    };

    const failSaveRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      { taskId: task.id, saveAsNewNote: true },
    );
    expect(failSaveRes.status).toBe(403);

    // Monthly usage MUST now include both completions ($0.002 + $0.002 = $0.004 > $0.003 cap)!
    const settingsRes = await h.reqAs(
      "admin",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
    );
    const settingsJson = (await settingsRes.json()) as WorkspaceAiSettingsResponse;
    expect(settingsJson.usage?.estimatedCostMicros).toBe(4_000);
    expect(settingsJson.usage?.totalTokens).toBe(240);

    // Subsequent call MUST be blocked with 429 BUDGET_EXCEEDED
    const afterBudget = await h.reqAs(
      "admin",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "after-failed-save" },
    );
    expect(afterBudget.status).toBe(429);
    expect(((await afterBudget.json()) as { error: { code: string } }).error.code).toBe(
      "BUDGET_EXCEEDED",
    );

    // 3) Pre-LIMIT visibility filter: older readable proposal/execution MUST remain reachable even when newer rows belong to a revoked private project!
    const oldProposalId = h.ids.next("aip");
    const oldExecId = h.ids.next("air");
    await h.db.uow.run(async (repos) => {
      // Older authorized row in publicProjectId
      await repos.ai.createProposal({
        id: oldProposalId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        actorUserId: h.viewerId,
        purpose: "search_assist",
        sourceType: "project",
        sourceId: h.publicProjectId,
        title: "Old Readable Proposal",
        contentJson: JSON.stringify({ answer: "still reachable" }),
        status: "pending",
        savedNoteId: null,
        createdAt: "2026-12-06T01:00:00.000Z",
      });
      await repos.ai.createExecutionLog({
        id: oldExecId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        actorUserId: h.viewerId,
        purpose: "search_assist",
        model: "gpt-4o-mini",
        targetType: "project",
        targetId: h.publicProjectId,
        outcome: "succeeded",
        promptTokens: 10,
        completionTokens: 10,
        totalTokens: 20,
        estimatedCostMicros: 100,
        resultNoteId: null,
        resultProposalId: oldProposalId,
        errorCode: null,
        createdAt: "2026-12-06T01:00:00.000Z",
      });

      // 3 NEWER rows in privateProjectId (viewer does NOT have access!)
      for (let i = 1; i <= 3; i += 1) {
        const privPropId = h.ids.next("aip");
        const ts = `2026-12-06T02:00:0${i}.000Z`;
        await repos.ai.createProposal({
          id: privPropId,
          workspaceId: h.workspaceId,
          projectId: h.privateProjectId,
          actorUserId: h.viewerId,
          purpose: "search_assist",
          sourceType: "project",
          sourceId: h.privateProjectId,
          title: `Revoked Private Proposal ${i}`,
          contentJson: JSON.stringify({ answer: "hidden" }),
          status: "pending",
          savedNoteId: null,
          createdAt: ts,
        });
        await repos.ai.createExecutionLog({
          id: h.ids.next("air"),
          workspaceId: h.workspaceId,
          projectId: h.privateProjectId,
          actorUserId: h.viewerId,
          purpose: "search_assist",
          model: "gpt-4o-mini",
          targetType: "project",
          targetId: h.privateProjectId,
          outcome: "succeeded",
          promptTokens: 10,
          completionTokens: 10,
          totalTokens: 20,
          estimatedCostMicros: 100,
          resultNoteId: null,
          resultProposalId: privPropId,
          errorCode: null,
          createdAt: ts,
        });
      }
    });

    // With limit=2 (smaller than the 3 revoked rows!), pre-LIMIT visibility MUST still return the older authorized row!
    const propsRes = await h.reqAs(
      "viewer",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/proposals?limit=2`,
    );
    expect(propsRes.status).toBe(200);
    const propsJson = (await propsRes.json()) as AiProposalListResponse;
    expect(propsJson.proposals.map((p) => p.id)).toContain(oldProposalId);
    expect(
      propsJson.proposals.every((p) => p.projectId !== h.privateProjectId),
    ).toBe(true);

    const execsRes = await h.reqAs(
      "viewer",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/executions?limit=2`,
    );
    expect(execsRes.status).toBe(200);
    const execsJson = (await execsRes.json()) as AiExecutionLogListResponse;
    expect(execsJson.executions.map((e) => e.id)).toContain(oldExecId);
    expect(
      execsJson.executions.every((e) => e.projectId !== h.privateProjectId),
    ).toBe(true);
  });

  it("preserves empty-completion usage + audit failure outcome, ranks tasks & notes together, and hides workspace search proposals after private project revocation", async () => {
    const h = await setupHarness();
    const mockLlm = await startMockLlmServer();

    await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      {
        enabled: true,
        providerKind: "litellm",
        baseUrl: mockLlm.baseUrl,
        models: {
          search_assist: "gpt-4o-mini",
        },
        monthlyBudgetMicros: 10_000,
        monthlyTokenLimit: 10_000,
        timeoutMs: 5_000,
      },
    );

    const nowIso = "2026-12-06T01:00:00.000Z";
    const exactNoteId = h.ids.next("not") as NoteId;
    const privateNoteId = h.ids.next("not") as NoteId;
    await h.db.uow.run(async (repos) => {
      // Grant member temporary read access to privateProjectId
      await repos.projects.upsertMembership({
        id: h.ids.next("mbr"),
        projectId: h.privateProjectId,
        userId: h.memberId,
        role: "member",
        createdAt: nowIso,
      });
      // Seed 12 tasks that match ONLY in description (lower relevance)
      for (let i = 0; i < 12; i += 1) {
        await repos.tasks.create({
          id: h.ids.next("tsk"),
          workspaceId: h.workspaceId,
          projectId: h.publicProjectId,
          parentTaskId: null,
          statusId: h.todoStatusId,
          title: `Routine Task #${i}`,
          description: "Background mention of launchplan in body",
          assigneeId: null,
          createdBy: h.adminId,
          dueOn: null,
          position: i,
          sortOrder: `a${String(i).padStart(2, "0")}`,
          createdAt: nowIso,
        });
      }
      // Seed 1 note whose title EXACTLY matches "launchplan" (highest relevance!)
      await repos.notes.create({
        id: exactNoteId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        title: "launchplan",
        icon: null,
        docJson: JSON.stringify({
          version: 1,
          id: "doc_exact",
          title: "launchplan",
          blocks: [],
        }),
        searchText: "launchplan exact note details",
        createdBy: h.adminId,
        createdAt: nowIso,
      });
      // Seed 1 private-project note matching "secretboard"
      await repos.notes.create({
        id: privateNoteId,
        workspaceId: h.workspaceId,
        projectId: h.privateProjectId,
        title: "secretboard",
        icon: null,
        docJson: JSON.stringify({
          version: 1,
          id: "doc_priv_board",
          title: "secretboard",
          blocks: [],
        }),
        searchText: "secretboard confidential agenda",
        createdBy: h.adminId,
        createdAt: nowIso,
      });
    });

    // 1) Merged task + note ranking puts exact-title note ahead of 12 body-matching tasks!
    mockLlm.customResponse = () => "Found the launchplan note.";
    const rankedRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "launchplan" },
    );
    expect(rankedRes.status).toBe(201);
    const rankedPrompt = JSON.stringify(mockLlm.captured[0]);
    expect(rankedPrompt).toContain(exactNoteId);

    // 2) Workspace-wide search (projectId=null) citing private project item MUST be hidden once private project membership is revoked!
    mockLlm.customResponse = () => "Confidential board summary.";
    const privSearchRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "secretboard" },
    );
    expect(privSearchRes.status).toBe(201);
    const privProposalId = ((await privSearchRes.json()) as AiGenerationResponse)
      .proposal.id;

    // Revoke member's access to privateProjectId
    await h.db.uow.run(async (repos) => {
      await repos.projects.deleteMembership(h.privateProjectId, h.memberId);
    });

    const propsAfterRevoke = await h.reqAs(
      "member",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/proposals`,
    );
    expect(propsAfterRevoke.status).toBe(200);
    const propsJson = (await propsAfterRevoke.json()) as AiProposalListResponse;
    expect(propsJson.proposals.map((p) => p.id)).not.toContain(privProposalId);

    // 3) Empty completion with nonzero cost/tokens preserves charged usage AND emits Retraced is_failure=true!
    mockLlm.customResponse = () => "   ";
    mockLlm.nextCostUsd = "0.0020";
    mockLlm.nextPromptTokens = 70;
    mockLlm.nextCompletionTokens = 30;
    const emptyRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "launchplan" },
    );
    expect(emptyRes.status).toBe(503);

    const settingsAfterEmpty = await h.reqAs(
      "admin",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
    );
    const settingsJson =
      (await settingsAfterEmpty.json()) as WorkspaceAiSettingsResponse;
    // 2 succeeded calls (1500 each = 3000) + 1 empty-content failed call (2000) = 5000 micros
    expect(settingsJson.usage?.estimatedCostMicros).toBe(5_000);
    expect(settingsJson.usage?.totalTokens).toBe(400);

    const outbox = await h.db.uow.run((repos) =>
      repos.outbox.listByWorkspace(h.workspaceId),
    );
    const failedEvt = outbox.find((e) => e.eventType === "ai.execution.failed");
    expect(failedEvt).toBeDefined();
    expect(mapOutboxEventToRetraced(failedEvt!).is_failure).toBe(true);

    // 4) Inherited private subtasks (projectId=null) with higher match rank MUST NOT crowd out authorized tasks!
    const privateParentId = h.ids.next("tsk") as TaskPublicId;
    const publicBodyTaskId = h.ids.next("tsk") as TaskPublicId;
    await h.db.uow.run(async (repos) => {
      await repos.tasks.create({
        id: privateParentId,
        workspaceId: h.workspaceId,
        projectId: h.privateProjectId,
        parentTaskId: null,
        statusId: h.privateStatusId,
        title: "Private Parent Container",
        description: "",
        assigneeId: null,
        createdBy: h.adminId,
        dueOn: null,
        position: 0,
        sortOrder: "a0",
        createdAt: nowIso,
      });
      // 25 higher-ranked inherited subtasks (exact title match, projectId=null) under privateParentId
      for (let i = 0; i < 25; i += 1) {
        await repos.tasks.create({
          id: h.ids.next("tsk"),
          workspaceId: h.workspaceId,
          projectId: null,
          parentTaskId: privateParentId,
          statusId: null,
          title: "paginatedneedle",
          description: `PRIVATE_SUBTASK_SECRET_${i}`,
          assigneeId: null,
          createdBy: h.adminId,
          dueOn: null,
          position: i,
          sortOrder: `a${String(i).padStart(2, "0")}`,
          createdAt: "2026-12-06T03:00:00.000Z",
        });
      }
      // 1 lower-ranked authorized task in publicProjectId (body match only)
      await repos.tasks.create({
        id: publicBodyTaskId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        parentTaskId: null,
        statusId: h.todoStatusId,
        title: "Public Authorized Follow-up",
        description: "Mentions paginatedneedle in authorized body",
        assigneeId: null,
        createdBy: h.memberId,
        dueOn: null,
        position: 99,
        sortOrder: "z99",
        createdAt: "2026-12-06T01:00:00.000Z",
      });
    });

    mockLlm.customResponse = () => "Found the authorized follow-up task.";
    const pagedRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/search-assist`,
      { query: "paginatedneedle" },
    );
    expect(pagedRes.status).toBe(201);
    const pagedPrompt = JSON.stringify(
      mockLlm.captured[mockLlm.captured.length - 1],
    );
    expect(pagedPrompt).toContain(publicBodyTaskId);
    expect(pagedPrompt).not.toContain("PRIVATE_SUBTASK_SECRET_");

    // 5) Long task discussion (>24,000 chars) trims OLDEST comments first and ALWAYS preserves newest comment + explicit instructions!
    await h.reqAs(
      "admin",
      "PATCH",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
      { expectedUpdatedAt: (await h.db.uow.run(r => r.ai.findSettings(h.workspaceId)))?.updatedAt ?? null,
        models: {
          task_summary: "gpt-4o-mini",
          search_assist: "gpt-4o-mini",
        },
        monthlyBudgetMicros: 100_000,
        monthlyTokenLimit: 100_000,
      },
    );
    const longTaskId = h.ids.next("tsk") as TaskPublicId;
    await h.db.uow.run(async (repos) => {
      await repos.tasks.create({
        id: longTaskId,
        workspaceId: h.workspaceId,
        projectId: h.publicProjectId,
        parentTaskId: null,
        statusId: h.todoStatusId,
        title: "Long Discussion Task",
        description: "D".repeat(5_800),
        assigneeId: null,
        createdBy: h.adminId,
        dueOn: null,
        position: 100,
        sortOrder: "z999",
        createdAt: nowIso,
      });
      for (let i = 0; i < 30; i += 1) {
        const tag =
          i === 0
            ? "OLDEST_COMMENT_MARKER_000"
            : i === 29
              ? "NEWEST_COMMENT_MARKER_029"
              : `MID_COMMENT_${i}`;
        await repos.taskComments.create({
          id: h.ids.next("cmt"),
          workspaceId: h.workspaceId,
          taskId: longTaskId,
          authorUserId: h.adminId,
          body: `${tag} ${"X".repeat(760)}`,
          mentionedUserIds: [],
          createdAt: `2026-12-06T01:${String(i).padStart(2, "0")}:00.000Z`,
        });
      }
    });

    mockLlm.customResponse = () => "Summary following explicit instructions.";
    const longSummaryRes = await h.reqAs(
      "member",
      "POST",
      `/api/v1/workspaces/${h.workspaceId}/ai/task-summary`,
      {
        taskId: longTaskId,
        saveAsNewNote: false,
        instructions: "EXPLICIT_LANGUAGE_INSTRUCTION_JAPANESE",
      },
    );
    expect(longSummaryRes.status).toBe(201);
    const longPrompt = JSON.stringify(
      mockLlm.captured[mockLlm.captured.length - 1],
    );
    expect(longPrompt).toContain("EXPLICIT_LANGUAGE_INSTRUCTION_JAPANESE");
    expect(longPrompt).toContain("NEWEST_COMMENT_MARKER_029");
    expect(longPrompt).not.toContain("OLDEST_COMMENT_MARKER_000");

    // 6) Concurrent overlapping settings PATCHes serialize cleanly without lost updates!
    const expectedUpdatedAt = (await h.db.uow.run(r => r.ai.findSettings(h.workspaceId)))!.updatedAt;
    const [patchDisable, patchModel] = await Promise.all([
      h.reqAs("admin", "PATCH", `/api/v1/workspaces/${h.workspaceId}/ai/settings`, {
        expectedUpdatedAt,
        enabled: false,
      }),
      h.reqAs("admin", "PATCH", `/api/v1/workspaces/${h.workspaceId}/ai/settings`, {
        expectedUpdatedAt,
        models: { note_draft: "llama3.3" },
      }),
    ]);
    expect([patchDisable.status, patchModel.status].sort()).toEqual([200, 409]);
    const refreshed = (await h.db.uow.run(r => r.ai.findSettings(h.workspaceId)))!;
    const retry = await h.reqAs("admin", "PATCH", `/api/v1/workspaces/${h.workspaceId}/ai/settings`, {
      expectedUpdatedAt: refreshed.updatedAt,
      ...(patchDisable.status === 409 ? { enabled: false } : { models: { note_draft: "llama3.3" } }),
    });
    expect(retry.status).toBe(200);
    const finalSettingsRes = await h.reqAs(
      "admin",
      "GET",
      `/api/v1/workspaces/${h.workspaceId}/ai/settings`,
    );
    const finalSettings =
      (await finalSettingsRes.json()) as WorkspaceAiSettingsResponse;
    expect(finalSettings.settings?.enabled).toBe(false);
    expect(finalSettings.settings?.models.note_draft).toBe("llama3.3");
  });
});
