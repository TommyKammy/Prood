import { guardRejectedWrite, guardWorkerDenial } from "./rejected-write.js";
import { describe, expect, it } from "vitest";
import { createAuditBackpressureGuard, resolveAuditBackpressurePolicyFromEnv } from "@prood/application";
import { createWorkerService } from "@prood/persistence-common";
import { createApp, runAdminCli } from "@prood/server";
import { setupHarness } from "./automation-harness.js";

const origin = "https://prood.test";
const traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01";
const notFound = { status: 404, code: "NOT_FOUND" };

async function fixture() {
  const h = await setupHarness();
  const { db, project, workspaceId, adminId, approverId, salesId } = h;
  const sql = db.kysely;
  let now = h.clock.now().getTime();
  const clock = { now: () => new Date(now) };
  const service = createWorkerService(db, clock);
  const admin = { workspaceId, userId: adminId };
  const registration = {
    ...admin, displayName: "Research", ownerId: approverId, backupId: salesId,
    expiresAt: new Date(now + 120_000).toISOString(),
    duties: [{ name: "Draft", origins: ["https://docs.example"] }, { name: "Inspect", origins: [] }],
  };
  const worker = await service.register(registration);
  const draft = worker.duties.find(d => d.name === "Draft")!.id;
  const inspect = worker.duties.find(d => d.name === "Inspect")!.id;
  const grant = { ...admin, dutyId: draft, projectId: project.id, operations: ["list"], expectedVersion: 1 };
  const authorization = { projectId: project.id, operation: "list", runId: "job_1", traceparent };
  async function issue(dutyId: string) {
    const { credential } = await service.issue({ ...admin, dutyId });
    const { accessToken: token } = await service.exchange({ credential });
    return { credential, token };
  }
  const audits = () => sql.selectFrom("worker_audit").selectAll().execute();
  return { ...h, sql, clock, service, actor: h.admin, admin, registration, worker, draft, inspect, grant,
    authorization, issue, audits, advance: (ms: number) => { now += ms; } };
}

async function seedAssignment(f: Awaited<ReturnType<typeof fixture>>, state: "pending" | "working" | "waiting" | "review") {
  const { db, clock, draft, grant, registration, sql } = f;
  const task = await db.uow.run(repos => repos.tasks.create({
    id: f.idGenerator.next("tsk"), workspaceId: f.workspaceId, projectId: grant.projectId,
    parentTaskId: null, statusId: null, title: state, description: "", assigneeId: f.approverId,
    createdBy: f.adminId, dueOn: null, position: 0, createdAt: clock.now().toISOString(),
  }));
  await sql.insertInto("worker_assignments").values({
    id: state, task_id: task.id, duty_id: draft, project_id: grant.projectId, state,
    version: 1, claim_id: state === "pending" ? null : "claim_" + state,
    expires_at: state === "working" ? registration.expiresAt : null, reason: null,
  }).execute();
  return task.id;
}

