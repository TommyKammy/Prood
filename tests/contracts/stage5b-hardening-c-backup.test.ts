import { fixtureWrite } from "../fixture-submission.js";
import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
} from "@prood/application";
import type {
  CreateWorkspaceResponse,
  CustomFieldDefinitionResponse,
  DbDriverKind,
  GithubWebhookReceiveResponse,
  ListApprovalDelegationsResponse,
  PortfolioListResponse,
  PortfolioRollupResponse,
  PortfolioResponse,
  ProjectCycleListResponse,
  ProjectCycleResponse,
  ProjectGithubWebhookResponse,
  ProjectResponse,
  TaskCustomFieldValuesResponse,
  TaskGithubLinkListResponse,
  TaskResponse,
  TriageListResponse,
  UpdateUserOutOfOfficeResponse,
  UserCapacityListResponse,
  UserCapacityResponse,
  UserProfileResponse,
  WorkspaceWorkloadResponse,
} from "@prood/contracts";
import type { TaskPublicId, UserId, WorkspaceId } from "@prood/domain";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import { createAiSecretCipher } from "@prood/integration-llm";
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

const AUTH_SECRET = "prood-stage5b-hardening-c-auth-secret-32c";
const CIPHER_KEY = "prood-stage5b-hardening-c-cipher-key-32";

function targetDriver(): DbDriverKind {
  return process.env.PROOD_TEST_DB === "postgres" ? "postgres" : "sqlite";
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
  return {
    status: res.status,
    data: (text ? JSON.parse(text) : {}) as T,
  };
}

function signGithubPayload(secret: string, rawBody: string): string {
  return `sha256=${createHmac("sha256", secret).update(rawBody, "utf8").digest("hex")}`;
}

function buildAppForDb(
  db: KyselyBackedDatabaseClient,
  driver: DbDriverKind,
  clock: { now: () => Date },
): ReturnType<typeof createApp> {
  const idGenerator = createSystemIdGenerator();
  const realtimeHub = createRealtimeHub();
  const auth = createBetterAuthAdapter({
    db,
    baseURL: "http://prood.test",
    secret: AUTH_SECRET,
    trustedOrigins: ["http://prood.test"],
    clock,
  });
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
  return createApp({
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
    routeRateLimit: false,
  });
}

async function signUpOrSignIn(
  app: ReturnType<typeof createApp>,
  db: KyselyBackedDatabaseClient,
  email: string,
  name: string,
  options: { signUp: boolean; isInstanceAdmin?: boolean },
): Promise<{ jar: CookieJar; userId: UserId }> {
  const jar = new CookieJar();
  const endpoint = options.signUp
    ? "/api/auth/sign-up/email"
    : "/api/auth/sign-in/email";
  const payload = options.signUp
    ? { email, password: "Password123!", name }
    : { email, password: "Password123!" };
  const authRes = await app.request(`http://prood.test${endpoint}`, {
    method: "POST",
    headers: {
      origin: "http://prood.test",
      "content-type": "application/json",
    },
    body: JSON.stringify(payload),
  });
  expect(authRes.status).toBe(200);
  jar.updateFrom(authRes);
  const me = await httpJson<{ user: { id: UserId } }>(app, jar, "GET", "/api/v1/me");
  expect(me.status).toBe(200);
  if (options.signUp && options.isInstanceAdmin) {
    await db.kysely
      .updateTable("users")
      .set({ is_instance_admin: 1 })
      .where("id", "=", me.data.user.id)
      .execute();
  }
  return { jar, userId: me.data.user.id };
}

