import { fixtureWrite } from "../fixture-submission.js";
import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  type TelemetryHttpRequestMetricInput,
  type TelemetryPort,
  type TelemetrySpanHandle,
} from "@prood/application";
import type {
  CreateWorkspaceResponse,
  CustomFieldDefinitionResponse,
  GithubWebhookReceiveResponse,
  PortfolioResponse,
  ProjectCycleResponse,
  ProjectGithubWebhookResponse,
  ProjectResponse,
  ProjectViewTabListResponse,
  ProjectViewTabResponse,
  TaskListResponse,
  TaskResponse,
  UpdateUserOutOfOfficeResponse,
  UserProfileResponse,
  WorkspaceWorkloadResponse,
} from "@prood/contracts";
import type { UserId } from "@prood/domain";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createAiSecretCipher } from "@prood/integration-llm";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";

const AUTH_SECRET = "prood-stage5b-hardening-b-secret-32";
const CIPHER_KEY = "prood-stage5b-hardening-b-cipher-key";

class CookieJar {
  private readonly cookies = new Map<string, string>();
  updateFrom(res: Response) {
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

function targetDriver(): "sqlite" | "postgres" {
  return process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
}

interface RecordedSpanEvent {
  name: string;
  attributes: Record<string, unknown>;
  recordedErrors: unknown[];
  endStatus?: string;
  endAttributes?: Record<string, unknown>;
}

interface Harness {
  driver: "sqlite" | "postgres";
  schemaName: string | null;
  db: KyselyBackedDatabaseClient;
  app: ReturnType<typeof createApp>;
  clock: { now: () => Date; advanceMs: (ms: number) => void };
  recordedSpans: RecordedSpanEvent[];
  recordedHttpMetrics: TelemetryHttpRequestMetricInput[];
  close(): Promise<void>;
}

const activeHarnesses: Harness[] = [];

afterEach(async () => {
  while (activeHarnesses.length > 0) {
    await activeHarnesses.pop()!.close();
  }
});

async function createIsolatedDb(prefix: string): Promise<{
  driver: "sqlite" | "postgres";
  db: KyselyBackedDatabaseClient;
  tempDir: string | null;
  schemaName: string | null;
}> {
  const driver = targetDriver();
  if (driver === "sqlite") {
    const tempDir = mkdtempSync(join(tmpdir(), `${prefix}-`));
    return {
      driver,
      db: createSqliteDatabase({ filePath: join(tempDir, "prood.sqlite") }),
      tempDir,
      schemaName: null,
    };
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    throw new Error("DATABASE_URL is required for PROOD_TEST_DB=postgres");
  }
  const schemaName = `${prefix}_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;
  await createPostgresSchema(databaseUrl, schemaName);
  return {
    driver,
    db: createPostgresDatabase({
      connectionString: databaseUrl,
      schema: schemaName,
    }),
    tempDir: null,
    schemaName,
  };
}

async function createHarness(): Promise<Harness> {
  const iso = await createIsolatedDb("prood_5b_hb");
  const driver = iso.driver;
  const db = iso.db;

  let currentMs = Date.parse("2026-12-08T10:00:00.000Z");
  const clock = {
    now: () => new Date(currentMs),
    advanceMs: (ms: number) => {
      currentMs += ms;
    },
  };

  await db.migrate();
  await db.uow.run(async (repos) => {
    await repos.instanceSettings.update({
      signupMode: "allowed_domains",
      allowedDomains: ["example.com"],
      updatedAt: clock.now().toISOString(),
    });
  });

  const recordedSpans: RecordedSpanEvent[] = [];
  const recordedHttpMetrics: TelemetryHttpRequestMetricInput[] = [];
  const telemetry: TelemetryPort = {
    startSpan(input): TelemetrySpanHandle {
      const entry: RecordedSpanEvent = {
        name: input.name,
        attributes: { ...(input.attributes ?? {}) },
        recordedErrors: [],
      };
      recordedSpans.push(entry);
      return {
        traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
        spanId: "00f067aa0ba902b7",
        sampled: true,
        traceparent: "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
        setAttribute(k, v) {
          entry.attributes[k] = v;
        },
        recordException(err) {
          entry.recordedErrors.push(err);
        },
        end(status, attrs) {
          entry.endStatus = status;
          entry.endAttributes = attrs;
        },
      };
    },
    recordHttpRequest(input) {
      recordedHttpMetrics.push(input);
    },
    recordWorkerPhase() {},
    recordOutboxDispatch() {},
  };

  const idGenerator = createSystemIdGenerator();
  const auth = createBetterAuthAdapter({
    db,
    baseURL: "http://prood.test",
    secret: AUTH_SECRET,
    trustedOrigins: ["http://prood.test"],
  });
  const realtimeHub = createRealtimeHub();
  const authzEvaluator = createProodAccessKitEvaluator({
    mode: "dual",
    clock: clock.now,
  });
  const workflowApprovals = createWorkflowApprovalUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
    authzEvaluator,
  });

  const app = createApp({
    clock,
    dbHealth: { driver, ping: () => db.ping() },
    uow: db.uow,
    idGenerator,
    auth,
    authzEvaluator,
    workflowApprovals,
    aiSecretCipher: createAiSecretCipher(CIPHER_KEY),
    trustedOrigins: ["http://prood.test"],
    realtimeHub,
    telemetry,
    routeRateLimit: false,
  });
  app.get("/api/v1/test-hardening-boom", () => {
    throw new Error("Boom Basic c2VjcmV0");
  });

  const harness: Harness = {
    driver,
    schemaName: iso.schemaName,
    db,
    app,
    clock,
    recordedSpans,
    recordedHttpMetrics,
    async close() {
      await db.close();
      if (iso.tempDir) rmSync(iso.tempDir, { recursive: true, force: true });
      if (iso.schemaName && process.env.DATABASE_URL) {
        await dropPostgresSchema(process.env.DATABASE_URL, iso.schemaName);
      }
    },
  };
  activeHarnesses.push(harness);
  return harness;
}

async function signUpUser(
  h: Harness,
  email: string,
  name: string,
  isInstanceAdmin = false,
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const res = await h.app.request("http://prood.test/api/auth/sign-up/email", {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
    body: JSON.stringify({ email, password: "Password123!", name }),
  });
  expect(res.status).toBe(200);
  jar.updateFrom(res);
  const me = await h.app.request("http://prood.test/api/v1/me", {
    headers: { cookie: jar.toHeader() },
  });
  expect(me.status).toBe(200);
  const body = (await me.json()) as { user: { id: UserId } };
  if (isInstanceAdmin) {
    await h.db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", body.user.id)
      .execute();
  }
  return { jar, userId: body.user.id };
}

async function httpJson<T>(
  app: ReturnType<typeof createApp>,
  jar: CookieJar | null,
  method: string,
  path: string,
  body?: unknown,
): Promise<{ status: number; data: T }> {
  const res = await app.request(`http://prood.test${path}`, fixtureWrite(path, {
    method,
    headers: {
      origin: "http://prood.test",
      ...(jar ? { cookie: jar.toHeader() } : {}),
      ...(body !== undefined ? { "content-type": "application/json" } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  }));
  const text = await res.text();
  const data = (text ? JSON.parse(text) : {}) as T;
  return { status: res.status, data };
}

function signGithubPayload(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

const driver = targetDriver();

describe(`Stage 5B Hardening-5Bb Contracts (${driver})`, () => {
  it("strips filters.cf on cloneProject, carries over valid custom fields on copyTask, and rejects required selects with no active options", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "cf-admin@example.com", "CF Admin", true);

    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "CF Space", slug: `cf-hb-${Date.now()}` },
    );
    const wsId = wsRes.data.workspace.id;

    const projRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Source Project", visibility: "workspace" },
    );
    const prj = projRes.data.project;