describe("37-B AI worker identity and authority (#263)", () => {
  it("bounds registration and owner extensions relative to request time", async () => {
    const f = await fixture();
    for (const days of [90, 3]) {
      const svc = days === 90 ? f.service : createWorkerService(f.db, { ...f.clock, registrationDays: days });
      const expiry = (offset: number) => new Date(f.clock.now().getTime() + days * 86400000 + offset).toISOString();
      await expect(svc.register({ ...f.registration, expiresAt: expiry(1) })).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
      const worker = await svc.register({ ...f.registration, expiresAt: expiry(0) });
      f.advance(1000);
      const owner = { workspaceId: f.workspaceId, workerId: worker.id, ownerId: f.approverId,
        userId: f.approverId, expectedVersion: 1 };
      await expect(svc.extend({ ...owner, expiresAt: expiry(1) })).rejects.toMatchObject({ code: "INVALID_EXPIRY" });
      await svc.extend({ ...owner, expiresAt: expiry(0) });
    }
  });

  it("uses one anonymous bucket across routes, input values and denial reasons per UTC minute", async () => {
    const f = await fixture();
    const app = createApp({ clock: f.clock, dbHealth: f.db, workerService: f.service, businessAppHttps: true });
    const start = f.clock.now().toISOString();
    const send = (i: number) => app.request(origin + "/api/worker/" + i, { headers: { "x-worker-run-id": "job" + i } });
    expect((await send(0)).status).toBe(401);
    f.advance(1500);
    for (let i = 1; i <= 120; i++) expect((await send(i)).status).toBe(401);
    await Promise.all(Array.from({length: 10}, (_,i) => f.service.reject({ code: "unknown_" + i })));
    const rows = async () => (await f.audits()).filter(r => r.operation === "reject");
    expect(await rows()).toMatchObject([{ attempts: 131, occurred_at: start, last_at: f.clock.now().toISOString(), run_id: "job0" }]);
    f.advance(60000);
    await send(200);
    expect(await rows()).toHaveLength(2);
  });

  it("1/2/7: denies by default, checks duty and project together, audits refusals without disclosing secrets", async () => {
    const f = await fixture();
    const { service, sql, admin, grant, worker, authorization, issue, draft, inspect, audits } = f;
    expect(await sql.selectFrom("users").select("id").execute()).toHaveLength(3);
    await expect(service.register({ ...f.registration, userId: f.salesId })).rejects.toMatchObject({ status: 403 });
    const other = await f.work.createProject({ userId: f.adminId, actorType: "user", channel: "web" },
      f.workspaceId, { name: "Other", visibility: "workspace" });
    if (!other.ok) throw new Error(other.code);
    const second = other.data.project.id;
    const firstKey = await issue(draft);
    const secondKey = await issue(inspect);
    const access = (token: string, projectId: string, operation = "list") =>
      service.authorize({ ...authorization, token, projectId, operation });
    const deny = async (token: string, projectId: string, operation = "list") => {
      const count = (await audits()).reduce((sum, row) => sum + row.attempts, 0);
      await expect(access(token, projectId, operation)).rejects.toMatchObject(notFound);
      const decisions = await audits();
      expect(decisions.reduce((sum, row) => sum + row.attempts, 0)).toBe(count + 1);
      expect(decisions).toContainEqual(expect.objectContaining({
        worker_id: worker.id, run_id: authorization.runId, operation,
        details_json: expect.stringContaining('"outcome":"denied"'),
      }));
    };
    await deny(firstKey.token, grant.projectId);
    await expect(service.grant({ ...grant, operations: ["list", "approve"] })).rejects.toMatchObject({
      status: 400, code: "INVALID_OPERATION",
    });
    expect(await sql.selectFrom("worker_grants").selectAll().execute()).toEqual([]);
    const granted = await service.grant(grant);
    await service.grant({ ...grant, expectedVersion: granted.version, dutyId: inspect, projectId: second });
    await expect(service.grant(grant)).rejects.toMatchObject({ status: 409, code: "VERSION_CONFLICT" });
    await expect(access(firstKey.token, grant.projectId)).resolves.toMatchObject({
      workerId: worker.id, dutyId: draft, ownerId: f.approverId,
    });
    await expect(access(secondKey.token, second)).resolves.toMatchObject({ dutyId: inspect });
    await deny(firstKey.token, second);
    await deny(secondKey.token, grant.projectId);
    await deny(firstKey.token, grant.projectId, "result");
    await deny(firstKey.token, f.idGenerator.next("prj"));
    const decisions = await audits();
    expect(decisions).toContainEqual(expect.objectContaining({
      worker_id: worker.id, duty_id: draft, owner_id: f.approverId, run_id: "job_1", traceparent,
    }));
    const stored = JSON.stringify([decisions, await service.list(admin),
      await sql.selectFrom("worker_credentials").selectAll().execute(),
      await sql.selectFrom("worker_tokens").selectAll().execute()]);
    for (const secret of [firstKey.credential, firstKey.token, secondKey.credential, secondKey.token]) {
      expect(stored).not.toContain(secret);
    }
  });

  it("2/7: conceals tasks from other duties and revokes access on rotation and permission removal", async () => {
    const f = await fixture();
    const { service, grant, authorization, issue, sql, draft, inspect } = f;
    const first = await service.grant(grant);
    const second = await service.grant({ ...grant, dutyId: inspect, expectedVersion: first.version });
    const old = await issue(draft);
    const other = await issue(inspect);
    const taskId = await seedAssignment(f, "pending");
    const read = (token: string, task: string) => service.authorize({ ...authorization, token, taskId: task });
    await expect(read(old.token, taskId)).resolves.toMatchObject({ dutyId: draft });
    await expect(read(other.token, taskId)).rejects.toMatchObject(notFound);
    await expect(read(other.token, f.idGenerator.next("tsk"))).rejects.toMatchObject(notFound);
    expect(await sql.selectFrom("worker_assignments").selectAll().execute()).toMatchObject([
      { state: "pending", version: 1, duty_id: draft },
    ]);
    const current = await issue(draft);
    await expect(service.exchange({ credential: old.credential })).rejects.toMatchObject({ status: 401 });
    await expect(read(old.token, taskId)).rejects.toMatchObject({ status: 401 });
    await expect(read(current.token, taskId)).resolves.toMatchObject({ dutyId: draft });
    await service.grant({ ...grant, expectedVersion: second.version, operations: [] });
    await expect(read(current.token, taskId)).rejects.toMatchObject(notFound);
    expect(await sql.selectFrom("worker_assignments").selectAll().execute()).toMatchObject([
      { state: "returned", version: 2, duty_id: draft },
    ]);
    await expect(service.authorize({ ...authorization, token: other.token })).resolves.toMatchObject({ dutyId: inspect });
  });

  it("1: checks the acting owner on every call and requires explicit owner confirmation for extension", async () => {
    const f = await fixture();
    const { service, grant, worker, sql, clock, admin } = f;
    const { version } = await service.grant(grant);
    const extension = { ...admin, workerId: worker.id, expectedVersion: version,
      expiresAt: new Date(clock.now().getTime() + 240_000).toISOString() };
    await expect(service.extend({ ...extension, ownerId: f.salesId })).rejects.toMatchObject({ status: 403 });
    await expect(service.extend({ ...extension, ownerId: f.approverId })).rejects.toMatchObject({ status: 403 });
    await service.extend({ ...extension, userId: f.approverId, ownerId: f.approverId });
    const { token } = await f.issue(f.draft);
    const authorize = () => service.authorize({ ...f.authorization, token });
    const disable = (id: string) => sql.updateTable("users").set({ disabled_at: clock.now().toISOString() })
      .where("id", "=", id).execute();
    await disable(f.approverId);
    await service.extend({ ...extension, expectedVersion: version + 1, userId: f.salesId, ownerId: f.salesId,
      expiresAt: new Date(clock.now().getTime() + 360_000).toISOString() });
    await expect(authorize()).resolves.toMatchObject({ ownerId: f.salesId });
    await disable(f.salesId);
    const before = (await f.audits()).length;
    await expect(authorize()).rejects.toMatchObject({ status: 403 });
    expect((await f.audits()).length).toBeGreaterThan(before);
  });

  it("1: enforces the registration expiry at the boundary even for issued tokens", async () => {
    const f = await fixture();
    await f.service.grant(f.grant);
    const { token, credential } = await f.issue(f.draft);
    const authorize = () => f.service.authorize({ ...f.authorization, token });
    f.advance(119_999);
    await expect(authorize()).resolves.toMatchObject({ dutyId: f.draft });
    f.advance(1);
    const before = (await f.audits()).length;
    await expect(authorize()).rejects.toMatchObject({ status: expect.toBeOneOf([401, 403]) });
    await expect(f.service.exchange({ credential })).rejects.toMatchObject({ status: expect.toBeOneOf([401, 403]) });
    expect((await f.audits()).length).toBeGreaterThanOrEqual(before + 2);
  });

  it("distinguishes page, daily and minute budgets, validates external run IDs, isolates invalid trace context", async () => {
    const f = await fixture();
    const { sql, worker, service, authorization, grant } = f;
    await service.grant({ ...grant, operations: ["list", "claim"] });
    const { token } = await f.issue(f.draft);
    await expect(service.authorize({ ...authorization, token, runId: "job\nforged" }))
      .rejects.toMatchObject({ status: 400, code: "INVALID_RUN_ID" });
    await service.authorize({ ...authorization, token, traceparent: "malformed", runId: "safe" });
    const trace = await sql.selectFrom("worker_audit").select("traceparent").where("run_id", "=", "safe")
      .executeTakeFirstOrThrow();
    expect(trace.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
    const limited = createWorkerService(f.db, { ...f.clock, pageLimit: 5, dailyLimit: 2, minuteLimit: 50 });
    await expect(limited.authorize({ ...authorization, token, limit: 6 }))
      .rejects.toMatchObject({ status: 400, code: "INVALID_LIMIT" });
    await limited.authorize({ ...authorization, token, limit: 5 });
    // Seed the counter for the read-only authorization probe.
    await sql.insertInto("worker_limits").values({ bucket: "day:" + worker.id,
      period: f.clock.now().toISOString().slice(0, 10), attempts: 2 }).execute();
    await expect(limited.authorize({ ...authorization, token, operation: "claim" }))
      .rejects.toMatchObject({ status: 429, code: "WORKER_DAILY_LIMIT" });
    const throttled = createWorkerService(f.db, { ...f.clock, minuteLimit: 1 });
    f.advance(60_000);
    await throttled.authorize({ ...authorization, token });
    await expect(throttled.authorize({ ...authorization, token, runId: "first" })).rejects.toMatchObject({status: 429});
    f.advance(100);
    await expect(throttled.authorize({ ...authorization, token }))
      .rejects.toMatchObject({ status: 429, code: "WORKER_RATE_LIMIT" });
    expect((await f.audits()).filter(row => row.details_json.includes("WORKER_RATE_LIMIT")))
      .toMatchObject([{ run_id: "first", attempts: 2, last_at: f.clock.now().toISOString() }]);
  });

  it.each(["backlog", "probe failure"])("allows stop and preserves human review during %s", async mode => {
    const f = await fixture();
    const { admin, sql, worker, clock, grant, service, db, registration } = f;
    const { version } = await service.grant(grant);
    const { token, credential } = await f.issue(f.draft);
    const extra = await service.register({ ...registration, displayName: "CLI" });
    const third = await service.register({ ...registration, displayName: "Bulk" });
    const fourth = await service.register({ ...registration, displayName: "Bulk2" });
    for (const state of ["pending", "working", "waiting", "review"] as const) {
      await seedAssignment(f, state);
    }
    const env = {
      PROOD_AUDIT_BACKPRESSURE_MODE: "enforce", PROOD_AUDIT_BACKPRESSURE_MAX_PENDING: "1",
      PROOD_AUDIT_BACKPRESSURE_CACHE_TTL_MS: "0",
    };
    const guard = createAuditBackpressureGuard({
      clock, policy: resolveAuditBackpressurePolicyFromEnv(env),
      uow: mode === "backlog" ? db.uow : { async run() { throw new Error("probe offline"); } },
    });
    const status = await guard.getStatus();
    expect(status.active).toBe(true);
    expect(status.reasons.includes("probe_failed")).toBe(mode === "probe failure");
    const protectedService = createWorkerService(f.db, {
      ...clock, checkCapacity: () => guard.enforceOrThrow("worker.operation"),
    });
    const outbox = () => sql.selectFrom("outbox_events").select("event_id").execute();
    const count = (await outbox()).length;
    const denied = [
      () => protectedService.register(registration),
      () => protectedService.grant({ ...grant, expectedVersion: version, operations: [] }),
      () => protectedService.exchange({ credential }),
      () => protectedService.authorize({ ...f.authorization, token }),
    ];
    const auditCount = (await f.audits()).length;
    for (const call of denied) await expect(call()).rejects.toMatchObject({ status: 503 });
    for (const call of denied) {
      await expect(call()).rejects.toMatchObject({ status: 503, code: "AUDIT_BACKPRESSURE" });
    }
    expect(await outbox()).toHaveLength(count);
    expect((await f.audits()).length).toBe(auditCount + denied.length);
    expect((await f.audits()).filter(row => row.attempts === 2)).toHaveLength(denied.length);
    expect(await f.audits()).toContainEqual(expect.objectContaining({
      operation: "list", worker_id: worker.id, duty_id: f.draft, owner_id: f.approverId,
      run_id: f.authorization.runId, details_json: expect.stringContaining("AUDIT_BACKPRESSURE"),
    }));
    await protectedService.stop({ ...admin, userId: f.approverId, workerIds: [worker.id], reason: "contain" });
    await protectedService.stop({ ...admin, workerIds: [third.id, fourth.id], reason: "bulk" });
    const exit = await runAdminCli(["admin", "worker-stop", f.workspaceId, "incident", extra.id],
      { db, env, clock, writeLine: () => {} });
    expect(exit).toBe(0);
    expect(await f.audits()).toContainEqual(expect.objectContaining({
      operation: "stop", worker_id: extra.id, details_json: expect.stringContaining('"actor":"host"'),
    }));
    const suspended = await sql.selectFrom("ai_workers").select("id").where("status", "=", "suspended").execute();
    expect(suspended.map(r => r.id).sort()).toEqual([worker.id, extra.id, third.id, fourth.id].sort());
    const assignments = await sql.selectFrom("worker_assignments").selectAll().execute();
    for (const id of ["pending", "working", "waiting"]) {
      expect(assignments.find(a => a.id === id)).toMatchObject({
        state: "returned", claim_id: null, expires_at: null, reason: expect.any(String),
      });
    }
    expect(assignments.find(a => a.id === "review")?.state).toBe("review");
    const restart = { ...admin, workerId: worker.id, expectedVersion: version + 1 };
    await expect(protectedService.restart(restart)).rejects.toMatchObject({ status: 503, code: "AUDIT_BACKPRESSURE" });
    await expect(service.restart({ ...restart, userId: f.approverId })).rejects.toMatchObject({ status: 403 });
    await expect(service.authorize({ ...f.authorization, token })).rejects.toMatchObject({ status: 401 });
    await service.restart(restart);
    await expect(service.exchange({ credential })).rejects.toMatchObject({ status: 401 });
    await expect(service.authorize({ ...f.authorization, token })).rejects.toMatchObject({ status: 401 });
    expect(await sql.selectFrom("worker_assignments").selectAll().orderBy("id").execute())
      .toEqual(assignments.sort((a,b) => a.id.localeCompare(b.id)));
  });

  it("2/3: isolates HTTP audiences even alongside a valid session, hides out-of-scope projects", async () => {
    const f = await fixture();
    const { db, workspaceId, adminId, clock, work, service, grant } = f;
    const created = await work.manageBusinessApps(f.actor, workspaceId, { kind: "create", input: {
      displayName: "Source", origin: "https://crm.example", ownerId: adminId,
      projectIds: [grant.projectId], operations: ["task.read"],
    } });
    if (!created.ok) throw new Error(created.code);
    const id = created.data.apps[0]!.id;
    const rotated = await work.manageBusinessApps(f.actor, workspaceId, {
      kind: "rotate", id, input: { expectedVersion: 1 },
    });
    if (!rotated.ok || !rotated.data.clientSecret) throw new Error("Missing business secret");
    const business = await work.issueBusinessAppToken({ clientId: id, secret: rotated.data.clientSecret });
    if (!("accessToken" in business)) throw new Error(business.error);
    const identity = { authProvider: "oidc-test", authSubject: "admin" };
    await db.uow.run(repos => repos.users.linkAuthIdentity({
      ...identity, userId: adminId, createdAt: clock.now().toISOString(),
    }));
    const cookie = "session=valid";
    const app = createApp({
      dbHealth: db, uow: db.uow, idGenerator: f.idGenerator, clock,
      businessAppHttps: true, integrationBaseUrl: origin, workerService: service, trustedOrigins: [origin],
      auth: {
        async handler() { return new Response(null, { status: 404 }); },
        async getSession(headers) {
          return headers.get("cookie") === cookie ? {
            ...identity, sessionId: "test", email: "admin@p23.test", emailVerified: true,
            name: "Admin", expiresAt: f.registration.expiresAt,
          } : null;
        },
        async revokeUserSessions() {},
      },
      // Intentionally permissive sentinel: the worker boundary must reject before delegation.
      mcpHandler: { async handleRequest() { return new Response("MCP"); } },
    });
    const request = (path: string, headers: Record<string, string>) => app.request(origin + path, { headers });
    const exchange = (secret: string, headers: Record<string, string> = {}) =>
      app.request(origin + "/api/worker/oauth/token", {
        method: "POST", headers: {
          authorization: "Basic " + btoa("worker:" + secret),
          "content-type": "application/x-www-form-urlencoded", ...headers,
        }, body: "grant_type=client_credentials",
      });
    const management = "/api/v1/workspaces/" + workspaceId + "/workers";
    const access = (projectId: string) => "/api/worker/v1/projects/" + projectId + "/access";
    const integration = "/api/integrations/v1/tasks/" + f.idGenerator.next("tsk");
    const bearer = (token: string) => ({ authorization: "Bearer " + token });
    expect((await request(management, { cookie })).status).toBe(200);
    expect((await request("/mcp", bearer("mcp-fixture"))).status).toBe(200);
    const { workspaceId: _workspaceId, userId: _userId, ...grantBody } = grant;
    const verifyDeniedExtendPost = await guardWorkerDenial(db, "extend", workspaceId, adminId, f.worker.id);
    const adminExtension = await app.request(origin + management + "/extend", {
      method: "POST", headers: { cookie, origin, "content-type": "application/json" },
      body: JSON.stringify({ workerId: f.worker.id, ownerId: f.approverId, expectedVersion: 1,
        expiresAt: new Date(f.clock.now().getTime() + 360_000).toISOString() }),
    });
    expect(adminExtension.status).toBe(403);
    await verifyDeniedExtendPost();
    const adminGrant = (body: object) => app.request(origin + management + "/grant", {
      method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(body),
    });
    expect((await adminGrant({ ...grantBody, cli: true })).status).toBe(400);
    expect((await adminGrant(grantBody)).status).toBe(200);
    const issue = () => service.issue({ ...f.admin, dutyId: f.draft });
    const old = await issue();
    const { credential } = await issue();
    const rejected = async (secret: string, code: string, headers?: Record<string, string>) => {
      const verify = await guardRejectedWrite(db, [
        "worker_tokens", "worker_credentials", "worker_grants", "worker_duties", "ai_workers",
        "worker_assignments", "worker_operations", "worker_results", "worker_limits",
      ], null);
      const response = await exchange(secret, headers);
      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({ code, retryable: false });
      await verify();
    };
    const before = await f.audits();
    await rejected(old.credential, "INVALID_CREDENTIAL");
    const added = async () => (await f.audits()).filter(row => !before.some(prior => prior.id === row.id));
    const [receipt] = await added();
    expect(receipt).toMatchObject({ operation: "exchange", attempts: 1, workspace_id: null, worker_id: null });
    expect(JSON.parse(receipt!.details_json)).toEqual({ actor: "unknown", outcome: "denied", code: "INVALID_CREDENTIAL" });
    // Anonymous refusals share the first receipt in this minute, even across entry points.
    await rejected(credential, "INVALID_WORKER_AUTH", { cookie });
    await rejected(rotated.data.clientSecret, "INVALID_CREDENTIAL");
    expect(await added()).toEqual([{ ...receipt, attempts: 3 }]);
    const tokenResponse = await exchange(credential);
    expect(tokenResponse.status).toBe(200);
    const { access_token: token } = await tokenResponse.json();
    expect(token).toMatch(/^pwt_/);
    const headers = { ...bearer(token), "x-worker-run-id": "case-3", traceparent };
    const tasks = "/api/worker/v1/tasks";
    expect((await request(tasks, headers)).status).toBe(200);
    for (const foreign of [{ cookie }, bearer(business.accessToken), bearer("mcp-fixture")]) {
      const rejected = await request(tasks, foreign);
      expect(rejected.status).toBe(401);
      expect(await rejected.text()).not.toContain(grant.projectId);
    }
    const allowed = await request(access(grant.projectId), headers);
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual({ allowed: true });
    expect(allowed.headers.get("cache-control")).toContain("no-store");
    const denied = await work.createProject(f.actor, workspaceId, { name: "Other", visibility: "workspace" });
    if (!denied.ok) throw new Error(denied.code);
    const inaccessible = await request(access(denied.data.project.id), headers);
    const missing = await request(access(f.idGenerator.next("prj")), headers);
    expect([inaccessible.status, missing.status]).toEqual([404, 404]);
    expect(await inaccessible.json()).toEqual(await missing.json());
    for (const path of [management, integration, "/mcp"]) {
      expect((await request(path, headers)).status).toBe(401);
      expect((await request(path, { ...headers, cookie })).status).toBe(401);
    }
    for (const other of [bearer("mcp-fixture"), bearer(business.accessToken)]) {
      expect((await request(access(grant.projectId), other)).status).toBe(401);
      expect((await request(access(grant.projectId), { ...other, cookie })).status).toBe(401);
    }
    expect((await request(access(grant.projectId), { cookie })).status).toBe(401);
    expect((await request(access(grant.projectId), { ...headers, cookie })).status).toBe(401);
  });
});
