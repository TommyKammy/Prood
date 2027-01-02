import { fixtureWrite } from "../fixture-submission.js";
import { guardRejectedWrite } from "./rejected-write.js";
import { assertRecoveryReady } from "@prood/persistence-common";
import { exportRecovery } from "@prood/worker";
import { randomBytes } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
  ApplyProjectTemplateResponse,
  BriefingResponse,
  CreateWorkspaceResponse,
  CustomFieldDefinitionResponse,
  DbDriverKind,
  InvestmentResponse,
  InvestmentWorkflowResponse,
  PersonalListsResponse,
  PlanningResponse,
  PortfolioListResponse,
  PortfolioResponse,
  ProjectOverviewResponse,
  ProjectResponse,
  ProjectSectionResponse,
  ProjectTemplateResponse,
  ProjectTemplateVersionListResponse,
  ProjectViewTabListResponse,
  TaskCustomFieldValuesResponse,
  TaskListResponse,
  TaskResponse,
  TaskTimelineListResponse,
  WorkspaceAiSettingsResponse,
  WorkspaceCustomFieldResponse,
} from "@prood/contracts";
import {
  newInvestmentPlan,
  PROJECT_TAB_KEYS,
  type AuditActorContext,
  type UserId,
} from "@prood/domain";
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
  POSTGRES_MIGRATIONS,
} from "@prood/persistence-postgres";
import {
  backupSqliteDatabase,
  createSqliteDatabase,
  restoreSqliteDatabase,
  SQLITE_MIGRATIONS,
} from "@prood/persistence-sqlite";
import {
  createApp,
  runBackupCli,
  runRestoreCli,
} from "@prood/server";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-v62-backup-restore-auth-secret-32c";
const CIPHER_KEY = "prood-v62-backup-restore-cipher-key-32ch";
const AI_SECRET_API_KEY = "sk-v62-secret-test-key";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn();
  }
});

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
    timelineHistory: {
      newer: true,
      summary: true,
      navigation: true,
      bookmark: true,
    },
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
  const me = await httpJson<{ user: { id: UserId } }>(
    app,
    jar,
    "GET",
    "/api/v1/me",
  );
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