async function collectStage5bTableCounts(
  db: KyselyBackedDatabaseClient,
): Promise<Record<string, number>> {
  const tableQueries = await Promise.all([
    db.kysely.selectFrom("custom_field_definitions").select("id").execute(),
    db.kysely.selectFrom("task_custom_field_values").select("task_id").execute(),
    db.kysely.selectFrom("task_custom_field_multi_options").select("task_id").execute(),
    db.kysely.selectFrom("portfolios").select("id").execute(),
    db.kysely.selectFrom("portfolio_projects").select("portfolio_id").execute(),
    db.kysely.selectFrom("user_capacities").select("user_id").execute(),
    db.kysely.selectFrom("project_cycles").select("id").execute(),
    db.kysely.selectFrom("project_github_webhooks").select("id").execute(),
    db.kysely.selectFrom("github_webhook_deliveries").select("id").execute(),
    db.kysely.selectFrom("task_github_links").select("id").execute(),
    db.kysely.selectFrom("approval_delegations").select("id").execute(),
    db.kysely.selectFrom("user_workspace_ooo_delegations").select("workspace_id").execute(),
  ]);
  const [
    cfDefs,
    cfValues,
    cfMulti,
    portfolios,
    portfolioProjects,
    capacities,
    cycles,
    webhooks,
    deliveries,
    ghLinks,
    delegations,
    oooLinks,
  ] = tableQueries;
  return {
    custom_field_definitions: cfDefs.length,
    task_custom_field_values: cfValues.length,
    task_custom_field_multi_options: cfMulti.length,
    portfolios: portfolios.length,
    portfolio_projects: portfolioProjects.length,
    user_capacities: capacities.length,
    project_cycles: cycles.length,
    project_github_webhooks: webhooks.length,
    github_webhook_deliveries: deliveries.length,
    task_github_links: ghLinks.length,
    approval_delegations: delegations.length,
    user_workspace_ooo_delegations: oooLinks.length,
  };
}

