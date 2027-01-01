import { guardRejectedWrite } from "./rejected-write.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeContentDigest } from "@draflow/rules/manage";
import {
  createDraflowHostAdapter,
  createSystemIdGenerator,
  PROOD_AGENT_CHANGE_ROUTE_RULE,
  PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
} from "@prood/application";
import type {
  DbDriverKind,
  PublishedRuleRevisionDetailResponse,
  PublishedRuleRevisionListResponse,
  PublishRuleDefinitionRefusedResponse,
  PublishRuleDefinitionResponse,
} from "@prood/contracts";
import type { UserId, WorkspaceId } from "@prood/domain";
import { createBetterAuthAdapter } from "@prood/integration-better-auth";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createApp } from "@prood/server";
import { enableExampleDomainSignups } from "./v12-helpers.js";

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const AUTH_SECRET = "prood-r2-p2-rule-publication-api-secret-32c";
const BASE_URL = "http://127.0.0.1:3000";
const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function createIsolatedDb(): Promise<KyselyBackedDatabaseClient> {
  const dir = mkdtempSync(join(tmpdir(), "prood-r2-p2-"));
  if (targetDb === "sqlite") {
    const db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close().catch(() => undefined);
      rmSync(dir, { recursive: true, force: true });
    });
    await db.migrate();
    return db;
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    throw new Error("DATABASE_URL is required when PROOD_TEST_DB=postgres");
  }
  const schema = `prood_r2p2_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
  await createPostgresSchema(url, schema);
  const db = createPostgresDatabase({ connectionString: url, schema });
  cleanups.push(async () => {
    await db.close().catch(() => undefined);
    await dropPostgresSchema(url, schema);
    rmSync(dir, { recursive: true, force: true });
  });
  await db.migrate();
  return db;
}

function extractCookies(res: Response): string {
  const raw = res.headers.getSetCookie?.() ?? [];
  return raw.map((c) => c.split(";")[0]).join("; ");
}

function makeDecisionTable(
  id: string,
  revision: number,
  threshold = 1000,
) {
  return {
    schema: "draflow.decisionTable" as const,
    schemaVersion: 1 as const,
    id,
    revision,
    semanticsVersion: "strict/1" as const,
    title: `Approval table rev ${revision}`,
    hitPolicy: "first" as const,
    inputSchema: {
      id: `${id}.facts`,
      revision: 1,
      fields: {
        amount: {
          type: "number" as const,
          integer: true,
          required: true,
          nullable: false,
        },
      },
    },
    outputSchema: {
      id: `${id}.route`,
      revision: 1,
      type: "object" as const,
      fields: {
        approvalRoute: {
          type: "string" as const,
          required: true,
          nullable: false,
        },
      },
    },
    rows: [
      {
        id: "high",
        when: { field: "amount", op: "gte" as const, value: threshold },
        then: { approvalRoute: "workspaceAdmin" },
      },
    ],
    default: {
      then: { approvalRoute: "projectAdmin" },
    },
  };
}

function makeSavedTests(targetId: string, expectHighRoute = "workspaceAdmin") {
  return {
    schema: "draflow.ruleTests" as const,
    schemaVersion: 1 as const,
    target: { id: targetId },
    cases: [
      {
        id: "high-amount",
        input: { amount: 2500 },
        expect: {
          status: "matched" as const,
          output: { approvalRoute: expectHighRoute },
          hit: { kind: "row" as const, id: "high" },
        },
      },
      {
        id: "low-amount",
        input: { amount: 100 },
        expect: {
          status: "matched" as const,
          output: { approvalRoute: "projectAdmin" },
          hit: { kind: "default" as const },
        },
      },
    ],
  };
}

async function setupHarness() {
  const db = await createIsolatedDb();
  await enableExampleDomainSignups(db);
  const ids = createSystemIdGenerator();
  let nowMs = Date.UTC(2026, 11, 6, 9, 0, 0, 0);
  const clock = { now: () => new Date(nowMs) };
  const advanceMs = (ms: number) => {
    nowMs += ms;
  };
  const auth = createBetterAuthAdapter({
    db,
    secret: AUTH_SECRET,
    baseURL: BASE_URL,
    mcpResource: `${BASE_URL}/mcp`,
    clock,
  });
  const app = createApp({
    clock,
    dbHealth: db,
    auth,
    uow: db.uow,
    idGenerator: ids,
    trustedOrigins: [BASE_URL],
  });

  async function signUp(email: string, name: string) {
    const res = await app.request("/api/auth/sign-up/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: BASE_URL,
      },
      body: JSON.stringify({ email, name, password: "Password123!" }),
    });
    expect(res.status).toBe(200);
    const cookie = extractCookies(res);
    const meRes = await app.request("/api/v1/me", { headers: { cookie } });
    expect(meRes.status).toBe(200);
    const me = (await meRes.json()) as { user: { id: UserId } };
    return { cookie, userId: me.user.id };
  }

  const admin = await signUp("r2p2-admin@example.com", "R2P2 Admin");
  const disabledAdmin = await signUp(
    "r2p2-disabled-admin@example.com",
    "R2P2 Disabled Admin",
  );
  const member = await signUp("r2p2-member@example.com", "R2P2 Member");
  const viewer = await signUp("r2p2-viewer@example.com", "R2P2 Viewer");
  const otherWsAdmin = await signUp(
    "r2p2-other-admin@example.com",
    "R2P2 Other Admin",
  );

  const wsId = ids.next("wks");
  const otherWsId = ids.next("wks");
  const createdAt = clock.now().toISOString();

  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: wsId,
      name: "R2-P2 Workspace",
      slug: `r2p2-${wsId.slice(-6)}`,
      createdAt,
    });
    await repos.workspaces.create({
      id: otherWsId,
      name: "Other Workspace",
      slug: `other-${otherWsId.slice(-6)}`,
      createdAt,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId: wsId,
      userId: admin.userId,
      role: "admin",
      createdAt,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId: wsId,
      userId: disabledAdmin.userId,
      role: "admin",
      createdAt,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId: wsId,
      userId: member.userId,
      role: "member",
      createdAt,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId: wsId,
      userId: viewer.userId,
      role: "viewer",
      createdAt,
    });
    await repos.memberships.create({
      id: ids.next("mbr"),
      workspaceId: otherWsId,
      userId: otherWsAdmin.userId,
      role: "admin",
      createdAt,
    });
  });

  // Disable `disabledAdmin` directly so their existing session cookie tests
  // disabled-admin refusal at the publication endpoint.
  await db.kysely
    .updateTable("users")
    .set({ disabled_at: createdAt })
    .where("id", "=", disabledAdmin.userId)
    .execute();

  async function postPublish(
    cookie: string,
    workspaceId: WorkspaceId,
    body: unknown,
  ) {
    return app.request(`/api/v1/workspaces/${workspaceId}/rules/publish`, {
      method: "POST",
      headers: {
        cookie,
        "content-type": "application/json",
        origin: BASE_URL,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  }

  return {
    db,
    ids,
    clock,
    advanceMs,
    app,
    wsId,
    otherWsId,
    admin,
    disabledAdmin,
    member,
    viewer,
    otherWsAdmin,
    postPublish,
  };
}

describe(`Draflow R2-P2 Headless Rule Publication API (${targetDb})`, () => {
  it("publishes decision tables as admin, resolves exact revisions via createDraflowHostAdapter, lists in revision order, and never resolves latest", async () => {
    const h = await setupHarness();
    const ruleId = "expense.approval-table";
    const rev1Def = makeDecisionTable(ruleId, 1, 1000);
    const rev1Tests = makeSavedTests(ruleId);

    // 1. Admin publishes rev 1 with passing saved tests -> 201
    const res1 = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: rev1Def,
      tests: rev1Tests,
    });
    expect(res1.status).toBe(201);
    const body1 = (await res1.json()) as PublishRuleDefinitionResponse;
    expect(body1.status).toBe("published");
    expect(body1.id).toBe(ruleId);
    expect(body1.revision).toBe(1);
    expect(body1.contentDigest).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Verify Draflow host adapter resolves exact same definition & contentDigest
    const adapter = createDraflowHostAdapter(
      { uow: h.db.uow, idGenerator: h.ids, clock: h.clock },
      h.wsId,
    );
    const resolved1 = await adapter.resolveRule({ id: ruleId, revision: 1 });
    expect(resolved1).toBeDefined();
    expect(resolved1?.definition).toEqual(rev1Def);
    expect(resolved1?.contentDigest).toBe(body1.contentDigest);

    // Verify outbox audit event `rule.definition.published` was recorded
    const outbox = await h.db.uow.run((repos) =>
      repos.outbox.listByWorkspace(h.wsId),
    );
    expect(
      outbox.some(
        (e) =>
          e.eventType === "rule.definition.published" &&
          e.targetId === `${ruleId}@1`,
      ),
    ).toBe(true);

    // 2. Advance clock and publish rev 2
    h.advanceMs(60_000);
    const rev2Def = makeDecisionTable(ruleId, 2, 2000);
    const res2 = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: rev2Def,
    });
    expect(res2.status).toBe(201);
    const body2 = (await res2.json()) as PublishRuleDefinitionResponse;
    expect(body2.revision).toBe(2);
    expect(body2.contentDigest).not.toBe(body1.contentDigest);

    // 3. List revisions (accessible to workspace member & viewer) in ascending order
    const listRes = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions`,
      { headers: { cookie: h.member.cookie } },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as PublishedRuleRevisionListResponse;
    expect(listBody.ruleId).toBe(ruleId);
    expect(listBody.revisions).toHaveLength(2);
    expect(listBody.revisions.map((r) => r.revision)).toEqual([1, 2]);
    expect(listBody.revisions[0]!.contentDigest).toBe(body1.contentDigest);
    expect(listBody.revisions[0]!.publishedBy).toBe(h.admin.userId);
    expect(listBody.revisions[0]!.legacyDigest).toBe(false);
    expect(listBody.revisions[1]!.contentDigest).toBe(body2.contentDigest);
    expect(listBody.revisions[1]!.publishedAt).toBeGreaterThan(
      listBody.revisions[0]!.publishedAt,
    );

    // 4. Get exact revision 1 returns rev 1 definition + saved tests; rev 2 returns rev 2 without tests
    const get1 = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions/1`,
      { headers: { cookie: h.viewer.cookie } },
    );
    expect(get1.status).toBe(200);
    const detail1 = (await get1.json()) as PublishedRuleRevisionDetailResponse;
    expect(detail1.revision).toBe(1);
    expect(detail1.definition).toEqual(rev1Def);
    expect(detail1.contentDigest).toBe(body1.contentDigest);
    expect(detail1.tests).toEqual(rev1Tests);
    expect(detail1.legacyDigest).toBe(false);

    const get2 = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions/2`,
      { headers: { cookie: h.viewer.cookie } },
    );
    expect(get2.status).toBe(200);
    const detail2 = (await get2.json()) as PublishedRuleRevisionDetailResponse;
    expect(detail2.revision).toBe(2);
    expect(detail2.definition).toEqual(rev2Def);
    expect(detail2.tests).toBeUndefined();

    // 5. Missing revision, missing ruleId, `latest`, and outsider access -> 404
    const getMissingRev = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions/99`,
      { headers: { cookie: h.member.cookie } },
    );
    expect(getMissingRev.status).toBe(404);

    const getMissingRule = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/does.not.exist/revisions/1`,
      { headers: { cookie: h.member.cookie } },
    );
    expect(getMissingRule.status).toBe(404);

    const getLatest = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions/latest`,
      { headers: { cookie: h.admin.cookie } },
    );
    expect(getLatest.status).toBe(404);

    const outsiderList = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions`,
      { headers: { cookie: h.otherWsAdmin.cookie } },
    );
    expect(outsiderList.status).toBe(404);

    const outsiderGet = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions/1`,
      { headers: { cookie: h.otherWsAdmin.cookie } },
    );
    expect(outsiderGet.status).toBe(404);
  });

  it("refuses publish with forbidden for member, viewer, disabled admin, and other-workspace admin without storing rows", async () => {
    const h = await setupHarness();
    const ruleId = "authz.check-table";
    const def = makeDecisionTable(ruleId, 1);

    for (const caller of [h.member, h.viewer, h.otherWsAdmin]) {
      const verifyDeniedPublishPost = await guardRejectedWrite(h.db, ["published_rule_revisions"], caller === h.otherWsAdmin ? null : {
        workspace_id: h.wsId, event_type: "rule.publish.denied", channel: "web",
        actor_user_id: caller.userId, target_id: h.wsId, reason_code: "FORBIDDEN",
      }, "rule.publish");
      const res = await h.postPublish(caller.cookie, h.wsId, {
        definition: def,
      });
      expect(res.status).toBe(403);
      await verifyDeniedPublishPost();
      const body = (await res.json()) as PublishRuleDefinitionRefusedResponse;
      expect(body.status).toBe("refused");
      expect(body.reasons).toEqual(["forbidden"]);
      expect(body.error.details?.reasons).toEqual(["forbidden"]);
    }

    // Disabled admin: Better Auth immediately invalidates the cookie (401)...
    const disabledCookieRes = await h.postPublish(
      h.disabledAdmin.cookie,
      h.wsId,
      { definition: def },
    );
    expect(disabledCookieRes.status).toBe(401);

    // ...and even if an AuthPort still returns a cached session for the disabled
    // admin, the route + use case refuse with 403 and reasons: ["forbidden"].
    const disabledIdentities = await h.db.uow.run((repos) =>
      repos.users.listAuthIdentitiesForUser(h.disabledAdmin.userId),
    );
    expect(disabledIdentities.length).toBeGreaterThan(0);
    const cachedSessionApp = createApp({
      clock: h.clock,
      dbHealth: h.db,
      uow: h.db.uow,
      idGenerator: h.ids,
      trustedOrigins: [BASE_URL],
      auth: {
        handler: async () => new Response("not used", { status: 404 }),
        getSession: async () => ({
          sessionId: "sess_cached_disabled",
          authProvider: disabledIdentities[0]!.authProvider,
          authSubject: disabledIdentities[0]!.authSubject,
          email: "r2p2-disabled-admin@example.com",
          emailVerified: true,
          name: "R2P2 Disabled Admin",
          expiresAt: new Date(h.clock.now().getTime() + 3_600_000).toISOString(),
        }),
      },
    });
    const disabledCachedRes = await cachedSessionApp.request(
      `/api/v1/workspaces/${h.wsId}/rules/publish`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: BASE_URL,
        },
        body: JSON.stringify({ definition: def }),
      },
    );
    expect(disabledCachedRes.status).toBe(403);
    const disabledCachedBody =
      (await disabledCachedRes.json()) as PublishRuleDefinitionRefusedResponse;
    expect(disabledCachedBody.status).toBe("refused");
    expect(disabledCachedBody.reasons).toEqual(["forbidden"]);

    // Revision list remains empty
    const listRes = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions`,
      { headers: { cookie: h.admin.cookie } },
    );
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as PublishedRuleRevisionListResponse;
    expect(listBody.revisions).toEqual([]);
  });

  it("refuses invalid definitions, failing saved tests, revision conflicts, non-newer revisions, and oversized bodies without storing rows", async () => {
    const h = await setupHarness();
    const ruleId = "validation.check-table";

    // 1. Invalid definition -> 422 with invalid_definition
    const badDefRes = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: { schema: "draflow.decisionTable", schemaVersion: 1, id: ruleId },
    });
    expect(badDefRes.status).toBe(422);
    const badDefBody =
      (await badDefRes.json()) as PublishRuleDefinitionRefusedResponse;
    expect(badDefBody.status).toBe("refused");
    expect(badDefBody.reasons).toEqual(["invalid_definition"]);

    // 2. Failing saved tests -> 422 with tests_failed, nothing saved
    const rev1 = makeDecisionTable(ruleId, 1, 1000);
    const failTestsRes = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: rev1,
      tests: makeSavedTests(ruleId, "wrongRoute"),
    });
    expect(failTestsRes.status).toBe(422);
    const failTestsBody =
      (await failTestsRes.json()) as PublishRuleDefinitionRefusedResponse;
    expect(failTestsBody.status).toBe("refused");
    expect(failTestsBody.reasons).toEqual(["tests_failed"]);

    const listAfterFail = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions`,
      { headers: { cookie: h.admin.cookie } },
    );
    expect(
      ((await listAfterFail.json()) as PublishedRuleRevisionListResponse)
        .revisions,
    ).toEqual([]);

    // 3. Publish valid rev 1 -> 201
    const ok1 = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: rev1,
      tests: makeSavedTests(ruleId),
    });
    expect(ok1.status).toBe(201);

    // 4. Same revision, same content -> 409 already_published
    const dupSame = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: rev1,
    });
    expect(dupSame.status).toBe(409);
    expect(
      ((await dupSame.json()) as PublishRuleDefinitionRefusedResponse).reasons,
    ).toEqual(["already_published"]);

    // 5. Same revision, different content + failing tests -> 409 preserving exact reasons order
    const conflictRes = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: makeDecisionTable(ruleId, 1, 5000),
      tests: makeSavedTests(ruleId, "wrongRoute"),
    });
    expect(conflictRes.status).toBe(409);
    const conflictBody =
      (await conflictRes.json()) as PublishRuleDefinitionRefusedResponse;
    expect(conflictBody.reasons).toEqual(["revision_conflict", "tests_failed"]);

    // 6. Publish rev 2, then attempt rev 1 -> 409 revision_not_newer
    const ok2 = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: makeDecisionTable(ruleId, 2, 1500),
    });
    expect(ok2.status).toBe(201);

    const olderRes = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: makeDecisionTable(ruleId, 1, 999),
    });
    expect(olderRes.status).toBe(409);
    expect(
      ((await olderRes.json()) as PublishRuleDefinitionRefusedResponse).reasons,
    ).toEqual(["revision_not_newer"]);

    // 7. Oversized body (> 256 KiB) -> 413 PAYLOAD_TOO_LARGE
    const hugeRes = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: {
        ...makeDecisionTable(ruleId, 3),
        description: "x".repeat(300 * 1024),
      },
    });
    expect(hugeRes.status).toBe(413);
  });

  it("exposes the two legacy D-R2-4 built-in rules at revision 1 with legacyDigest: true and supports publishing revision 2 on top", async () => {
    const h = await setupHarness();

    for (const builtin of [
      PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
      PROOD_AGENT_CHANGE_ROUTE_RULE,
    ]) {
      const ruleId = builtin.definition.id;
      const canonical = await computeContentDigest(builtin.definition);
      expect(canonical.ok).toBe(true);
      if (canonical.ok) {
        // Confirm D-R2-4 fact: legacy JSON.stringify digest differs from canonical digest
        expect(builtin.contentDigest).not.toBe(canonical.contentDigest);
      }

      const listRes = await h.app.request(
        `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions`,
        { headers: { cookie: h.member.cookie } },
      );
      expect(listRes.status).toBe(200);
      const listBody =
        (await listRes.json()) as PublishedRuleRevisionListResponse;
      expect(listBody.revisions).toEqual([
        {
          revision: 1,
          contentDigest: builtin.contentDigest,
          publishedBy: "system",
          publishedAt: 0,
          legacyDigest: true,
        },
      ]);

      const getRes = await h.app.request(
        `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent(ruleId)}/revisions/1`,
        { headers: { cookie: h.member.cookie } },
      );
      expect(getRes.status).toBe(200);
      const detail =
        (await getRes.json()) as PublishedRuleRevisionDetailResponse;
      expect(detail.id).toBe(ruleId);
      expect(detail.revision).toBe(1);
      expect(detail.definition).toEqual(builtin.definition);
      expect(detail.contentDigest).toBe(builtin.contentDigest);
      expect(detail.legacyDigest).toBe(true);
    }

    // Publish revision 2 of `due-change.long-delay-route` as admin -> rev 1 stays legacyDigest: true, rev 2 has legacyDigest: false
    const rev2Def = {
      ...PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE.definition,
      revision: 2,
      when: { all: [{ field: "delayDays", op: "gte" as const, value: 7 }] },
    };
    const pub2 = await h.postPublish(h.admin.cookie, h.wsId, {
      definition: rev2Def,
    });
    expect(pub2.status).toBe(201);
    const pub2Body = (await pub2.json()) as PublishRuleDefinitionResponse;
    expect(pub2Body.revision).toBe(2);

    const listAfter = await h.app.request(
      `/api/v1/workspaces/${h.wsId}/rules/${encodeURIComponent("due-change.long-delay-route")}/revisions`,
      { headers: { cookie: h.member.cookie } },
    );
    expect(listAfter.status).toBe(200);
    const listAfterBody =
      (await listAfter.json()) as PublishedRuleRevisionListResponse;
    expect(listAfterBody.revisions.map((r) => [r.revision, r.legacyDigest])).toEqual([
      [1, true],
      [2, false],
    ]);
  });
});