describe(`Schema v62 backup, restore, and v46->v62 upgrade verification (${targetDb})`, () => {
  it(
    "preserves all v47-v62 tables, Phase 27 AI gateway settings, constraints, and CLI restore finalize across encrypted backup/restore",
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), `prood-v62-br-${targetDb}-`));
      cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

      let nowMs = Date.parse("2026-12-08T09:00:00.000Z");
      const clock = { now: () => new Date(nowMs) };

      let primaryDb: KyselyBackedDatabaseClient;
      let primarySqlitePath: string | undefined;
      let pgUrl: string | undefined;
      let primarySchema: string | undefined;

      if (targetDb === "sqlite") {
        primarySqlitePath = join(tempDir, "primary.sqlite");
        primaryDb = createSqliteDatabase({ filePath: primarySqlitePath });
        cleanups.push(async () => primaryDb.close().catch(() => undefined));
      } else {
        pgUrl = process.env.DATABASE_URL;
        if (!pgUrl) throw new Error("DATABASE_URL is required for postgres tests");
        primarySchema = `prood_v62_src_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        await createPostgresSchema(pgUrl, primarySchema);
        primaryDb = createPostgresDatabase({
          connectionString: pgUrl,
          schema: primarySchema,
        });
        cleanups.push(async () => {
          await primaryDb.close().catch(() => undefined);
          await dropPostgresSchema(pgUrl!, primarySchema!).catch(() => undefined);
        });
      }

      const initMig = await primaryDb.migrate();
      expect(initMig.currentVersion).toBe(90);
      await primaryDb.uow.run(async (repos) => {
        await repos.instanceSettings.update({
          signupMode: "allowed_domains",
          allowedDomains: ["example.com"],
          updatedAt: clock.now().toISOString(),
        });
      });

      const app = buildAppForDb(primaryDb, targetDb, clock);
      const admin = await signUpOrSignIn(
        app,
        primaryDb,
        "v62-admin@example.com",
        "V62 Admin",
        { signUp: true, isInstanceAdmin: true },
      );
      const member = await signUpOrSignIn(
        app,
        primaryDb,
        "v62-member@example.com",
        "V62 Member",
        { signUp: true },
      );
      const approver = await signUpOrSignIn(
        app,
        primaryDb,
        "v62-approver@example.com",
        "V62 Approver",
        { signUp: true },
      );

      const wsRes = await httpJson<CreateWorkspaceResponse>(
        app,
        admin.jar,
        "POST",
        "/api/v1/workspaces",
        { name: "V62 Verify WS", slug: "v62-verify-ws" },
      );
      expect(wsRes.status).toBe(201);
      const wsId = wsRes.data.workspace.id;
      const wsRoot = `/api/v1/workspaces/${wsId}`;

      await primaryDb.uow.run(async (repos) => {
        await repos.memberships.create({
          id: createSystemIdGenerator().next("mbr"),
          workspaceId: wsId,
          userId: member.userId,
          role: "member",
          createdAt: clock.now().toISOString(),
        });
        await repos.memberships.create({
          id: createSystemIdGenerator().next("mbr"),
          workspaceId: wsId,
          userId: approver.userId,
          role: "member",
          createdAt: clock.now().toISOString(),
        });
      });

      // Projects A & B with sections
      const projARes = await httpJson<ProjectResponse>(
        app,
        admin.jar,
        "POST",
        `${wsRoot}/projects`,
        { name: "Alpha Launch", visibility: "workspace" },
      );
      expect(projARes.status).toBe(201);
      const projectA = projARes.data.project;

      const projBRes = await httpJson<ProjectResponse>(
        app,
        admin.jar,
        "POST",
        `${wsRoot}/projects`,
        { name: "Beta Shared", visibility: "workspace" },
      );
      expect(projBRes.status).toBe(201);
      const projectB = projBRes.data.project;

      const secARes = await httpJson<ProjectSectionResponse>(
        app,
        admin.jar,
        "POST",
        `/api/v1/projects/${projectA.id}/sections`,
        { name: "Build" },
      );
      expect(secARes.status).toBe(201);
      const secA = secARes.data.section;

      const secBRes = await httpJson<ProjectSectionResponse>(
        app,
        admin.jar,
        "POST",
        `/api/v1/projects/${projectB.id}/sections`,
        { name: "Shared Inbox" },
      );
      expect(secBRes.status).toBe(201);
      const secB = secBRes.data.section;

      // Task T1 (v49 estimateHours) + comment C1 (v57 timeline_task_events / outbox)
      const taskRes = await httpJson<TaskResponse>(
        app,
        admin.jar,
        "POST",
        `/api/v1/projects/${projectA.id}/tasks`,
        {
          title: "Launch Readiness",
          sectionId: secA.id,
          assigneeId: member.userId,
          startOn: "2026-12-08",
          dueOn: "2026-12-15",
          estimateHours: 8,
        },
      );
      expect(taskRes.status).toBe(201);
      let taskVersion = taskRes.data.task.version;
      const t1 = taskRes.data.task;

      const commentRes = await httpJson<{ comment: { id: string } }>(
        app,
        admin.jar,
        "POST",
        `/api/v1/tasks/${t1.id}/comments?workspaceId=${wsId}`,
        { body: "Pre-backup checkpoint comment" },
      );
      expect(commentRes.status).toBe(201);
      const commentId = commentRes.data.comment.id;

      // v47: task_project_placements
      const placementRes = await httpJson<{ changed: boolean }>(
        app,
        admin.jar,
        "POST",
        `/api/v1/tasks/${t1.id}/placements`,
        {
          action: "add",
          projectId: projectB.id,
          sectionId: secB.id,
          expectedVersion: taskVersion,
        },
      );
      expect(placementRes.status).toBe(200);
      expect(placementRes.data.changed).toBe(true);
      const afterPlacement = await httpJson<TaskResponse>(
        app,
        admin.jar,
        "GET",
        `/api/v1/tasks/${t1.id}`,
      );
      taskVersion = afterPlacement.data.task.version;

      // v48: personal_lists
      const personalListRes = await httpJson<PersonalListsResponse>(
        app,
        admin.jar,
        "PUT",
        `${wsRoot}/me/personal-lists`,
        { userId: admin.userId, kind: "home", revision: 0, items: ["tasks", "projects"] },
      );
      expect(personalListRes.status).toBe(200);

      // v49/v50/v54: work log (actual_hours + work_logs_json) + project_planning
      const workLogRes = await httpJson<TaskResponse>(
        app,
        member.jar,
        "PATCH",
        `/api/v1/tasks/${t1.id}`,
        {
          expectedVersion: taskVersion,
          workLog: { id: "entry_v6200001", date: "2026-12-08", hours: 2.5 },
        },
      );
      expect(workLogRes.status).toBe(200);
      expect(workLogRes.data.task.actualHours).toBe(2.5);

      const planningReportRes = await httpJson(
        app,
        admin.jar,
        "PUT",
        `/api/v1/projects/${projectA.id}/planning`,
        {
          revision: 0,
          action: "publish",
          progress: "On track for v62",
          health: "on_track",
          concerns: "",
          next: "Run restore rehearsal",
        },
      );
      expect(planningReportRes.status).toBe(200);

      // v51/v52/v53/v55: portfolios, archived portfolio, investment comparisons/workflows, briefings
      const p1Res = await httpJson<PortfolioResponse>(
        app,
        admin.jar,
        "POST",
        `${wsRoot}/portfolios`,
        { name: "Core Portfolio", projectIds: [projectA.id] },
      );
      expect(p1Res.status).toBe(201);
      const p1 = p1Res.data.portfolio;

      const p2Res = await httpJson<PortfolioResponse>(
        app,
        admin.jar,
        "POST",
        `${wsRoot}/portfolios`,
        { name: "Reusable Name", projectIds: [] },
      );
      expect(p2Res.status).toBe(201);
      const p2 = p2Res.data.portfolio;

      let itemSeq = 0;
      const plan = newInvestmentPlan(admin.userId, () => String(++itemSeq));
      plan.readers = [member.userId, approver.userId];
      plan.recommended = "2";
      plan.rationale = "V62 restore proposal";
      plan.items.push({
        id: "core",
        name: "Core Initiative",
        fixed: true,
        cost: 4000,
        days: [],
        benefit: "Reliability",
        proposer: "Admin",
        projectId: projectA.id,
      });
      const invCompRes = await httpJson<InvestmentResponse>(
        app,
        admin.jar,
        "PUT",
        `${wsRoot}/portfolios/${p1.id}/investments/2026-Q4`,
        { plan, revision: 0 },
      );
      expect(invCompRes.status).toBe(200);

      const invWfRes = await httpJson<InvestmentWorkflowResponse>(
        app,
        admin.jar,
        "PUT",
        `${wsRoot}/portfolios/${p1.id}/investments/2026-Q4/workflow`,
        {
          action: "submit",
          version: 0,
          revision: 1,
          reviewer: member.userId,
          approver: approver.userId,
        },
      );
      expect(invWfRes.status).toBe(200);

      const briefingMeta = await httpJson<BriefingResponse>(
        app,
        admin.jar,
        "GET",
        `${wsRoot}/portfolios/${p1.id}/briefings`,
      );
      expect(briefingMeta.status).toBe(200);
      const briefingWeek = briefingMeta.data.week;
      const briefingPreview = await httpJson<BriefingResponse>(
        app,
        admin.jar,
        "PUT",
        `${wsRoot}/portfolios/${p1.id}/briefings`,
        {
          mode: "content",
          action: "preview",
          week: briefingWeek,
          revision: 0,
          readers: [member.userId],
          projects: [projectA.id],
          notes: { changes: "v62 launch", concerns: "", decisions: "Verify restore" },
          owner: admin.userId,
          due: "2027-01-10",
        },
      );
      expect(briefingPreview.status).toBe(200);
      const briefingPublish = await httpJson<BriefingResponse>(
        app,
        admin.jar,
        "PUT",
        `${wsRoot}/portfolios/${p1.id}/briefings`,
        {
          mode: "content",
          action: "publish",
          pins: briefingPreview.data.preview!.pins,
          week: briefingWeek,
          revision: 0,
          readers: [member.userId],
          projects: [projectA.id],
          notes: { changes: "v62 launch", concerns: "", decisions: "Verify restore" },
          owner: admin.userId,
          due: "2027-01-10",
        },
      );
      expect(briefingPublish.status).toBe(200);

      // Archive P2 and create active P3 with identical name (exercises v53 partial unique index)
      const archiveP2Res = await httpJson<PortfolioResponse>(
        app,
        admin.jar,
        "PATCH",
        `${wsRoot}/portfolios/${p2.id}`,
        { expectedVersion: p2.version, archived: true },
      );
      expect(archiveP2Res.status).toBe(200);
      expect(archiveP2Res.data.portfolio.archivedAt).toBeTruthy();

      const p3Res = await httpJson<PortfolioResponse>(
        app,
        admin.jar,
        "POST",
        `${wsRoot}/portfolios`,
        { name: "Reusable Name", projectIds: [] },
      );
      expect(p3Res.status).toBe(201);
      const p3 = p3Res.data.portfolio;

      // v56/v61: workspace_custom_fields + library adoption + task value with updated_by
      const libFieldRes = await httpJson<WorkspaceCustomFieldResponse>(
        app,
        admin.jar,
        "POST",
        `${wsRoot}/custom-fields`,
        { name: "Story Points", fieldType: "number", unit: "pts" },
      );
      expect(libFieldRes.status).toBe(201);
      const libField = libFieldRes.data.field;

      const adoptedRes = await httpJson<CustomFieldDefinitionResponse>(
        app,
        admin.jar,
        "POST",
        `/api/v1/projects/${projectA.id}/custom-fields`,
        { libraryFieldId: libField.id },
      );
      expect(adoptedRes.status).toBe(201);
      const adoptedField = adoptedRes.data.field;

      const cfValRes = await httpJson<TaskCustomFieldValuesResponse>(
        app,
        member.jar,
        "PUT",
        `/api/v1/tasks/${t1.id}/custom-fields`,
        { expectedTaskVersion: workLogRes.data.task.version, values: { [adoptedField.id]: 13 } },
      );
      expect(cfValRes.status).toBe(200);

      // v57/v59: timeline_task_events + task_timeline_bookmarks
      const timelineRes = await httpJson<TaskTimelineListResponse>(
        app,
        member.jar,
        "GET",
        `/api/v1/tasks/${t1.id}/timeline?workspaceId=${wsId}`,
      );
      expect(timelineRes.status).toBe(200);
      expect(timelineRes.data.page.entries.length).toBeGreaterThanOrEqual(1);

      const bmInit = await httpJson<{ accessVersion: string; revision: number }>(
        app,
        member.jar,
        "GET",
        `/api/v1/tasks/${t1.id}/timeline/bookmark?workspaceId=${wsId}`,
      );
      expect(bmInit.status).toBe(200);
      const bmPut = await httpJson<{ revision: number; target: { entryId: string; projectionVersion: number } | null }>(
        app,
        member.jar,
        "PUT",
        `/api/v1/tasks/${t1.id}/timeline/bookmark?workspaceId=${wsId}`,
        {
          accessVersion: bmInit.data.accessVersion,
          expectedRevision: 0,
          operationId: "bm_v62_op_1",
          target: { entryId: commentId, projectionVersion: 1 },
        },
      );
      expect(bmPut.status).toBe(200);
      expect(bmPut.data.revision).toBe(1);

      // v58: project_tab_settings (shared + personal)
      const tabsInitAdmin = await httpJson<ProjectViewTabListResponse>(
        app,
        admin.jar,
        "GET",
        `/api/v1/projects/${projectA.id}/views`,
      );
      expect(tabsInitAdmin.status).toBe(200);
      const sharedTabsRes = await httpJson(
        app,
        admin.jar,
        "PUT",
        `/api/v1/projects/${projectA.id}/views/settings`,
        {
          expectedRevision: tabsInitAdmin.data.settings!.revision,
          scope: "shared",
          layout: {
            order: ["board", "list", ...PROJECT_TAB_KEYS.filter((k) => k !== "board" && k !== "list")],
            hidden: [],
            defaultKey: "board",
          },
        },
      );
      expect(sharedTabsRes.status).toBe(200);

      const tabsInitMember = await httpJson<ProjectViewTabListResponse>(
        app,
        member.jar,
        "GET",
        `/api/v1/projects/${projectA.id}/views`,
      );
      expect(tabsInitMember.status).toBe(200);
      const personalTabsRes = await httpJson(
        app,
        member.jar,
        "PUT",
        `/api/v1/projects/${projectA.id}/views/settings`,
        {
          expectedRevision: tabsInitMember.data.settings!.revision,
          scope: "personal",
          layout: {
            order: ["timeline", "list", ...PROJECT_TAB_KEYS.filter((k) => k !== "timeline" && k !== "list")],
            hidden: ["calendar"],
            defaultKey: "timeline",
          },
        },
      );
      expect(personalTabsRes.status).toBe(200);

      // v60: project_overviews
      const verifyInitialOverview = await guardRejectedWrite(primaryDb, ["project_overviews", "projects"]);
      expect((await httpJson(app, admin.jar, "PUT", `/api/v1/projects/${projectA.id}/overview`, {
        startDate: null, dueDate: null, goals: [], successCriteria: [], resources: [],
      })).status).toBe(400);
      await verifyInitialOverview();
      const overviewRes = await httpJson<ProjectOverviewResponse>(
        app,
        admin.jar,
        "PUT",
        `/api/v1/projects/${projectA.id}/overview`,
        {
          expectedRevision: 0,
          startDate: "2026-12-01",
          dueDate: "2026-12-31",
          goals: [{ id: "g1", title: "Zero-loss v62 restore", detail: "Full round-trip", achieved: true }],
          successCriteria: [{ id: "c1", text: "SQLite, PG16, PG18 green", target: "100%", met: true }],
          resources: [],
        },
      );
      expect(overviewRes.status).toBe(200);
      expect(overviewRes.data.overview.revision).toBe(1);

      // v62: project_templates versioning + projects.source_template_id/source_template_version
      const tplCreateRes = await httpJson<ProjectTemplateResponse>(
        app,
        admin.jar,
        "POST",
        `${wsRoot}/project-templates`,
        {
          name: "V62 Blueprint",
          description: "Initial v1",
          visibility: "workspace",
          sourceProjectId: projectA.id,
          includeTasks: true,
          includeCustomFields: true,
          includeViewTabs: false,
          includeDependencies: false,
          includeAutomations: false,
          changeNote: "Initial blueprint",
        },
      );
      expect(tplCreateRes.status).toBe(201);
      const tpl = tplCreateRes.data.template;

      const tplUpdateRes = await httpJson<ProjectTemplateResponse>(
        app,
        admin.jar,
        "PATCH",
        `/api/v1/project-templates/${tpl.id}`,
        {
          description: "Updated v2",
          changeNote: "Second revision",
          expectedVersion: tpl.version,
        },
      );
      expect(tplUpdateRes.status).toBe(200);
      expect(tplUpdateRes.data.template.latestVersion).toBe(2);

      const tplApplyRes = await httpJson<ApplyProjectTemplateResponse>(
        app,
        admin.jar,
        "POST",
        `${wsRoot}/project-templates/${tpl.id}/apply`,
        {
          name: "Project C From Tpl v2",
          visibility: "workspace",
          templateVersion: 2,
        },
      );
      expect(tplApplyRes.status).toBe(201);
      const projectC = tplApplyRes.data.project;
      expect(projectC.sourceTemplateId).toBe(tpl.id);
      expect(projectC.sourceTemplateVersion).toBe(2);

      // Phase 27 AI Gateway encrypted settings
      const aiPatchRes = await httpJson<WorkspaceAiSettingsResponse>(
        app,
        admin.jar,
        "PATCH",
        `${wsRoot}/ai/settings`,
        {
          enabled: true,
          providerKind: "openai_compatible",
          baseUrl: "https://api.openai.com/v1",
          apiKey: AI_SECRET_API_KEY,
          models: {
            task_summary: "gpt-4o-mini",
            note_draft: "gpt-4o-mini",
            search_assist: "gpt-4o-mini",
            automation_rule_draft: "gpt-4o-mini",
          },
          monthlyBudgetMicros: 2_000_000,
          monthlyTokenLimit: 500_000,
        },
      );
      expect(aiPatchRes.status).toBe(200);

      // Seed stale worker lease in outbox_events + stale in_progress row in ai_execution_logs
      const staleOutboxId = createSystemIdGenerator().next("out");
      const staleAiLogId = createSystemIdGenerator().next("evt").replace("evt_", "aie_");
      const nowIso = clock.now().toISOString();
      const futureIso = new Date(nowMs + 60_000).toISOString();

      await primaryDb.kysely
        .insertInto("outbox_events")
        .values({
          id: staleOutboxId,
          event_id: createSystemIdGenerator().next("evt"),
          schema_version: 1,
          workspace_id: wsId,
          project_id: projectA.id,
          event_type: "task.updated",
          action: "task.update",
          outcome: "succeeded",
          actor_user_id: admin.userId,
          actor_type: "user",
          channel: "web",
          target_type: "task",
          target_id: t1.id,
          reason_code: null,
          payload_json: JSON.stringify({ taskId: t1.id }),
          occurred_at: nowIso,
          delivery_status: "leased",
          attempts: 1,
          next_attempt_at: nowIso,
          lease_owner: "wrk_v62_stale",
          lease_expires_at: futureIso,
          last_error: null,
          delivered_at: null,
          created_at: nowIso,
        })
        .execute();

      await primaryDb.kysely
        .insertInto("ai_execution_logs")
        .values({
          id: staleAiLogId,
          workspace_id: wsId,
          project_id: projectA.id,
          actor_user_id: admin.userId,
          purpose: "task_summary",
          model: "gpt-4o-mini",
          target_type: "task",
          target_id: t1.id,
          outcome: "in_progress",
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
          estimated_cost_micros: 0,
          result_note_id: null,
          result_proposal_id: null,
          error_code: null,
          lease_expires_at: futureIso,
          created_at: nowIso,
        })
        .execute();

      // v63: seed task_followers + new inbox_items kind & dedupe_key + in_app_kinds_json
      await primaryDb.kysely
        .insertInto("inbox_items")
        .values({
          id: "ibx_0000000000000000000000063a",
          workspace_id: wsId,
          recipient_user_id: member.userId,
          kind: "due_soon",
          actor_user_id: null,
          project_id: projectA.id,
          task_id: t1.id,
          comment_id: null,
          approval_id: null,
          title: t1.title,
          body_preview: "2026-12-09",
          read_at: null,
          archived_at: null,
          dedupe_key: `due_soon:${t1.id}:2026-12-09:${member.userId}`,
          created_at: nowIso,
        })
        .execute();
      await primaryDb.kysely
        .insertInto("task_followers")
        .values({
          task_id: t1.id,
          workspace_id: wsId,
          user_id: approver.userId,
          state: "unfollowed",
          source: "manual",
          added_by_user_id: approver.userId,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .onConflict((oc) =>
          oc.columns(["task_id", "user_id"]).doUpdateSet({
            state: "unfollowed",
            source: "manual",
            updated_at: nowIso,
          }),
        )
        .execute();
      await primaryDb.kysely
        .insertInto("user_notification_preferences")
        .values({
          workspace_id: wsId,
          user_id: member.userId,
          delivery_mode: "immediate",
          digest_hour: 9,
          content_policy: "standard",
          kinds_json: JSON.stringify({
            task_assigned: true,
            mention: true,
            comment: true,
            due_reminder: true,
            approval_requested: true,
            approval_decided: true,
            stalled_task: true,
          }),
          in_app_kinds_json: JSON.stringify({ due_changed: false, comment: false }),
          bounced_at: null,
          bounce_reason: null,
          bounce_count: 0,
          delivery_stopped: 0,
          updated_at: nowIso,
        })
        .onConflict((oc) =>
          oc.columns(["workspace_id", "user_id"]).doUpdateSet({
            in_app_kinds_json: JSON.stringify({ due_changed: false, comment: false }),
          }),
        )
        .execute();

      // v64: task_reactions and task_comment_reactions
      await primaryDb.kysely
        .insertInto("task_reactions")
        .values({
          task_id: t1.id,
          workspace_id: wsId,
          user_id: member.userId,
          emoji: "thumbs_up",
          created_at: nowIso,
        })
        .execute();
      await primaryDb.kysely
        .insertInto("task_comment_reactions")
        .values({
          comment_id: commentId,
          task_id: t1.id,
          workspace_id: wsId,
          user_id: approver.userId,
          emoji: "rocket",
          created_at: nowIso,
        })
        .execute();
      // v66: project_messages, replies, reactions, and project_message inbox item
      const v66MsgId = createSystemIdGenerator().next("msg");
      const v66ReplyId = createSystemIdGenerator().next("mry");
      const v66InboxId = createSystemIdGenerator().next("ibx");
      await primaryDb.kysely
        .insertInto("project_messages")
        .values({
          id: v66MsgId,
          workspace_id: wsId,
          project_id: projectA.id,
          author_user_id: admin.userId,
          title: "V66 Kickoff",
          body: "Hello **world**",
          pinned_at: nowIso,
          pinned_by_user_id: admin.userId,
          converted_task_id: t1.id,
          version: 1,
          created_at: nowIso,
          updated_at: nowIso,
          deleted_at: null,
        })
        .execute();
      await primaryDb.kysely
        .insertInto("project_message_replies")
        .values({
          id: v66ReplyId,
          message_id: v66MsgId,
          workspace_id: wsId,
          project_id: projectA.id,
          author_user_id: member.userId,
          body: "Looks good!",
          converted_task_id: null,
          version: 1,
          created_at: nowIso,
          updated_at: nowIso,
          deleted_at: null,
        })
        .execute();
      await primaryDb.kysely
        .insertInto("project_message_reactions")
        .values({
          message_id: v66MsgId,
          workspace_id: wsId,
          user_id: member.userId,
          emoji: "celebrate",
          created_at: nowIso,
        })
        .execute();
      await primaryDb.kysely
        .insertInto("project_message_reply_reactions")
        .values({
          reply_id: v66ReplyId,
          message_id: v66MsgId,
          workspace_id: wsId,
          user_id: admin.userId,
          emoji: "check",
          created_at: nowIso,
        })
        .execute();
      await primaryDb.kysely
        .insertInto("inbox_items")
        .values({
          id: v66InboxId,
          workspace_id: wsId,
          recipient_user_id: admin.userId,
          kind: "project_message",
          actor_user_id: member.userId,
          project_id: projectA.id,
          task_id: null,
          comment_id: null,
          approval_id: null,
          message_id: v66MsgId,
          reply_id: v66ReplyId,
          title: "V66 Kickoff",
          body_preview: "Looks good!",
          read_at: null,
          archived_at: null,
          dedupe_key: `v66_br:${v66ReplyId}`,
          created_at: nowIso,
        })
        .execute();
      // Snapshot persisted v57 activity events before backup (distinct from comments)
      const preBackupTimelineEvents = await primaryDb.kysely
        .selectFrom("timeline_task_events")
        .select(["event_id", "task_id", "event_type"])
        .where("task_id", "=", t1.id)
        .orderBy("event_id", "asc")
        .execute();
      expect(preBackupTimelineEvents.length).toBeGreaterThanOrEqual(1);
      const createdTaskEvent = preBackupTimelineEvents.find(
        (e) => e.event_type === "task.created",
      );
      expect(createdTaskEvent).toBeTruthy();

      // Encrypted backup -> wrong key rejection -> restore -> migrate -> finalize
      const backupKeyBytes = randomBytes(32);
      const backupKey = parseBackupKeyMaterial(backupKeyBytes);
      const wrongKey = parseBackupKeyMaterial(randomBytes(32));
      const archivePath = join(tempDir, `v62-${targetDb}.prood.bak`);

      let restoredDb: KyselyBackedDatabaseClient;
      if (targetDb === "sqlite") {
        const liveRetention = await primaryDb.kysely
          .selectFrom("realtime_retention_state")
          .select("epoch")
          .where("id", "=", 1)
          .executeTakeFirst();

        const backupOut = await backupSqliteDatabase({
          sourcePath: primarySqlitePath!,
          outputPath: archivePath,
          encryptionKey: backupKey,
        });
        expect(backupOut.encrypted).toBe(true);
        expect(backupOut.schemaVersion).toBe(90);
        expect(backupOut.rotatedEpoch).toBeTruthy();
        if (liveRetention?.epoch) {
          expect(backupOut.rotatedEpoch).not.toBe(liveRetention.epoch);
        }

        await expect(
          restoreSqliteDatabase({
            inputPath: archivePath,
            targetPath: join(tempDir, "wrong-key.sqlite"),
            decryptionKey: wrongKey,
          }),
        ).rejects.toThrow(/decryption failed/i);

        const restoredPath = join(tempDir, "restored-direct.sqlite");
        const restoreOut = await restoreSqliteDatabase({
          inputPath: archivePath,
          targetPath: restoredPath,
          decryptionKey: backupKey,
        });
        expect(restoreOut.encrypted).toBe(true);
        expect(restoreOut.schemaVersion).toBe(90);

        // Also exercise CLI backup + restore finalize path end-to-end
        const keyFile = join(tempDir, "backup.key");
        writeFileSync(keyFile, backupKeyBytes.toString("hex"), { mode: 0o600 });
        chmodSync(keyFile, 0o600);
        const cliArchivePath = join(tempDir, "v62-cli.prood.bak");
        const cliTargetPath = join(tempDir, "restored-cli.sqlite");
        const journal = { PROOD_RECOVERY_DIR: join(tempDir, "recovery"), PROOD_OPERATOR_ID: "usr_01j00000000000000000000000",
          PROOD_MAINTENANCE_AUDIT_DIR: mkdtempSync(join(tempDir, "journal-")) };
        const cliBackupLines: string[] = [];
        const cliBackupCode = await runBackupCli(
          [
            "backup",
            "sqlite",
            "--source",
            primarySqlitePath!,
            "--output",
            cliArchivePath,
            "--key-file",
            keyFile,
          ],
          { env: journal, writeLine: (line) => cliBackupLines.push(line) },
        );
        expect(cliBackupCode).toBe(0);
        expect(JSON.parse(cliBackupLines[0]!).schemaVersion).toBe(90);

        await exportRecovery(primaryDb, journal);
        const cliRestoreLines: string[] = [];
        const cliRestoreCode = await runRestoreCli(
          [
            "restore",
            "sqlite",
            "--input",
            cliArchivePath,
            "--target",
            cliTargetPath,
            "--key-file",
            keyFile,
          ],
          { env: journal, clock, writeLine: (line) => cliRestoreLines.push(line) },
        );
        expect(cliRestoreCode).toBe(0);
        const cliRestoreJson = JSON.parse(cliRestoreLines[0]!) as {
          restored: boolean;
          finalized: boolean;
          finalize: { epoch: string };
        };
        expect(cliRestoreJson.restored).toBe(true);
        expect(cliRestoreJson.finalized).toBe(true);
        expect(cliRestoreJson.finalize.epoch).toBeTruthy();

        // Direct restore verification as well
        const directDb = createSqliteDatabase({ filePath: restoredPath });
        await directDb.migrate();
        const directRt = createRealtimeUseCases({
          uow: directDb.uow,
          clock,
          idGenerator: createSystemIdGenerator(),
        });
        await directRt.finalizeRestore();
        await directDb.close();

        restoredDb = createSqliteDatabase({ filePath: cliTargetPath });
        cleanups.push(async () => restoredDb.close().catch(() => undefined));
      } else {
        const exported = await exportPostgresSchemaSnapshot({
          connectionString: pgUrl!,
          schema: primarySchema!,
          outputPath: archivePath,
          encryptionKey: backupKey,
        });
        expect(exported.encrypted).toBe(true);
        expect(exported.schemaVersion).toBe(90);

        const badSchema = `prood_v62_bad_${Date.now().toString(36)}`;
        await expect(
          importPostgresSchemaSnapshot({
            connectionString: pgUrl!,
            schema: badSchema,
            inputPath: archivePath,
            decryptionKey: wrongKey,
          }),
        ).rejects.toThrow(/decryption failed/i);

        const restoredSchema = `prood_v62_rst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const imported = await importPostgresSchemaSnapshot({
          connectionString: pgUrl!,
          schema: restoredSchema,
          inputPath: archivePath,
          decryptionKey: backupKey,
        });
        expect(imported.encrypted).toBe(true);
        expect(imported.schemaVersion).toBe(90);

        restoredDb = createPostgresDatabase({
          connectionString: pgUrl!,
          schema: restoredSchema,
        });
        cleanups.push(async () => {
          await restoredDb.close().catch(() => undefined);
          await dropPostgresSchema(pgUrl!, restoredSchema).catch(() => undefined);
        });

        const postMig = await restoredDb.migrate();
        expect(postMig.currentVersion).toBe(90);
        expect(postMig.appliedVersions).toEqual([]);

        const rtUc = createRealtimeUseCases({
          uow: restoredDb.uow,
          clock,
          idGenerator: createSystemIdGenerator(),
        });
        const finalized = await rtUc.finalizeRestore();
        expect(finalized.epoch).toBeTruthy();
      }

      await primaryDb.close();

      // Verify finalizeRestore cleared stale outbox lease and interrupted AI log
      const outboxRow = await restoredDb.kysely
        .selectFrom("outbox_events")
        .select(["delivery_status", "lease_owner", "lease_expires_at"])
        .where("id", "=", staleOutboxId)
        .executeTakeFirst();
      expect(outboxRow).toEqual({
        delivery_status: "pending",
        lease_owner: null,
        lease_expires_at: null,
      });

      const aiLogRow = await restoredDb.kysely
        .selectFrom("ai_execution_logs")
        .select(["outcome", "error_code", "lease_expires_at"])
        .where("id", "=", staleAiLogId)
        .executeTakeFirst();
      expect(aiLogRow).toEqual({
        outcome: "failed",
        error_code: "RESTORE_INTERRUPTED",
        lease_expires_at: null,
      });

      // Boot fresh app against restored DB
      const restoredApp = buildAppForDb(restoredDb, targetDb, clock);
      const rAdmin = await signUpOrSignIn(
        restoredApp,
        restoredDb,
        "v62-admin@example.com",
        "V62 Admin",
        { signUp: false },
      );
      const rMember = await signUpOrSignIn(
        restoredApp,
        restoredDb,
        "v62-member@example.com",
        "V62 Member",
        { signUp: false },
      );

      // v47: placement survives in Project B
      const bTasks = await httpJson<TaskListResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `/api/v1/projects/${projectB.id}/tasks`,
      );
      expect(bTasks.status).toBe(200);
      expect(bTasks.data.placements?.some((p) => p.taskId === t1.id)).toBe(true);

      // v48: personal_lists survives & updates to revision 2
      const plAfter = await httpJson<PersonalListsResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `${wsRoot}/me/personal-lists`,
      );
      expect(plAfter.status).toBe(200);
      expect(plAfter.data.lists).toEqual([
        { kind: "home", revision: 1, items: ["tasks", "projects"] },
      ]);
      const plUpdate = await httpJson<PersonalListsResponse>(
        restoredApp,
        rAdmin.jar,
        "PUT",
        `${wsRoot}/me/personal-lists`,
        { userId: admin.userId, kind: "home", revision: 1, items: ["projects"] },
      );
      expect(plUpdate.status).toBe(200);
      expect(plUpdate.data.revision).toBe(2);

      // v49/v50/v54: estimateHours, actualHours, workLogDetails, planning survive
      const t1Detail = await httpJson<TaskResponse>(
        restoredApp,
        rMember.jar,
        "GET",
        `/api/v1/tasks/${t1.id}?workLogs=true`,
      );
      expect(t1Detail.status).toBe(200);
      expect(t1Detail.data.task.estimateHours).toBe(8);
      expect(t1Detail.data.task.actualHours).toBe(2.5);
      expect(t1Detail.data.workLogDetails?.entries).toHaveLength(1);

      const planningAfter = await httpJson<PlanningResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `/api/v1/projects/${projectA.id}/planning`,
      );
      expect(planningAfter.status).toBe(200);
      expect(planningAfter.data.published[0]?.progress).toBe("On track for v62");

      // v51/v52/v53/v55: portfolio comparison/workflow/briefing/archive & unique active name index
      const pfList = await httpJson<PortfolioListResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `${wsRoot}/portfolios`,
      );
      expect(pfList.status).toBe(200);
      expect(pfList.data.portfolios.map((p) => p.id).sort()).toEqual(
        [p1.id, p3.id].sort(),
      );
      expect(pfList.data.archived?.map((p) => p.id)).toEqual([p2.id]);
      expect(pfList.data.archived?.[0]?.archivedAt).toBeTruthy();

      const dupActivePf = await httpJson<PortfolioResponse>(
        restoredApp,
        rAdmin.jar,
        "POST",
        `${wsRoot}/portfolios`,
        { name: "Reusable Name", projectIds: [] },
      );
      expect(dupActivePf.status).toBe(409);

      const wfAfter = await httpJson<InvestmentWorkflowResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `${wsRoot}/portfolios/${p1.id}/investments/2026-Q4/workflow`,
      );
      expect(wfAfter.status).toBe(200);
      expect(wfAfter.data.flow?.stage).toBe("review");

      const brAfter = await httpJson<BriefingResponse>(
        restoredApp,
        rMember.jar,
        "GET",
        `${wsRoot}/portfolios/${p1.id}/briefings`,
      );
      expect(brAfter.status).toBe(200);
      expect(brAfter.data.reports).toHaveLength(1);

      // v56/v61: workspace custom field library link, value updated_by, and propagation
      const cfTaskAfter = await httpJson<TaskResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `/api/v1/tasks/${t1.id}`,
      );
      expect(cfTaskAfter.status).toBe(200);
      expect(cfTaskAfter.data.task.customFields?.[adoptedField.id]).toBe(13);
      const rawCfRow = await restoredDb.kysely
        .selectFrom("task_custom_field_values")
        .select("updated_by")
        .where("task_id", "=", t1.id)
        .where("field_id", "=", adoptedField.id)
        .executeTakeFirst();
      expect(rawCfRow?.updated_by).toBe(member.userId);

      const libUpdate = await httpJson<WorkspaceCustomFieldResponse>(
        restoredApp,
        rAdmin.jar,
        "PATCH",
        `${wsRoot}/custom-fields/${libField.id}`,
        { name: "Effort Points", expectedVersion: libField.version },
      );
      expect(libUpdate.status).toBe(200);
      const projFieldRows = await restoredDb.kysely
        .selectFrom("custom_field_definitions")
        .select(["name", "unit", "library_field_id"])
        .where("id", "=", adoptedField.id)
        .executeTakeFirst();
      expect(projFieldRows).toEqual({
        name: "Effort Points",
        unit: "pts",
        library_field_id: libField.id,
      });

      // v57/v59: timeline_task_events exact survival (not masked by task_comments) & bookmark OCC
      const postRestoreTimelineEvents = await restoredDb.kysely
        .selectFrom("timeline_task_events")
        .select(["event_id", "task_id", "event_type"])
        .where("task_id", "=", t1.id)
        .orderBy("event_id", "asc")
        .execute();
      expect(postRestoreTimelineEvents).toEqual(preBackupTimelineEvents);

      const tlAfter = await httpJson<TaskTimelineListResponse>(
        restoredApp,
        rMember.jar,
        "GET",
        `/api/v1/tasks/${t1.id}/timeline?workspaceId=${wsId}&eventType=task.created`,
      );
      expect(tlAfter.status).toBe(200);
      expect(tlAfter.data.page.entries.length).toBeGreaterThanOrEqual(1);
      expect(
        tlAfter.data.page.entries.some(
          (e) =>
            e.family === "activity" &&
            e.source.name === "prood.activity" &&
            e.source.eventId === createdTaskEvent!.event_id,
        ),
      ).toBe(true);

      const bmAfter = await httpJson<{ accessVersion: string; revision: number; target: { entryId: string } | null }>(
        restoredApp,
        rMember.jar,
        "GET",
        `/api/v1/tasks/${t1.id}/timeline/bookmark?workspaceId=${wsId}`,
      );
      expect(bmAfter.status).toBe(200);
      expect(bmAfter.data.revision).toBe(1);
      expect(bmAfter.data.target?.entryId).toBe(commentId);

      const bmStale = await httpJson(
        restoredApp,
        rMember.jar,
        "PUT",
        `/api/v1/tasks/${t1.id}/timeline/bookmark?workspaceId=${wsId}`,
        {
          accessVersion: bmAfter.data.accessVersion,
          expectedRevision: 0,
          operationId: "bm_v62_stale",
          target: null,
        },
      );
      expect(bmStale.status).toBe(409);

      const bmUpdate = await httpJson<{ revision: number; target: null }>(
        restoredApp,
        rMember.jar,
        "PUT",
        `/api/v1/tasks/${t1.id}/timeline/bookmark?workspaceId=${wsId}`,
        {
          accessVersion: bmAfter.data.accessVersion,
          expectedRevision: 1,
          operationId: "bm_v62_clear",
          target: null,
        },
      );
      expect(bmUpdate.status).toBe(200);
      expect(bmUpdate.data.revision).toBe(2);

      // v58: project_tab_settings shared + personal survive & increment
      const tabsAfter = await httpJson<ProjectViewTabListResponse>(
        restoredApp,
        rMember.jar,
        "GET",
        `/api/v1/projects/${projectA.id}/views`,
      );
      expect(tabsAfter.status).toBe(200);
      expect(tabsAfter.data.settings?.shared?.defaultKey).toBe("board");
      expect(tabsAfter.data.settings?.personal?.defaultKey).toBe("timeline");
      const tabsAfterAdmin = await httpJson<ProjectViewTabListResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `/api/v1/projects/${projectA.id}/views`,
      );
      expect(tabsAfterAdmin.status).toBe(200);
      const tabsBump = await httpJson(
        restoredApp,
        rAdmin.jar,
        "PUT",
        `/api/v1/projects/${projectA.id}/views/settings`,
        {
          expectedRevision: tabsAfterAdmin.data.settings!.revision,
          scope: "shared",
          layout: {
            order: ["list", "board", ...PROJECT_TAB_KEYS.filter((k) => k !== "list" && k !== "board")],
            hidden: [],
            defaultKey: "list",
          },
        },
      );
      expect(tabsBump.status).toBe(200);

      // v60: project_overviews survives & enforces OCC
      const ovAfter = await httpJson<ProjectOverviewResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `/api/v1/projects/${projectA.id}/overview`,
      );
      expect(ovAfter.status).toBe(200);
      expect(ovAfter.data.overview.revision).toBe(1);
      expect(ovAfter.data.overview.goals[0]?.title).toBe("Zero-loss v62 restore");

      const verifyOverview = await guardRejectedWrite(restoredDb, ["project_overviews", "projects"]);
      for (const [expectedRevision, status] of [[undefined, 400], [0, 409]] as const) {
        const rejected = await httpJson(
          restoredApp,
          rAdmin.jar,
          "PUT",
          `/api/v1/projects/${projectA.id}/overview`,
          { expectedRevision, startDate: null, dueDate: null, goals: [], successCriteria: [], resources: [] },
        );
        expect(rejected.status).toBe(status);
        await verifyOverview();
      }

      const ovNext = await httpJson<ProjectOverviewResponse>(
        restoredApp,
        rAdmin.jar,
        "PUT",
        `/api/v1/projects/${projectA.id}/overview`,
        {
          expectedRevision: 1,
          startDate: "2026-12-01",
          dueDate: "2026-12-31",
          goals: [{ id: "g1", title: "Verified post-restore", detail: "Complete", achieved: true }],
          successCriteria: [],
          resources: [],
        },
      );
      expect(ovNext.status).toBe(200);
      expect(ovNext.data.overview.revision).toBe(2);

      // v63 round-trip verification: task_followers, due_soon inbox item + dedupe_key, in_app_kinds_json
      const v63Followers = await restoredDb.kysely
        .selectFrom("task_followers")
        .selectAll()
        .where("task_id", "=", t1.id)
        .execute();
      expect(v63Followers.some((f) => f.user_id === admin.userId && f.state === "following")).toBe(true);
      expect(v63Followers.some((f) => f.user_id === approver.userId && f.state === "unfollowed")).toBe(true);
      const v63Inbox = await restoredDb.kysely
        .selectFrom("inbox_items")
        .select(["id", "kind", "dedupe_key"])
        .where("id", "=", "ibx_0000000000000000000000063a")
        .executeTakeFirst();
      expect(v63Inbox?.kind).toBe("due_soon");
      expect(v63Inbox?.dedupe_key).toBe(`due_soon:${t1.id}:2026-12-09:${member.userId}`);
      await expect(
        restoredDb.kysely
          .insertInto("inbox_items")
          .values({
            id: "ibx_0000000000000000000000063b",
            workspace_id: wsId,
            recipient_user_id: member.userId,
            kind: "due_soon",
            actor_user_id: null,
            project_id: projectA.id,
            task_id: t1.id,
            comment_id: null,
            approval_id: null,
            title: "dup",
            body_preview: "2026-12-09",
            read_at: null,
            archived_at: null,
            dedupe_key: `due_soon:${t1.id}:2026-12-09:${member.userId}`,
            created_at: nowIso,
          })
          .execute(),
      ).rejects.toThrow();
      const v63Prefs = await restoredDb.kysely
        .selectFrom("user_notification_preferences")
        .select(["in_app_kinds_json"])
        .where("workspace_id", "=", wsId)
        .where("user_id", "=", member.userId)
        .executeTakeFirst();
      expect(JSON.parse(v63Prefs?.in_app_kinds_json ?? "{}")).toMatchObject({
        due_changed: false,
        comment: false,
      });

      // v64: task_reactions & task_comment_reactions survived backup/restore
      const v64TaskReactions = await restoredDb.kysely
        .selectFrom("task_reactions")
        .selectAll()
        .where("task_id", "=", t1.id)
        .execute();
      expect(v64TaskReactions).toHaveLength(1);
      expect(v64TaskReactions[0]?.emoji).toBe("thumbs_up");
      expect(v64TaskReactions[0]?.user_id).toBe(member.userId);

      const v64CommentReactions = await restoredDb.kysely
        .selectFrom("task_comment_reactions")
        .selectAll()
        .where("comment_id", "=", commentId)
        .execute();
      expect(v64CommentReactions).toHaveLength(1);
      expect(v64CommentReactions[0]?.emoji).toBe("rocket");
      expect(v64CommentReactions[0]?.user_id).toBe(approver.userId);

      const reactionsAfter = await httpJson<{
        taskReactions: Array<{ emoji: string; count: number }>;
        commentReactions: Record<string, Array<{ emoji: string; count: number }>>;
      }>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `/api/v1/tasks/${t1.id}/reactions?workspaceId=${wsId}`,
      );
      expect(reactionsAfter.status).toBe(200);
      expect(reactionsAfter.data.taskReactions[0]?.emoji).toBe("thumbs_up");
      expect(reactionsAfter.data.commentReactions[commentId]?.[0]?.emoji).toBe("rocket");

      // v66 round-trip verification: project_messages, replies, reactions, inbox link
      const v66Messages = await restoredDb.kysely
        .selectFrom("project_messages")
        .selectAll()
        .where("id", "=", v66MsgId)
        .execute();
      expect(v66Messages).toHaveLength(1);
      expect(v66Messages[0]?.title).toBe("V66 Kickoff");
      expect(v66Messages[0]?.pinned_at).toBe(nowIso);
      expect(v66Messages[0]?.converted_task_id).toBe(t1.id);

      const v66Replies = await restoredDb.kysely
        .selectFrom("project_message_replies")
        .selectAll()
        .where("id", "=", v66ReplyId)
        .execute();
      expect(v66Replies).toHaveLength(1);
      expect(v66Replies[0]?.body).toBe("Looks good!");

      const v66MsgRx = await restoredDb.kysely
        .selectFrom("project_message_reactions")
        .selectAll()
        .where("message_id", "=", v66MsgId)
        .execute();
      expect(v66MsgRx).toHaveLength(1);
      expect(v66MsgRx[0]?.emoji).toBe("celebrate");

      const v66ReplyRx = await restoredDb.kysely
        .selectFrom("project_message_reply_reactions")
        .selectAll()
        .where("reply_id", "=", v66ReplyId)
        .execute();
      expect(v66ReplyRx).toHaveLength(1);
      expect(v66ReplyRx[0]?.emoji).toBe("check");

      const v66Inbox = await restoredDb.kysely
        .selectFrom("inbox_items")
        .selectAll()
        .where("id", "=", v66InboxId)
        .executeTakeFirst();
      expect(v66Inbox?.kind).toBe("project_message");
      expect(v66Inbox?.message_id).toBe(v66MsgId);
      expect(v66Inbox?.reply_id).toBe(v66ReplyId);

      // v62: project_template_versions (v1 & v2), Project C provenance, and v3 update
      const versionsAfter = await httpJson<ProjectTemplateVersionListResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `/api/v1/project-templates/${tpl.id}/versions`,
      );
      expect(versionsAfter.status).toBe(200);
      expect(versionsAfter.data.versions.map((v) => v.version).sort()).toEqual([1, 2]);

      const wsProjectsAfter = await httpJson<{ projects: ProjectResponse["project"][] }>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `${wsRoot}/projects`,
      );
      expect(wsProjectsAfter.status).toBe(200);
      const projCAfter = wsProjectsAfter.data.projects.find((p) => p.id === projectC.id);
      expect(projCAfter?.sourceTemplateId).toBe(tpl.id);
      expect(projCAfter?.sourceTemplateVersion).toBe(2);

      const tplV3 = await httpJson<ProjectTemplateResponse>(
        restoredApp,
        rAdmin.jar,
        "PATCH",
        `/api/v1/project-templates/${tpl.id}`,
        {
          description: "Post-restore v3",
          changeNote: "Post-restore bump",
          expectedVersion: 2,
        },
      );
      expect(tplV3.status).toBe(200);
      expect(tplV3.data.template.latestVersion).toBe(3);

      // Phase 27 AI Gateway encrypted key survives and decrypts cleanly
      const aiAfter = await httpJson<WorkspaceAiSettingsResponse>(
        restoredApp,
        rAdmin.jar,
        "GET",
        `${wsRoot}/ai/settings`,
      );
      expect(aiAfter.status).toBe(200);
      expect(aiAfter.data.settings?.enabled).toBe(true);
      expect(aiAfter.data.settings?.hasApiKey).toBe(true);
      const rawAiRow = await restoredDb.kysely
        .selectFrom("workspace_ai_settings")
        .select("api_key_encrypted")
        .where("workspace_id", "=", wsId)
        .executeTakeFirst();
      expect(rawAiRow?.api_key_encrypted).toBeTruthy();
      const cipher = createAiSecretCipher(CIPHER_KEY);
      expect(await cipher.decrypt(rawAiRow!.api_key_encrypted!, wsId)).toBe(
        AI_SECRET_API_KEY,
      );
    },
    60_000,
  );

  it(
    "upgrades a restored v46 backup cleanly to v62 with all v53/v57/v62 backfills intact",
    async () => {
      const tempDir = mkdtempSync(join(tmpdir(), `prood-v46-upg-${targetDb}-`));
      cleanups.push(async () => rmSync(tempDir, { recursive: true, force: true }));

      const v46Migrations =
        targetDb === "sqlite"
          ? SQLITE_MIGRATIONS.filter((m) => m.version <= 46)
          : POSTGRES_MIGRATIONS.filter((m) => m.version <= 46);

      let v46Db: KyselyBackedDatabaseClient;
      let v46SqlitePath: string | undefined;
      let pgUrl: string | undefined;
      let pgSchema: string | undefined;

      if (targetDb === "sqlite") {
        v46SqlitePath = join(tempDir, "v46.sqlite");
        v46Db = createSqliteDatabase({
          filePath: v46SqlitePath,
          migrations: v46Migrations,
        });
      } else {
        pgUrl = process.env.DATABASE_URL;
        if (!pgUrl) throw new Error("DATABASE_URL is required for postgres tests");
        pgSchema = `prood_v46_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        await createPostgresSchema(pgUrl, pgSchema);
        v46Db = createPostgresDatabase({
          connectionString: pgUrl,
          schema: pgSchema,
          migrations: v46Migrations,
        });
        cleanups.push(async () => {
          await dropPostgresSchema(pgUrl!, pgSchema!).catch(() => undefined);
        });
      }

      const v46Mig = await v46Db.migrate();
      expect(v46Mig.currentVersion).toBe(46);

      // Seed authentic v46 rows (no v47-v62 columns exist yet; valid Crockford Base32 IDs)
      const ids = createSystemIdGenerator();
      const nowIso = "2026-11-01T09:00:00.000Z";
      const wsId = ids.next("wks");
      const userId = ids.next("usr");
      const mbrId = ids.next("mbr");
      const prjId = ids.next("prj");
      const stsId = ids.next("sts");
      const tskId = ids.next("tsk");
      const cmtId = ids.next("cmt");
      const outId1 = ids.next("out");
      const outId2 = ids.next("out");
      const evtId1 = ids.next("evt");
      const evtId2 = ids.next("evt");
      const pfId = ids.next("prt");
      const pfNewId1 = ids.next("prt");
      const pfNewId2 = ids.next("prt");
      const cfdId = ids.next("cfd");
      const tplId = ids.next("ptm");
      const expectedBackfilledEvents = [
        { event_id: evtId1, task_id: tskId, event_type: "task.created" },
        { event_id: evtId2, task_id: tskId, event_type: "task.updated" },
      ].sort((a, b) => (a.event_id < b.event_id ? -1 : a.event_id > b.event_id ? 1 : 0));

      await v46Db.kysely
        .insertInto("workspaces")
        .values({
          id: wsId,
          slug: "v46-legacy",
          name: "V46 Legacy",
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("users")
        .values({
          id: userId,
          email: "legacy@example.com",
          display_name: "Legacy Admin",
          is_instance_admin: 1,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("workspace_memberships")
        .values({
          id: mbrId,
          workspace_id: wsId,
          user_id: userId,
          role: "admin",
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("projects")
        .values({
          id: prjId,
          workspace_id: wsId,
          kind: "general",
          visibility: "workspace",
          name: "Legacy Project",
          description: "From v46",
          archived_at: null,
          version: 1,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("project_statuses")
        .values({
          id: stsId,
          workspace_id: wsId,
          project_id: prjId,
          name: "To Do",
          category: "todo",
          position: 0,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("tasks")
        .values({
          id: tskId,
          workspace_id: wsId,
          project_id: prjId,
          status_id: stsId,
          title: "Legacy Task",
          description: "Pre-v47 description",
          position: 0,
          sort_order: "a0",
          version: 1,
          created_by: userId,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("task_comments")
        .values({
          id: cmtId,
          workspace_id: wsId,
          task_id: tskId,
          author_user_id: userId,
          body: "Legacy comment",
          mentioned_user_ids_json: "[]",
          version: 1,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      const deletedTskId = ids.next("tsk");
      await v46Db.kysely
        .insertInto("tasks")
        .values({
          id: deletedTskId,
          workspace_id: wsId,
          project_id: prjId,
          status_id: stsId,
          title: "Deleted Legacy Task",
          description: "",
          position: 1,
          sort_order: "a1",
          version: 1,
          created_by: userId,
          created_at: nowIso,
          updated_at: nowIso,
          deleted_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("inbox_items")
        .values({
          id: "ibx_0000000000000000000000046a",
          workspace_id: wsId,
          recipient_user_id: userId,
          kind: "mention",
          actor_user_id: null,
          project_id: prjId,
          task_id: tskId,
          comment_id: null,
          approval_id: null,
          title: "Legacy mention",
          body_preview: "Preserved across v63 rebuild",
          read_at: null,
          archived_at: null,
          created_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("outbox_events")
        .values([
          {
            id: outId1,
            event_id: evtId1,
            schema_version: 1,
            workspace_id: wsId,
            project_id: prjId,
            event_type: "task.created",
            action: "task.create",
            outcome: "succeeded",
            actor_user_id: userId,
            actor_type: "user",
            channel: "web",
            target_type: "task",
            target_id: tskId,
            payload_json: JSON.stringify({ taskId: tskId }),
            occurred_at: "2026-11-01T09:00:01.000Z",
            delivery_status: "delivered",
            attempts: 1,
            next_attempt_at: nowIso,
            created_at: nowIso,
          },
          {
            id: outId2,
            event_id: evtId2,
            schema_version: 1,
            workspace_id: wsId,
            project_id: prjId,
            event_type: "task.updated",
            action: "task.update",
            outcome: "succeeded",
            actor_user_id: userId,
            actor_type: "user",
            channel: "web",
            target_type: "task",
            target_id: tskId,
            payload_json: JSON.stringify({ taskId: tskId }),
            occurred_at: "2026-11-01T09:00:02.000Z",
            delivery_status: "delivered",
            attempts: 1,
            next_attempt_at: nowIso,
            created_at: nowIso,
          },
        ] as never)
        .execute();
      await v46Db.kysely
        .insertInto("portfolios")
        .values({
          id: pfId,
          workspace_id: wsId,
          name: "Legacy PF",
          description: "From v46",
          color: "slate",
          owner_user_id: userId,
          version: 1,
          deleted_at: null,
          created_by: userId,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("custom_field_definitions")
        .values({
          id: cfdId,
          workspace_id: wsId,
          project_id: prjId,
          name: "Legacy Text",
          description: "",
          field_type: "text",
          required: 0,
          options_json: "[]",
          position: 0,
          version: 1,
          deleted_at: null,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("task_custom_field_values")
        .values({
          task_id: tskId,
          field_id: cfdId,
          workspace_id: wsId,
          project_id: prjId,
          text_value: "legacy-val",
          updated_at: nowIso,
        } as never)
        .execute();
      await v46Db.kysely
        .insertInto("project_templates")
        .values({
          id: tplId,
          workspace_id: wsId,
          name: "Legacy Template",
          description: "Version 2 from v46",
          payload_json: JSON.stringify({
            kind: "general",
            visibility: "workspace",
            description: "Version 2 from v46",
            color: null,
            icon: null,
            projectStatus: null,
            statuses: [],
            sections: [],
            tasks: [],
          }),
          version: 2,
          created_by_user_id: userId,
          created_at: nowIso,
          updated_at: nowIso,
        } as never)
        .execute();

      await v46Db.close();

      // Upgrade path & round-trip backup/restore
      const backupKey = parseBackupKeyMaterial(randomBytes(32));
      const clock = { now: () => new Date("2026-12-22T03:00:00.000Z") };
      let upgradedDb: KyselyBackedDatabaseClient;

      if (targetDb === "sqlite") {
        const archivePath = join(tempDir, "v46-backup.prood.bak");
        const bOut = await backupSqliteDatabase({
          sourcePath: v46SqlitePath!,
          outputPath: archivePath,
          encryptionKey: backupKey,
        });
        expect(bOut.schemaVersion).toBe(46);

        const upgradedPath = join(tempDir, "v46-upgraded.sqlite");
        const rOut = await restoreSqliteDatabase({
          inputPath: archivePath,
          targetPath: upgradedPath,
          decryptionKey: backupKey,
        });
        expect(rOut.schemaVersion).toBe(46);

        upgradedDb = createSqliteDatabase({ filePath: upgradedPath });
        cleanups.push(async () => upgradedDb.close().catch(() => undefined));
        const migRes = await upgradedDb.migrate();
        expect(migRes.appliedVersions).toEqual([
          47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90,
        ]);
        expect(migRes.currentVersion).toBe(90);
        await expect(assertRecoveryReady(upgradedDb)).rejects.toThrow(/pending/);
        await createRealtimeUseCases({
          uow: upgradedDb.uow,
          clock,
          idGenerator: createSystemIdGenerator(),
        }).finalizeRestore();
      } else {
        const snapPath = join(tempDir, "v46-backup.prood.bak");
        const expOut = await exportPostgresSchemaSnapshot({
          connectionString: pgUrl!,
          schema: pgSchema!,
          outputPath: snapPath,
          encryptionKey: backupKey,
        });
        expect(expOut.schemaVersion).toBe(46);

        const secondSchema = `prood_v46_rst_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
        const impOut = await importPostgresSchemaSnapshot({
          connectionString: pgUrl!,
          schema: secondSchema,
          inputPath: snapPath,
          decryptionKey: backupKey,
        });
        expect(impOut.schemaVersion).toBe(46);

        upgradedDb = createPostgresDatabase({
          connectionString: pgUrl!,
          schema: secondSchema,
        });
        cleanups.push(async () => {
          await upgradedDb.close().catch(() => undefined);
          await dropPostgresSchema(pgUrl!, secondSchema).catch(() => undefined);
        });
        const migRes = await upgradedDb.migrate();
        expect(migRes.appliedVersions).toEqual([
          47, 48, 49, 50, 51, 52, 53, 54, 55, 56, 57, 58, 59, 60, 61, 62, 63, 64, 65, 66, 67, 68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90,
        ]);
        expect(migRes.currentVersion).toBe(90);
        await expect(assertRecoveryReady(upgradedDb)).rejects.toThrow(/pending/);
        await createRealtimeUseCases({
          uow: upgradedDb.uow,
          clock,
          idGenerator: createSystemIdGenerator(),
        }).finalizeRestore();
      }

      // v57 backfill: timeline_task_events populated from pre-existing outbox_events
      const tlRows = await upgradedDb.kysely
        .selectFrom("timeline_task_events")
        .select(["event_id", "task_id", "event_type"])
        .where("task_id", "=", tskId)
        .orderBy("event_id", "asc")
        .execute();
      expect(tlRows).toEqual(expectedBackfilledEvents);

      // v63 backfill & inbox_items rebuild verification on v46->v63 upgrade
      const v63LegacyFollowers = await upgradedDb.kysely
        .selectFrom("task_followers")
        .selectAll()
        .where("workspace_id", "=", wsId)
        .execute();
      expect(
        v63LegacyFollowers.some(
          (f) => f.task_id === tskId && f.user_id === userId && f.source === "creator",
        ),
      ).toBe(true);
      expect(v63LegacyFollowers.filter((f) => f.task_id === tskId)).toHaveLength(1);
      // Soft-deleted legacy task must be excluded from backfill
      expect(v63LegacyFollowers.some((f) => f.user_id === userId && f.task_id !== tskId)).toBe(false);

      const v63LegacyInbox = await upgradedDb.kysely
        .selectFrom("inbox_items")
        .select(["id", "kind", "body_preview", "dedupe_key"])
        .where("id", "=", "ibx_0000000000000000000000046a")
        .executeTakeFirst();
      expect(v63LegacyInbox).toEqual({
        id: "ibx_0000000000000000000000046a",
        kind: "mention",
        body_preview: "Preserved across v63 rebuild",
        dedupe_key: null,
      });

      // Verify expanded CHECK constraint and dedupe unique index are live after upgrade
      await upgradedDb.kysely
        .insertInto("inbox_items")
        .values({
          id: "ibx_0000000000000000000000046b",
          workspace_id: wsId,
          recipient_user_id: userId,
          kind: "due_soon",
          actor_user_id: null,
          project_id: prjId,
          task_id: tskId,
          comment_id: null,
          approval_id: null,
          title: "Legacy due soon",
          body_preview: "2026-12-09",
          read_at: null,
          archived_at: null,
          dedupe_key: `due_soon:${tskId}:2026-12-09:${userId}`,
          created_at: nowIso,
        })
        .execute();
      await expect(
        upgradedDb.kysely
          .insertInto("inbox_items")
          .values({
            id: "ibx_0000000000000000000000046c",
            workspace_id: wsId,
            recipient_user_id: userId,
            kind: "due_soon",
            actor_user_id: null,
            project_id: prjId,
            task_id: tskId,
            comment_id: null,
            approval_id: null,
            title: "dup",
            body_preview: "2026-12-09",
            read_at: null,
            archived_at: null,
            dedupe_key: `due_soon:${tskId}:2026-12-09:${userId}`,
            created_at: nowIso,
          })
          .execute(),
      ).rejects.toThrow();

      // v62 backfill: project_templates & project_template_versions
      const tplRow = await upgradedDb.kysely
        .selectFrom("project_templates")
        .select(["latest_version", "visibility", "version"])
        .where("id", "=", tplId)
        .executeTakeFirst();
      expect(tplRow).toEqual({
        latest_version: 2,
        visibility: "workspace",
        version: 2,
      });

      const tplVerRow = await upgradedDb.kysely
        .selectFrom("project_template_versions")
        .select(["id", "template_id", "version"])
        .where("template_id", "=", tplId)
        .executeTakeFirst();
      expect(tplVerRow).toEqual({
        id: `ptv_${tplId.slice(4)}`,
        template_id: tplId,
        version: 2,
      });

      // v53 partial unique index on portfolios (archived_at NULL -> allow reuse only after archive)
      const pfRow = await upgradedDb.kysely
        .selectFrom("portfolios")
        .select(["archived_at", "name"])
        .where("id", "=", pfId)
        .executeTakeFirst();
      expect(pfRow).toEqual({ archived_at: null, name: "Legacy PF" });

      await upgradedDb.kysely
        .updateTable("portfolios")
        .set({ archived_at: "2026-12-22T03:00:00.000Z" })
        .where("id", "=", pfId)
        .execute();

      await upgradedDb.kysely
        .insertInto("portfolios")
        .values({
          id: pfNewId1,
          workspace_id: wsId,
          name: "Legacy PF",
          description: "Active replacement",
          color: "slate",
          owner_user_id: userId,
          version: 1,
          deleted_at: null,
          archived_at: null,
          created_by: userId,
          created_at: nowIso,
          updated_at: nowIso,
        })
        .execute();

      await expect(
        upgradedDb.kysely
          .insertInto("portfolios")
          .values({
            id: pfNewId2,
            workspace_id: wsId,
            name: "Legacy PF",
            description: "Duplicate active",
            color: "slate",
            owner_user_id: userId,
            version: 1,
            deleted_at: null,
            archived_at: null,
            created_by: userId,
            created_at: nowIso,
            updated_at: nowIso,
          })
          .execute(),
      ).rejects.toThrow();

      // v49/v50/v54/v56/v61/v62 nullability on legacy rows
      const taskRow = await upgradedDb.kysely
        .selectFrom("tasks")
        .select(["title", "estimate_hours", "actual_hours", "work_logs_json"])
        .where("id", "=", tskId)
        .executeTakeFirst();
      expect(taskRow).toEqual({
        title: "Legacy Task",
        estimate_hours: null,
        actual_hours: null,
        work_logs_json: null,
      });

      const cfdRow = await upgradedDb.kysely
        .selectFrom("custom_field_definitions")
        .select(["name", "library_field_id", "unit"])
        .where("id", "=", cfdId)
        .executeTakeFirst();
      expect(cfdRow).toEqual({
        name: "Legacy Text",
        library_field_id: null,
        unit: null,
      });

      const cfvRow = await upgradedDb.kysely
        .selectFrom("task_custom_field_values")
        .select(["text_value", "updated_by"])
        .where("task_id", "=", tskId)
        .where("field_id", "=", cfdId)
        .executeTakeFirst();
      expect(cfvRow).toEqual({
        text_value: "legacy-val",
        updated_by: null,
      });

      const prjRow = await upgradedDb.kysely
        .selectFrom("projects")
        .select(["name", "source_template_id", "source_template_version"])
        .where("id", "=", prjId)
        .executeTakeFirst();
      expect(prjRow).toEqual({
        name: "Legacy Project",
        source_template_id: null,
        source_template_version: null,
      });

      // Post-upgrade application operations succeed cleanly
      const work = createWorkUseCases({
        uow: upgradedDb.uow,
        idGenerator: createSystemIdGenerator(),
        clock,
        realtimeHub: createRealtimeHub(),
      });
      const adminActor: AuditActorContext = {
        userId: userId as UserId,
        actorType: "user",
        channel: "web",
      };

      const ovRes = await work.updateProjectOverview(adminActor, prjId, {
        expectedRevision: 0,
        startDate: null,
        dueDate: null,
        goals: [{ id: "g1", title: "Upgraded from v46", detail: "Verified", achieved: true }],
        successCriteria: [],
        resources: [],
      });
      expect(ovRes.ok).toBe(true);

      const libRes = await work.createWorkspaceCustomField({
        actor: adminActor,
        workspaceId: wsId as never,
        input: { name: "Upgrade Points", fieldType: "number", unit: "pts" },
      });
      expect(libRes.ok).toBe(true);
      if (libRes.ok) {
        const adoptRes = await work.createCustomField({
          actor: adminActor,
          projectId: prjId as never,
          input: { libraryFieldId: libRes.data.field.id },
        });
        expect(adoptRes.ok).toBe(true);
      }

      const tplUpd = await work.updateProjectTemplate(adminActor, tplId as never, {
        description: "Upgraded to v3",
        changeNote: "Post-v46 migration update",
        expectedVersion: 2,
      });
      expect(tplUpd.ok).toBe(true);
      if (tplUpd.ok) {
        expect(tplUpd.data.template.latestVersion).toBe(3);
      }

      const tplApply = await work.applyProjectTemplate(adminActor, wsId as never, tplId as never, {
        name: "From Legacy Template v3",
        visibility: "workspace",
        templateVersion: 3,
      });
      expect(tplApply.ok).toBe(true);
      if (tplApply.ok) {
        expect(tplApply.data.project.sourceTemplateId).toBe(tplId);
        expect(tplApply.data.project.sourceTemplateVersion).toBe(3);
      }

      // v64 post-upgrade CHECK constraint & reaction CRUD check
      await expect(
        upgradedDb.kysely
          .insertInto("task_reactions")
          .values({
            task_id: tskId,
            workspace_id: wsId,
            user_id: userId,
            emoji: "not_allowed",
            created_at: nowIso,
          })
          .execute(),
      ).rejects.toThrow();
      const reactRes = await work.addTaskReaction(adminActor, tskId, {
        emoji: "celebrate",
      });
      expect(reactRes.ok).toBe(true);
    },
    60_000,
  );
});