describe(`Stage 5B Hardening-5Bc Real-Data Backup & Restore (${targetDriver()})`, () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  it("backs up, restores, and resumes every Stage 5B (v40-v44) table, encrypted webhook secret, and API invariant without collisions", async () => {
    const driver = targetDriver();
    const tempDir = mkdtempSync(join(tmpdir(), `prood-5bc-bak-${driver}-`));
    cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

    const clock = { now: () => new Date("2026-12-08T10:00:00.000Z") };
    let primaryDb: KyselyBackedDatabaseClient;
    let primarySqlitePath: string | null = null;
    let pgUrl: string | null = null;
    let primarySchema: string | null = null;

    if (driver === "sqlite") {
      primarySqlitePath = join(tempDir, "primary-5b.sqlite");
      primaryDb = createSqliteDatabase({ filePath: primarySqlitePath });
      cleanups.push(async () => primaryDb.close());
    } else {
      pgUrl = process.env.DATABASE_URL!;
      expect(pgUrl).toBeTruthy();
      primarySchema = `s5bc_src_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      await createPostgresSchema(pgUrl, primarySchema);
      primaryDb = createPostgresDatabase({
        connectionString: pgUrl,
        schema: primarySchema,
      });
      cleanups.push(async () => {
        await primaryDb.close();
        await dropPostgresSchema(pgUrl!, primarySchema!);
      });
    }
    const migrated = await primaryDb.migrate();
    expect(migrated.currentVersion).toBe(86);
    await primaryDb.uow.run(async (repos) => {
      await repos.instanceSettings.update({
        signupMode: "allowed_domains",
        allowedDomains: ["example.com"],
        updatedAt: clock.now().toISOString(),
      });
    });

    const primaryApp = buildAppForDb(primaryDb, driver, clock);
    const admin = await signUpOrSignIn(
      primaryApp,
      primaryDb,
      "admin-5bc@example.com",
      "Admin Primary",
      { signUp: true, isInstanceAdmin: true },
    );
    const member = await signUpOrSignIn(
      primaryApp,
      primaryDb,
      "member-5bc@example.com",
      "Member Delegate",
      { signUp: true },
    );

    const wsRes = await httpJson<CreateWorkspaceResponse>(
      primaryApp,
      admin.jar,
      "POST",
      "/api/v1/workspaces",
      { slug: "s5bc-backup-ws", name: "Stage 5B Backup WS" },
    );
    expect(wsRes.status).toBe(201);
    const wsId = wsRes.data.workspace.id as WorkspaceId;

    await httpJson(
      primaryApp,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/members`,
      { userId: member.userId, role: "member" },
    );
    await httpJson(
      primaryApp,
      admin.jar,
      "PATCH",
      `/api/v1/workspaces/${wsId}/settings`,
      {
      expectedUpdatedAt: (await httpJson<{settings: {updatedAt: string}}>(primaryApp, admin.jar, "GET", `/api/v1/workspaces/${wsId}/settings`)).data.settings.updatedAt, devProjectsEnabled: true },
    );

    const devPrj = (
      await httpJson<ProjectResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Core Dev", kind: "general", visibility: "workspace" },
      )
    ).data.project;
    const privPrj = (
      await httpJson<ProjectResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/workspaces/${wsId}/projects`,
        { name: "Secret Security", kind: "general", visibility: "private" },
      )
    ).data.project;

    const devEn = await httpJson(
      primaryApp,
      admin.jar,
      "POST",
      `/api/v1/projects/${devPrj.id}/dev-settings/enable`,
      { prefix: "PRD" },
    );
    expect(devEn.status).toBe(200);

    // 1. Seed Custom Fields (PR 38): text, number, single_select, multi_select, user
    const textCf = (
      await httpJson<CustomFieldDefinitionResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/projects/${devPrj.id}/custom-fields`,
        { name: "Ticket Ref", fieldType: "text", required: false },
      )
    ).data.field;
    const numCf = (
      await httpJson<CustomFieldDefinitionResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/projects/${devPrj.id}/custom-fields`,
        { name: "Story Points", fieldType: "number", required: false },
      )
    ).data.field;
    const singleCf = (
      await httpJson<CustomFieldDefinitionResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/projects/${devPrj.id}/custom-fields`,
        {
          name: "Tier",
          fieldType: "single_select",
          options: [
            { label: "P0", color: "red" },
            { label: "P1", color: "amber" },
          ],
        },
      )
    ).data.field;
    const multiCf = (
      await httpJson<CustomFieldDefinitionResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/projects/${devPrj.id}/custom-fields`,
        {
          name: "Labels",
          fieldType: "multi_select",
          options: [
            { label: "Web", color: "blue" },
            { label: "API", color: "green" },
            { label: "Ops", color: "purple" },
          ],
        },
      )
    ).data.field;
    const userCf = (
      await httpJson<CustomFieldDefinitionResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/projects/${devPrj.id}/custom-fields`,
        { name: "Reviewer", fieldType: "user" },
      )
    ).data.field;

    // 2. Seed Portfolios & Capacities (PR 39)
    const capRes = await httpJson<UserCapacityResponse>(
      primaryApp,
      member.jar,
      "PUT",
      `/api/v1/workspaces/${wsId}/capacities/${member.userId}`,
      {
        expectedVersion: 0,
        weeklyCapacityTasks: 8,
        weeklyCapacityHours: 32,
        defaultTaskHours: 4,
      },
    );
    expect(capRes.status).toBe(200);

    const ptfRes = await httpJson<PortfolioResponse>(
      primaryApp,
      admin.jar,
      "POST",
      `/api/v1/workspaces/${wsId}/portfolios`,
      {
        name: "Platform Delivery",
        description: "Multi-project Stage 5B tracking",
        projectIds: [devPrj.id, privPrj.id],
      },
    );
    expect(ptfRes.status).toBe(201);
    const portfolioId = ptfRes.data.portfolio.id;

    // 3. Seed Cycles, Tasks + Custom Fields, Subtask, Triage & GitHub Webhook (PR 40)
    const cycleRes = await httpJson<ProjectCycleResponse>(
      primaryApp,
      admin.jar,
      "POST",
      `/api/v1/projects/${devPrj.id}/cycles`,
      {
        name: "Sprint 2026-W50",
        startsOn: "2026-12-07",
        endsOn: "2026-12-20",
        status: "active",
      },
    );
    expect(cycleRes.status).toBe(201);
    const cycleId = cycleRes.data.cycle.id;

    const canonicalTask = (
      await httpJson<TaskResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/projects/${devPrj.id}/tasks`,
        {
          title: "Canonical Stage 5B Task",
          assigneeId: member.userId,
          cycleId,
        },
      )
    ).data.task;
    expect(canonicalTask.issueKey).toBe("PRD-1");

    const setCf = await httpJson<TaskCustomFieldValuesResponse>(
      primaryApp,
      admin.jar,
      "PUT",
      `/api/v1/tasks/${canonicalTask.id}/custom-fields`,
      {
        expectedTaskVersion: canonicalTask.version,
        values: {
          [textCf.id]: "EXT-42",
          [numCf.id]: 5,
          [singleCf.id]: singleCf.options[0]!.id,
          [multiCf.id]: [multiCf.options[0]!.id, multiCf.options[2]!.id],
          [userCf.id]: member.userId,
        },
      },
    );
    expect(setCf.status).toBe(200);

    const subTask = (
      await httpJson<TaskResponse>(
        primaryApp,
        admin.jar,
        "POST",
        `/api/v1/projects/${devPrj.id}/tasks`,
        {
          title: "Child subtask in Sprint",
          parentTaskId: canonicalTask.id,
          cycleId,
        },
      )
    ).data.task;
    expect(subTask.issueKey).toBe("PRD-2");

    const whRes = await httpJson<ProjectGithubWebhookResponse>(
      primaryApp,
      admin.jar,
      "PUT",
      `/api/v1/projects/${devPrj.id}/github-webhook`,
      { repositoryFullName: "acme/prood", enabled: true, triageNewIssues: true },
    );
    expect(whRes.status).toBe(200);
    const webhookPath = whRes.data.webhook!.webhookPath;
    const webhookSecret = whRes.data.generatedSecret!;

    const issue70Payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/prood" },
      issue: {
        number: 70,
        title: "GitHub ingested duplicate candidate",
        body: "Reported externally",
        state: "open",
        html_url: "https://github.com/acme/prood/issues/70",
      },
    });
    const wh1 = await primaryApp.request(`http://prood.test${webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "del-5bc-issue-70",
        "x-hub-signature-256": signGithubPayload(webhookSecret, issue70Payload),
      },
      body: issue70Payload,
    });
    expect(wh1.status).toBe(200);
    const wh1Json = (await wh1.json()) as GithubWebhookReceiveResponse;
    expect(wh1Json.createdTaskId).toBeTruthy();
    const triageMergedSourceId = wh1Json.createdTaskId as TaskPublicId;

    const triageMergedFetched = (
      await httpJson<TaskResponse>(
        primaryApp,
        admin.jar,
        "GET",
        `/api/v1/tasks/${triageMergedSourceId}`,
      )
    ).data.task;

    // Merge into canonicalTask (which has a lower PK/createdAt, testing PG FK ordering on restore)
    const mergeRes = await httpJson(
      primaryApp,
      admin.jar,
      "POST",
      `/api/v1/projects/${devPrj.id}/triage/${triageMergedSourceId}/decide`,
      {
        expectedVersion: triageMergedFetched.version,
        decision: "merge",
        duplicateOfTaskId: canonicalTask.id,
      },
    );
    expect(mergeRes.status).toBe(200);

    const issue71Payload = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/prood" },
      issue: {
        number: 71,
        title: "GitHub pending triage issue",
        body: "Awaiting human triage",
        state: "open",
        html_url: "https://github.com/acme/prood/issues/71",
      },
    });
    const wh2 = await primaryApp.request(`http://prood.test${webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "del-5bc-issue-71",
        "x-hub-signature-256": signGithubPayload(webhookSecret, issue71Payload),
      },
      body: issue71Payload,
    });
    expect(wh2.status).toBe(200);

    // 4. Seed Profile, OOO & H2-P1 Delegation (PR 41)
    const profRes = await httpJson<UserProfileResponse>(
      primaryApp,
      admin.jar,
      "PATCH",
      `/api/v1/me/profile?workspaceId=${wsId}`,
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          primaryApp, admin.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        displayName: "Admin Restored",
        title: "Principal Architect",
        department: "Core Systems",
        timezone: "Asia/Tokyo",
        bio: "Backup verification account",
        avatarColor: "emerald",
      },
    );
    expect(profRes.status).toBe(200);

    const oooRes = await httpJson<UpdateUserOutOfOfficeResponse>(
      primaryApp,
      admin.jar,
      "PUT",
      "/api/v1/me/out-of-office",
      {
        expectedUpdatedAt: (await httpJson<{profile: {updatedAt: string}}>(
          primaryApp, admin.jar, "GET", "/api/v1/me/profile",
        )).data.profile.updatedAt,
        enabled: true,
        startsAt: "2026-12-08T09:00:00.000Z",
        endsAt: "2026-12-20T18:00:00.000Z",
        message: "Year-end offsite",
        workspaceId: wsId,
        delegateApprovalsToUserId: member.userId,
      },
    );
    expect(oooRes.status).toBe(200);
    expect(oooRes.data.delegationId).toBeTruthy();

    // Capture exact Stage 5B pre-backup table row counts (every count must be > 0).
    const preBackupCounts = await collectStage5bTableCounts(primaryDb);
    for (const [tableName, count] of Object.entries(preBackupCounts)) {
      expect(count, `expected non-zero pre-backup count for ${tableName}`).toBeGreaterThan(0);
    }

    // Encrypted backup -> wrong-key failure check -> encrypted restore + finalizeRestore
    const backupKey = parseBackupKeyMaterial(randomBytes(32));
    const wrongKey = parseBackupKeyMaterial(randomBytes(32));
    const archivePath = join(tempDir, `stage5b-${driver}.prood.bak`);

    let restoredDb: KyselyBackedDatabaseClient;
    if (driver === "sqlite") {
      const backupOut = await backupSqliteDatabase({
        sourcePath: primarySqlitePath!,
        outputPath: archivePath,
        encryptionKey: backupKey,
      });
      expect(backupOut.encrypted).toBe(true);
      expect(backupOut.schemaVersion).toBe(86);

      await expect(
        restoreSqliteDatabase({
          inputPath: archivePath,
          targetPath: join(tempDir, "bad-key.sqlite"),
          decryptionKey: wrongKey,
        }),
      ).rejects.toThrow(/decryption failed/i);

      const restoredPath = join(tempDir, "restored-5b.sqlite");
      const restoreOut = await restoreSqliteDatabase({
        inputPath: archivePath,
        targetPath: restoredPath,
        decryptionKey: backupKey,
      });
      expect(restoreOut.encrypted).toBe(true);
      restoredDb = createSqliteDatabase({ filePath: restoredPath });
      cleanups.push(async () => restoredDb.close());
    } else {
      const exported = await exportPostgresSchemaSnapshot({
        connectionString: pgUrl!,
        schema: primarySchema!,
        outputPath: archivePath,
        encryptionKey: backupKey,
      });
      expect(exported.encrypted).toBe(true);
      expect(exported.schemaVersion).toBe(86);

      const badSchema = `s5bc_bad_${Date.now().toString(36)}`;
      await expect(
        importPostgresSchemaSnapshot({
          connectionString: pgUrl!,
          schema: badSchema,
          inputPath: archivePath,
          decryptionKey: wrongKey,
        }),
      ).rejects.toThrow(/decryption failed/i);

      const restoredSchema = `s5bc_rst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      const imported = await importPostgresSchemaSnapshot({
        connectionString: pgUrl!,
        schema: restoredSchema,
        inputPath: archivePath,
        decryptionKey: backupKey,
      });
      expect(imported.encrypted).toBe(true);
      expect(imported.schemaVersion).toBe(86);
      restoredDb = createPostgresDatabase({
        connectionString: pgUrl!,
        schema: restoredSchema,
      });
      cleanups.push(async () => {
        await restoredDb.close();
        await dropPostgresSchema(pgUrl!, restoredSchema);
      });
    }

    const postRestoreMigrate = await restoredDb.migrate();
    expect(postRestoreMigrate.currentVersion).toBe(86);
    expect(postRestoreMigrate.appliedVersions).toEqual([]);

    const realtimeUc = createRealtimeUseCases({
      uow: restoredDb.uow,
      clock,
      idGenerator: createSystemIdGenerator(),
    });
    const finalized = await realtimeUc.finalizeRestore();
    expect(finalized.epoch).toBeTruthy();

    // Close primary DB before serving exclusively from restored DB.
    await primaryDb.close();

    // Exact Stage 5B table count parity after restore.
    const postRestoreCounts = await collectStage5bTableCounts(restoredDb);
    expect(postRestoreCounts).toEqual(preBackupCounts);

    // Boot fresh HTTP app against restored DB and sign in as admin + member.
    const restoredApp = buildAppForDb(restoredDb, driver, clock);
    const restoredAdmin = await signUpOrSignIn(
      restoredApp,
      restoredDb,
      "admin-5bc@example.com",
      "Admin Restored",
      { signUp: false },
    );

    // A. Custom Fields REST parity
    const taskAfter = await httpJson<TaskResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/tasks/${canonicalTask.id}`,
    );
    expect(taskAfter.status).toBe(200);
    expect(taskAfter.data.task.cycleId).toBe(cycleId);
    expect(taskAfter.data.task.customFields).toEqual({
      [textCf.id]: "EXT-42",
      [numCf.id]: 5,
      [singleCf.id]: singleCf.options[0]!.id,
      [multiCf.id]: [multiCf.options[0]!.id, multiCf.options[2]!.id],
      [userCf.id]: member.userId,
    });

    // B. Portfolios & Capacity REST parity
    const ptfList = await httpJson<PortfolioListResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/portfolios`,
    );
    expect(ptfList.status).toBe(200);
    expect(ptfList.data.portfolios[0]?.id).toBe(portfolioId);
    expect(ptfList.data.portfolios[0]?.projectIds).toEqual([devPrj.id, privPrj.id]);

    const rollup = await httpJson<PortfolioRollupResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/portfolios/${portfolioId}/rollup?asOfDate=2026-12-08`,
    );
    expect(rollup.status).toBe(200);
    expect(rollup.data.projects).toHaveLength(2);

    const capsAfter = await httpJson<UserCapacityListResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/capacities`,
    );
    expect(capsAfter.status).toBe(200);
    const memberCap = capsAfter.data.capacities.find((c) => c.userId === member.userId);
    expect(memberCap).toMatchObject({
      weeklyCapacityTasks: 8,
      weeklyCapacityHours: 32,
      defaultTaskHours: 4,
      isCustom: true,
    });

    const workload = await httpJson<WorkspaceWorkloadResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/workspaces/${wsId}/workload?asOfDate=2026-12-08`,
    );
    expect(workload.status).toBe(200);
    expect(workload.data.members.some((m) => m.userId === member.userId)).toBe(true);

    // C. Dev Flow Cycles, Triage Queue, Merge target & GitHub links
    const cyclesAfter = await httpJson<ProjectCycleListResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/projects/${devPrj.id}/cycles`,
    );
    expect(cyclesAfter.status).toBe(200);
    expect(cyclesAfter.data.cycles[0]?.id).toBe(cycleId);

    const triageMergedAfter = await httpJson<TaskResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/tasks/${triageMergedSourceId}`,
    );
    expect(triageMergedAfter.status).toBe(200);
    expect(triageMergedAfter.data.task.triageState).toBe("merged");
    expect(triageMergedAfter.data.task.triageMergedIntoTaskId).toBe(canonicalTask.id);

    const pendingTriage = await httpJson<TriageListResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/projects/${devPrj.id}/triage`,
    );
    expect(pendingTriage.status).toBe(200);
    expect(
      pendingTriage.data.tasks.some(
        (t) => t.title === "[GH #71] GitHub pending triage issue",
      ),
    ).toBe(true);

    const ghLinksBefore = await httpJson<TaskGithubLinkListResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/tasks/${triageMergedSourceId}/github-links`,
    );
    expect(ghLinksBefore.status).toBe(200);
    expect(ghLinksBefore.data.links).toHaveLength(1);

    // D. Encrypted GitHub webhook secret decrypts after restore:
    //    1) Replaying backed-up delivery ID deduplicates cleanly
    const replayRes = await restoredApp.request(`http://prood.test${webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "issues",
        "x-github-delivery": "del-5bc-issue-70",
        "x-hub-signature-256": signGithubPayload(webhookSecret, issue70Payload),
      },
      body: issue70Payload,
    });
    expect(replayRes.status).toBe(200);
    expect(((await replayRes.json()) as GithubWebhookReceiveResponse).replayed).toBe(true);

    //    2) New signed webhook delivery links PR #101 to PRD-1
    const newPrPayload = JSON.stringify({
      action: "opened",
      repository: { full_name: "acme/prood" },
      pull_request: {
        number: 101,
        title: "PRD-1 Post-restore webhook PR",
        body: "Closes PRD-1",
        state: "open",
        draft: false,
        merged: false,
        html_url: "https://github.com/acme/prood/pull/101",
        head: { ref: "feat/prd-1-restored" },
      },
    });
    const newWh = await restoredApp.request(`http://prood.test${webhookPath}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-github-event": "pull_request",
        "x-github-delivery": "del-5bc-pr-101-post-restore",
        "x-hub-signature-256": signGithubPayload(webhookSecret, newPrPayload),
      },
      body: newPrPayload,
    });
    expect(newWh.status).toBe(200);
    const newWhJson = (await newWh.json()) as GithubWebhookReceiveResponse;
    expect(newWhJson.replayed).toBe(false);
    expect(newWhJson.matchedTaskIds).toContain(canonicalTask.id);

    const canonLinks = await httpJson<TaskGithubLinkListResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/tasks/${canonicalTask.id}/github-links`,
    );
    expect(canonLinks.status).toBe(200);
    expect(canonLinks.data.links.some((l) => l.number === 101)).toBe(true);

    // E. Issue key sequence continues without collision after restore (PRD-1..4 exist -> PRD-5)
    const nextTask = await httpJson<TaskResponse>(
      restoredApp,
      restoredAdmin.jar,
      "POST",
      `/api/v1/projects/${devPrj.id}/tasks`,
      { title: "Post-restore sequence task" },
    );
    expect(nextTask.status).toBe(201);
    expect(nextTask.data.task.issueKey).toBe("PRD-5");

    // F. Profile, OOO & H2-P1 Delegation REST parity
    const meProfile = await httpJson<UserProfileResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/me/profile?workspaceId=${wsId}`,
    );
    expect(meProfile.status).toBe(200);
    expect(meProfile.data.profile).toMatchObject({
      displayName: "Admin Restored",
      title: "Principal Architect",
      department: "Core Systems",
      timezone: "Asia/Tokyo",
      avatarColor: "emerald",
    });
    expect(meProfile.data.profile.outOfOffice).toMatchObject({
      enabled: true,
      message: "Year-end offsite",
      status: "active",
    });

    const delegList = await httpJson<ListApprovalDelegationsResponse>(
      restoredApp,
      restoredAdmin.jar,
      "GET",
      `/api/v1/approval-delegations?workspaceId=${wsId}`,
    );
    expect(delegList.status).toBe(200);
    expect(
      delegList.data.granted.some(
        (d) =>
          d.id === oooRes.data.delegationId &&
          d.toUserId === member.userId &&
          d.status === "active",
      ),
    ).toBe(true);
  });
});
