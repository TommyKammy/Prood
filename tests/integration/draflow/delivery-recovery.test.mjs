import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { createSystemIdGenerator } from "@prood/application";
import { createDraflowHttpDispatcher, createProodWorker } from "@prood/worker";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createPostgresDatabase, createPostgresSchema, dropPostgresSchema } from "@prood/persistence-postgres";

const { DRAFLOW_CHECKOUT, PROOD_TEST_DB, DATABASE_URL, DRAFLOW_TEST_POSTGRES } = process.env;
assert.ok(DRAFLOW_CHECKOUT && ["sqlite", "postgres"].includes(PROOD_TEST_DB));
const load = path => import(pathToFileURL(resolve(DRAFLOW_CHECKOUT, path)).href);
const { NodeHost } = await load("apps/server/dist/host.js");
const { describeDelivery } = await load("apps/server/dist/business.js");
const { NodeRegistry } = await load("packages/core/dist/index.js");
const { standardNodes } = await load("packages/nodes/dist/index.js");

test("lost reply, receiver restart and late lease owner produce one Draflow business run", { timeout: 30000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), "prood-delivery-"));
  const pg = PROOD_TEST_DB === "postgres";
  const schema = "delivery_" + randomUUID().replaceAll("-", "");
  if (pg) {
    assert.ok(DATABASE_URL && DRAFLOW_TEST_POSTGRES);
    await createPostgresSchema(DATABASE_URL, schema);
  }
  const db = pg ? createPostgresDatabase({ connectionString: DATABASE_URL, schema })
    : createSqliteDatabase({ filePath: join(dir, "prood.db") });
  const ids = createSystemIdGenerator();
  const organization = ids.next("wks"), project = ids.next("prj");
  const executions = [], receipts = [];
  const open = () => new NodeHost(join(dir, "draflow.db"), {
    organization, registry: new NodeRegistry().registerAll(standardNodes),
    ...(pg && { shared: { organization, connectionString: DRAFLOW_TEST_POSTGRES } }),
    prepareBusiness: async (_workspace, _event, _rule, run) => {
      executions.push(run);
      return { status: "prepared" };
    },
  });
  let host, late;
  const delayed = Promise.withResolvers();
  const token = randomUUID();
  // Test-only adapter. Intake and durable deduplication are entirely Draflow's.
  const bridge = createServer(async (req, res) => {
    try {
      assert.equal(req.url, "/api/v1/prood/deliveries");
      assert.equal(req.method, "POST");
      assert.equal(req.headers.authorization, "Bearer " + token);
      let raw = "";
      for await (const bytes of req) raw += bytes;
      const delivery = JSON.parse(raw);
      assert.equal(delivery.organization, organization);
      assert.equal(delivery.project, project);
      const key = describeDelivery(delivery).key;
      assert.equal(req.headers["idempotency-key"], key);
      const runId = host.acceptBusiness(delivery);
      receipts.push(runId);
      if (receipts.length === 1) return res.destroy();
      const reply = () => res.writeHead(202).end(JSON.stringify({ runId, deliveryId: key }));
      if (receipts.length === 2) {
        late = reply;
        delayed.resolve();
      } else reply();
    } catch (error) {
      res.destroy();
      delayed.reject(error);
    }
  });
  t.after(async () => {
    bridge.closeAllConnections();
    bridge.close();
    await host?.close();
    await db.close();
    if (pg) await dropPostgresSchema(DATABASE_URL, schema);
    rmSync(dir, { recursive: true, force: true });
  });
  await db.migrate();
  host = open();
  bridge.listen(0, "127.0.0.1");
  await once(bridge, "listening");
  let now = Date.now();
  const clock = { now: () => new Date(now) };
  const createdAt = clock.now().toISOString();
  const delivery = {
    organization, project, event: ids.next("evt"), rule: "r", revision: 1,
    proposal: {
      task: ids.next("tsk"), version: 1, delegate: ids.next("usr"), delegation: 1,
      fields: { statusId: null, assigneeId: null }, origin: null, cause: null, ancestry: ["r"],
      definition: { when: "manual", action: { field: "assigneeId", value: null } },
    },
  };
  await db.uow.run(async r => {
    await r.workspaces.create({ id: organization, name: "Test", slug: "test", createdAt });
    await r.projects.create({ id: project, workspaceId: organization, name: "Test",
      kind: "general", visibility: "workspace", description: "", createdAt });
    await r.automation.enqueue(delivery, null, createdAt);
  });
  const dispatch = createDraflowHttpDispatcher({
    baseUrl: "http://127.0.0.1:" + bridge.address().port, serviceToken: token,
  });
  const worker = () => createProodWorker({
    uow: db.uow, clock, automationDispatcher: dispatch, leaseMs: 100, retryBaseDelayMs: 0, onError: () => {},
  });
  assert.equal(await worker().runAutomationOnce(), false);
  assert.equal(receipts.length, 1);
  for (let i = 0; i < 200 && host.receipt(receipts[0]).outcome !== "success"; i++) await delay(25);
  assert.equal(host.receipt(receipts[0]).outcome, "success");
  await host.close();
  host = open();
  const stale = worker();
  const first = stale.runAutomationOnce();
  await Promise.race([delayed.promise, first.then(() => assert.fail("Missing delayed acknowledgement"))]);
  now += 101;
  assert.equal(await worker().runAutomationOnce(), true);
  late();
  assert.equal(await first, false);
  assert.equal((await stale.getMetrics()).counters.automationConfirmLost, 1);
  assert.deepEqual(receipts, Array(3).fill(receipts[0]));
  assert.throws(() => host.acceptBusiness({ ...delivery, revision: 2 }), /conflict/i);
  assert.throws(() => host.acceptBusiness({ ...delivery, proposal: { ...delivery.proposal, version: 2 } }), /conflict/i);
  assert.deepEqual(executions, [receipts[0]]);
  const stored = await db.kysely.selectFrom("automation_deliveries")
    .select(["dispatch_attempts", "dispatch_uncertain", "run_id", "reason"]).executeTakeFirstOrThrow();
  assert.deepEqual(stored, { dispatch_attempts: 3, dispatch_uncertain: 0, run_id: receipts[0], reason: null });
});