    // 1) Creating required single_select with archived initial option is rejected (400)
    const badCreateRes = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/custom-fields`,
      {
        name: "Bad Required",
        fieldType: "single_select",
        required: true,
        options: [{ label: "ArchivedOpt", archived: true }],
      },
    );
    expect(badCreateRes.status).toBe(400);

    // 2) Valid required single_select cannot have all options archived via PATCH (400)
    const selRes = await httpJson<CustomFieldDefinitionResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/custom-fields`,
      {
        name: "Tier",
        fieldType: "single_select",
        required: true,
        options: [{ label: "Gold" }],
      },
    );
    expect(selRes.status).toBe(201);
    const selField = selRes.data.field;
    const goldOpt = selField.options[0]!;

    const archiveAllRes = await httpJson(
      h.app,
      admin.jar,
      "PATCH",
      `/api/v1/projects/${prj.id}/custom-fields/${selField.id}`,
      {
        expectedVersion: selField.version,
        options: [{ id: goldOpt.id, label: "Gold", archived: true }],
      },
    );
    expect(archiveAllRes.status).toBe(400);

    // 3) Create saved view tab with cf filter, clone project -> cloned tab drops stale filters.cf
    const tabRes = await httpJson<ProjectViewTabResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/views`,
      {
        name: "Gold Only",
        viewKind: "list",
        filters: { cf: [`${selField.id}:${goldOpt.id}`] },
      },
    );
    expect(tabRes.status).toBe(201);

    const cloneRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/clone`,
      { name: "Cloned Project", includeTasks: false, includeViewTabs: true },
    );
    expect(cloneRes.status).toBe(201);
    const clonedTabsRes = await httpJson<ProjectViewTabListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${cloneRes.data.project.id}/views`,
    );
    expect(clonedTabsRes.status).toBe(200);
    expect(clonedTabsRes.data.tabs[0]!.filters.cf).toBeUndefined();

    // 4) copyTask carries over valid custom field value in same project
    const taskRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${prj.id}/tasks`,
      {
        title: "Original Task",
        customFields: { [selField.id]: goldOpt.id },
      },
    );
    expect(taskRes.status).toBe(201);

    const copyRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${taskRes.data.task.id}/copy`,
      { projectId: prj.id, title: "Copied Task" },
    );
    expect(copyRes.status).toBe(201);
    expect(copyRes.data.task.customFields).toEqual({ [selField.id]: goldOpt.id });
  });

  it("aligns snoozed triage filter parity, flattens triage merge chains, skips merged duplicates on webhook, and cleans triage/github links on cross-project move", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "df-admin@example.com", "DF Admin", true);
    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "DevFlow Space", slug: `df-hb-${Date.now()}` },
    );
    const wsId = wsRes.data.workspace.id;
    await httpJson(h.app, admin.jar, "PATCH", `/api/v1/workspaces/${wsId}/settings`, {
      expectedUpdatedAt: (await httpJson<{settings: {updatedAt: string}}>(h.app, admin.jar, "GET", `/api/v1/workspaces/${wsId}/settings`)).data.settings.updatedAt,
      devProjectsEnabled: true,
    });

    const p1Res = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Proj One", kind: "development", visibility: "workspace" },
    );
    const p1 = p1Res.data.project;
    const p2Res = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/projects`,
      { name: "Proj Two", kind: "development", visibility: "workspace" },
    );
    const p2 = p2Res.data.project;
    const enableRes = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${p1.id}/dev-settings/enable`,
      { prefix: "ENG" },
    );
    expect(enableRes.status).toBe(200);

    const doneStatus = p1.statuses.find((s) => s.category === "done")!;
    const todoStatus = p1.statuses.find((s) => s.category === "todo")!;

    // Snoozed task surfaces as pending when asOfDate >= triageSnoozedUntil
    const tSnooze = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${p1.id}/tasks`, {
        title: "Snoozed Bug",
        triageState: "pending",
      })
    ).data.task;
    await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${p1.id}/triage/${tSnooze.id}/decide`,
      { expectedVersion: tSnooze.version, decision: "snooze", snoozedUntil: "2026-12-10" },
    );

    const pendingOnDec8 = await httpJson<TaskListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${p1.id}/tasks?triage=pending&asOfDate=2026-12-08`,
    );
    expect(pendingOnDec8.data.tasks.some((t) => t.id === tSnooze.id)).toBe(false);
    const pendingOnDec10 = await httpJson<TaskListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${p1.id}/tasks?triage=pending&asOfDate=2026-12-10`,
    );
    expect(pendingOnDec10.data.tasks.some((t) => t.id === tSnooze.id)).toBe(true);
    const snoozedOnDec10 = await httpJson<TaskListResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/projects/${p1.id}/tasks?triage=snoozed&asOfDate=2026-12-10`,
    );
    expect(snoozedOnDec10.data.tasks.some((t) => t.id === tSnooze.id)).toBe(false);

    // Merge chain flattening: tC -> tA, then tA -> tB => tC repoints to tB
    const tB = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${p1.id}/tasks`, {
        title: "Canonical Target B",
      })
    ).data.task;
    const tA = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${p1.id}/tasks`, {
        title: "Intermediate A",
        triageState: "pending",
      })
    ).data.task;
    const tC = (
      await httpJson<TaskResponse>(h.app, admin.jar, "POST", `/api/v1/projects/${p1.id}/tasks`, {
        title: "Child Duplicate C",
        triageState: "pending",
      })
    ).data.task;

    await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${p1.id}/triage/${tC.id}/decide`,
      { expectedVersion: tC.version, decision: "merge", duplicateOfTaskId: tA.id },
    );
    await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${p1.id}/triage/${tA.id}/decide`,
      { expectedVersion: tA.version, decision: "merge", duplicateOfTaskId: tB.id },
    );
    const tCRefetched = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${tC.id}`)
    ).data.task;
    expect(tCRefetched.triageMergedIntoTaskId).toBe(tB.id);

    const repointOutbox = await h.db.kysely
      .selectFrom("outbox_events")
      .innerJoin("business_event_data as b", "b.event_id", "outbox_events.event_id")
      .select(["event_type", "b.snapshot_json as payload_json"])
      .where("target_id", "=", tC.id)
      .where("event_type", "=", "task.updated")
      .execute();
    expect(
      repointOutbox.some((row) => {
        const p = JSON.parse(row.payload_json) as {
          taskVersion?: number;
          changes?: { triageMergedIntoTaskId?: string };
        };
        return (
          p.taskVersion === tCRefetched.version &&
          p.changes?.triageMergedIntoTaskId === tB.id
        );
      }),
    ).toBe(true);

    // Webhook referencing merged tA skips transitioning tA and follows to canonical tB
    const secret = "whsec_hardening_b_webhook_secret_1234";
    const whRes = await httpJson<ProjectGithubWebhookResponse>(
      h.app,
      admin.jar,
      "PUT",
      `/api/v1/projects/${p1.id}/github-webhook`,
      {
        repositoryFullName: "acme/prood",
        enabled: true,
        prMergedStatusId: doneStatus.id,
        secret,
      },
    );
    expect(whRes.status).toBe(200);
    const whPath = whRes.data.webhook!.webhookPath;

    const payload = JSON.stringify({
      action: "closed",
      repository: { full_name: "acme/prood" },
      pull_request: {
        number: 501,
        title: `Fix (${tA.issueKey})`,
        state: "closed",
        merged: true,
        html_url: "https://github.com/acme/prood/pull/501",
        head: { ref: `feat/fix_${tA.issueKey}_auth` },
      },
    });
    const whPost = await h.app.request(`http://prood.test${whPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "deliv-merged-follow-1",
        "x-hub-signature-256": signGithubPayload(secret, payload),
      },
      body: payload,
    });
    expect(whPost.status).toBe(200);
    const whData = (await whPost.json()) as GithubWebhookReceiveResponse;
    expect(whData.transitionedTaskIds).toContain(tB.id);
    expect(whData.transitionedTaskIds).not.toContain(tA.id);

    // Move canonical tB to Proj Two -> clears incoming merge pointers (tA, tC reset to "none") and updates task_github_links.project_id
    const tBLatest = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${tB.id}`)
    ).data.task;
    const moveRes = await httpJson<TaskResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/tasks/${tB.id}/move`,
      { expectedVersion: tBLatest.version, projectId: p2.id },
    );
    expect(moveRes.status).toBe(200);

    const tAAfterMove = (
      await httpJson<TaskResponse>(h.app, admin.jar, "GET", `/api/v1/tasks/${tA.id}`)
    ).data.task;
    expect(tAAfterMove.triageState).toBe("none");
    expect(tAAfterMove.triageMergedIntoTaskId).toBeNull();

    const ghLinks = await h.db.kysely
      .selectFrom("task_github_links")
      .select(["project_id"])
      .where("task_id", "=", tB.id)
      .execute();
    expect(ghLinks.length).toBeGreaterThan(0);
    expect(ghLinks.every((r) => r.project_id === p2.id)).toBe(true);
    expect(todoStatus.id).toBeDefined();
  });

  it("balances workload totals when assignees leave or are disabled, enforces OOO delegation lifecycle invariants, and captures Hono span errors / matched 404 routes", async () => {
    const h = await createHarness();
    const admin = await signUpUser(h, "wl-admin@example.com", "WL Admin", true);
    const delegate = await signUpUser(h, "wl-del@example.com", "WL Delegate");

    const wsRes = await httpJson<CreateWorkspaceResponse>(
      h.app,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { name: "Workload Space", slug: `wl-hb-${Date.now()}` },
    );
    const wsId = wsRes.data.workspace.id;
    const addMemberRes = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/members`,
      {
        userId: delegate.userId,
        role: "member",
      },
    );
    expect(addMemberRes.status).toBe(201);

    const pActive = (
      await httpJson<ProjectResponse>(
        h.app,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Active Proj", visibility: "workspace" },
      )
    ).data.project;
    const pArchived = (
      await httpJson<ProjectResponse>(
        h.app,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Archived Proj", visibility: "workspace" },
      )
    ).data.project;

    await httpJson(h.app, admin.jar, "POST", `/api/v1/projects/${pActive.id}/tasks`, {
      title: "Delegate Task",
      assigneeId: delegate.userId,
    });
    await httpJson(h.app, admin.jar, "POST", `/api/v1/projects/${pArchived.id}/tasks`, {
      title: "Archived Task",
    });
    const archiveRes = await httpJson<ProjectResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/projects/${pArchived.id}/archive`,
      { expectedVersion: pArchived.version },
    );
    expect(archiveRes.status).toBe(200);

    const ptfRes = await httpJson<PortfolioResponse>(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/portfolios`,
      {
        name: "Portfolio Exclude Archived",
        color: "blue",
        projectIds: [pActive.id, pArchived.id],
      },
    );
    expect(ptfRes.status).toBe(201);

    // Disable delegate user -> workload must exclude archived project AND account for delegate's task in unassignedOpenTasks
    const disableRes = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/members/${delegate.userId}/disable`,
      {},
    );
    expect(disableRes.status).toBe(200);
    const wlRes = await httpJson<WorkspaceWorkloadResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/workload?portfolioId=${ptfRes.data.portfolio.id}&asOfDate=2026-12-08`,
    );
    expect(wlRes.status).toBe(200);
    expect(wlRes.data.projectCount).toBe(1);
    const sumMemberOpen = wlRes.data.members.reduce((acc, m) => acc + m.openTasks, 0);
    expect(wlRes.data.totalOpenTasks).toBe(1);
    expect(wlRes.data.unassignedOpenTasks + sumMemberOpen).toBe(wlRes.data.totalOpenTasks);

    // Re-enable delegate for OOO lifecycle tests
    const reenableRes = await httpJson(
      h.app,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/members/${delegate.userId}/enable`,
      {},
    );
    expect(reenableRes.status).toBe(200);

    // 1) Indefinite OOO reuses existing active delegation on message edit
    const ooo1 = await httpJson<UpdateUserOutOfOfficeResponse>(
      h.app,
      admin.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          h.app, admin.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        message: "Out v1",
        workspaceId: wsId,
        delegateApprovalsToUserId: delegate.userId,
      },
    );
    expect(ooo1.status).toBe(200);
    const delId1 = ooo1.data.profile.outOfOffice.delegationId;
    expect(delId1).toMatch(/^adg_/);

    h.clock.advanceMs(60_000);
    const ooo2 = await httpJson<UpdateUserOutOfOfficeResponse>(
      h.app,
      admin.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          h.app, admin.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        message: "Out v2",
        workspaceId: wsId,
        delegateApprovalsToUserId: delegate.userId,
      },
    );
    expect(ooo2.data.profile.outOfOffice.delegationId).toBe(delId1);

    // 2) revokeExistingOooDelegation: false detaches link while keeping delegation active
    const oooOffKeep = await httpJson<UpdateUserOutOfOfficeResponse>(
      h.app,
      admin.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          h.app, admin.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: false,
        workspaceId: wsId,
        revokeExistingOooDelegation: false,
      },
    );
    expect(oooOffKeep.status).toBe(200);
    expect(oooOffKeep.data.profile.outOfOffice.delegationId ?? null).toBeNull();
    const oooLinksAfter = await h.db.kysely
      .selectFrom("user_workspace_ooo_delegations")
      .select("delegation_id")
      .where("user_id", "=", admin.userId)
      .execute();
    expect(oooLinksAfter).toHaveLength(0);
    const delRow = await h.db.kysely
      .selectFrom("approval_delegations")
      .select(["revoked_at_ms"])
      .where("id", "=", delId1!)
      .executeTakeFirst();
    expect(delRow?.revoked_at_ms).toBeNull();

    // 3) Expired bounded OOO hides expired delegation on profile summary
    const oooBounded = await httpJson<UpdateUserOutOfOfficeResponse>(
      h.app,
      admin.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          h.app, admin.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: new Date(h.clock.now().getTime() - 120_000).toISOString(),
        endsAt: new Date(h.clock.now().getTime() + 60_000).toISOString(),
        workspaceId: wsId,
        delegateApprovalsToUserId: delegate.userId,
      },
    );
    expect(oooBounded.status).toBe(200);
    expect(oooBounded.data.profile.outOfOffice.delegationId).toMatch(/^adg_/);

    h.clock.advanceMs(120_000);
    const profileExpired = await httpJson<UserProfileResponse>(
      h.app,
      admin.jar,
      "GET",
      `/api/v1/me/profile?workspaceId=${wsId}`,
    );
    expect(profileExpired.data.profile.outOfOffice.status).toBe("expired");
    expect(profileExpired.data.profile.outOfOffice.delegationId ?? null).toBeNull();

    // 3b) Switching from a future-scheduled bounded OOO window to indefinite OOO recreates the delegation starting now
    const oooFutureBounded = await httpJson<UpdateUserOutOfOfficeResponse>(
      h.app,
      admin.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          h.app, admin.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: new Date(h.clock.now().getTime() + 86_400_000).toISOString(),
        endsAt: new Date(h.clock.now().getTime() + 2 * 86_400_000).toISOString(),
        workspaceId: wsId,
        delegateApprovalsToUserId: delegate.userId,
      },
    );
    expect(oooFutureBounded.status).toBe(200);
    const futureBoundedDelId = oooFutureBounded.data.profile.outOfOffice.delegationId!;

    const oooSwitchToIndef = await httpJson<UpdateUserOutOfOfficeResponse>(
      h.app,
      admin.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          h.app, admin.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: null,
        endsAt: null,
        workspaceId: wsId,
        delegateApprovalsToUserId: delegate.userId,
      },
    );
    expect(oooSwitchToIndef.status).toBe(200);
    expect(oooSwitchToIndef.data.profile.outOfOffice.delegationId).not.toBe(
      futureBoundedDelId,
    );
    const recreatedDelRow = await h.db.kysely
      .selectFrom("approval_delegations")
      .select(["starts_at_ms", "revoked_at_ms"])
      .where("id", "=", oooSwitchToIndef.data.profile.outOfOffice.delegationId!)
      .executeTakeFirst();
    expect(recreatedDelRow?.revoked_at_ms).toBeNull();
    expect(Number(recreatedDelRow?.starts_at_ms)).toBeLessThanOrEqual(
      h.clock.now().getTime(),
    );

    // 4) Hono matched 404 preserves route template; unmatched 404 uses /unmatched; c.error records exception
    const missingTaskRes = await httpJson(
      h.app,
      admin.jar,
      "GET",
      "/api/v1/tasks/tsk_01hqw4k0g5j9z0000000000999",
    );
    expect(missingTaskRes.status).toBe(404);
    const matchedMetric = h.recordedHttpMetrics.at(-1)!;
    expect(matchedMetric.route).toBe("/api/v1/tasks/:taskRef");

    const unmatchedRes = await h.app.request(
      "http://prood.test/api/v1/completely-unknown-route-xyz",
      {
        headers: {
          origin: "http://prood.test",
          cookie: admin.jar.toHeader(),
        },
      },
    );
    expect(unmatchedRes.status).toBe(404);
    expect(h.recordedHttpMetrics.at(-1)!.route).toBe("/unmatched");

    const boomRes = await httpJson(
      h.app,
      admin.jar,
      "GET",
      "/api/v1/test-hardening-boom",
    );
    expect(boomRes.status).toBe(500);
    const boomSpan = h.recordedSpans.at(-1)!;
    expect(boomSpan.endStatus).toBe("error");
    expect(boomSpan.recordedErrors.length).toBe(1);
  });
});
