// Explicit two-checkout test. Requires built Prood and Draflow, never silently skips.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import {
  createDraflowHostAdapter,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
} from "@prood/application";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import {
  createPostgresDatabase, createPostgresSchema, dropPostgresSchema,
} from "@prood/persistence-postgres";

const { DRAFLOW_CHECKOUT, PROOD_TEST_DB, DATABASE_URL, DRAFLOW_TEST_POSTGRES } = process.env;
assert.ok(DRAFLOW_CHECKOUT, "Set DRAFLOW_CHECKOUT to a built Draflow checkout");
assert.ok(["sqlite", "postgres"].includes(PROOD_TEST_DB), "Set PROOD_TEST_DB");
const load = (path) => import(pathToFileURL(resolve(DRAFLOW_CHECKOUT, path)).href);
const { WorkflowWorker } = await load("apps/server/dist/workflow-worker.js");
const { SqliteDecisionArchive } = await load("apps/server/dist/decision-audit.js");
const { createRecordedRuleNode, createRuleEvaluateNode } = await load("packages/rule-node/dist/index.js");
const { changeSetWorkflow, CHANGE_SET_WORKFLOW_ID, CHANGE_SET_TRIGGER_ID } =
  await load("apps/server/test/fixtures/i1b/change-set.mjs");

async function database(dir, t) {
  if (PROOD_TEST_DB === "sqlite") {
    return createSqliteDatabase({ filePath: join(dir, "prood.db") });
  }
  assert.ok(DATABASE_URL && DRAFLOW_TEST_POSTGRES, "Both test databases are required");
  const schema = "prood_replay_" + randomUUID().replaceAll("-", "");
  await createPostgresSchema(DATABASE_URL, schema);
  t.after(() => dropPostgresSchema(DATABASE_URL, schema));
  return createPostgresDatabase({ connectionString: DATABASE_URL, schema });
}

function unwrap(result) {
  assert.equal(result.ok, true);
  return result.data;
}

async function until(check) {
  for (let count = 0; count < 400; count++) {
    const value = await check();
    if (value) return value;
    await delay(50);
  }
  assert.fail("Workflow did not reach its expected state");
}

test("agent change set uses recorded approval, command, rule and HTTP facts during comparison", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "prood-replay-"));
  let worker, db, archive;
  t.after(async () => {
    await worker?.close();
    archive?.close();
    await db?.close();
    rmSync(dir, { recursive: true, force: true });
  });
  db = await database(dir, t);
  await db.migrate();
  const ids = createSystemIdGenerator();
  const deps = { uow: db.uow, idGenerator: ids, clock: { now: () => new Date() } };
  const workspace = ids.next("wks");
  const admin = ids.next("usr");
  const requester = ids.next("usr");
  const as = userId => ({ userId, actorType: "user", channel: "web" });
  const createdAt = new Date().toISOString();
  await db.uow.run(async repos => {
    await repos.workspaces.create({ id: workspace, slug: workspace, name: "Audit", createdAt });
    for (const [userId, role] of [[admin, "admin"], [requester, "member"]]) {
      await repos.users.create({ id: userId, email: userId + "@example.test", displayName: userId, createdAt });
      await repos.memberships.create({ id: ids.next("mbr"), workspaceId: workspace, userId, role, createdAt });
    }
  });
  const work = createWorkUseCases(deps);
  const approvals = createWorkflowApprovalUseCases(deps);
  const { project } = unwrap(await work.createProject(as(admin), workspace, { name: "Release", visibility: "workspace" }));
  const { task } = unwrap(await work.createTask(as(admin), project.id, { title: "Ship", dueOn: "2027-01-01" }));
  const leadPolicy = { id: "agent-change.project-lead", revision: 1 };
  await approvals.upsertPolicy({
    workspaceId: workspace, policyId: leadPolicy.id, revision: 1,
    mode: "single", approvalMs: 86_400_000, approvers: [admin],
  });

  const { resolveRule, ...adapter } = createDraflowHostAdapter(deps, workspace);
  const rule = await resolveRule({ id: "agent-change.route", revision: 1 });
  assert.ok(rule);
  const graph = changeSetWorkflow({
    rule, leadPolicy, adminPolicy: { id: "agent-change.workspace-admin", revision: 1 },
    approvalStepId: "reviewer", notifyUrl: "https://notify.example.test/change",
  });
  const calls = [];
  let requested;
  const claim = adapter.delivery.claim;
  adapter.delivery.claim = async (input) => {
    const item = await claim(input);
    if (item?.eventType === "operation.requested") requested = item;
    return item;
  };
  for (const port of Object.values(adapter)) {
    for (const [name, fn] of Object.entries(port)) {
      port[name] = (...args) => { calls.push(name); return fn(...args); };
    }
  }
  archive = new SqliteDecisionArchive(join(dir, "private.db"));
  const decisionAudit = {
    archive, workflowIds: [CHANGE_SET_WORKFLOW_ID], buildId: "prood-replay-test",
    retentionMs: 120_000, recordedRuleNode: createRecordedRuleNode,
  };
  worker = new WorkflowWorker({
    ledgerPath: join(dir, "ledger.db"), organization: workspace, adapter,
    routes: { "agent.taskChangeSet": { workflowId: graph.id, triggerNodeId: CHANGE_SET_TRIGGER_ID } },
    nodes: [createRuleEvaluateNode({ resolve: (...args) => {
      calls.push("resolve");
      return resolveRule(...args);
    } })],
    ...(PROOD_TEST_DB === "postgres" && { shared: { connectionString: DRAFLOW_TEST_POSTGRES } }),
    host: {
      decisionAudit,
      fetch: async () => { calls.push("send"); return Response.json({ accepted: true }); },
    },
  });
  const { host } = worker;
  host.activate(graph.id, host.publish(graph));
  const agent = { userId: requester, actorType: "agent", channel: "mcp", clientId: "release-agent" };
  const { request } = unwrap(await approvals.requestAgentTaskChangeSet(agent, {
    workspaceId: workspace, agentId: agent.clientId,
    changes: [{ taskRef: task.id, dueOn: "2027-02-01" }], idempotencyKey: "change-1",
  }));
  const started = await worker.deliverNext();
  assert.equal(started.status, "started");
  assert.equal(started.confirmed, true);
  const { runId } = started;
  const pending = await until(async () =>
    unwrap(await approvals.listPendingApprovalRequests(as(admin), workspace)).items
      .find(item => item.operationId === request.operationId));
  assert.equal(unwrap(await work.getTask(as(admin), task.id)).task.dueOn, "2027-01-01");
  const decision = unwrap(await approvals.answerPendingApprovalRequest(as(admin), workspace,
    pending.requestId, { answer: "approve", requestKey: "approve-1" }));
  assert.equal(decision.status, "accepted");
  assert.equal((await worker.deliverNext()).status, "decision");
  await until(() => host.receipt(runId).state === "finished");
  assert.equal(host.receipt(runId).outcome, "success");
  const applied = unwrap(await work.getTask(as(admin), task.id)).task;
  assert.equal(applied.dueOn, "2027-02-01");
  for (const name of ["resolve", "create", "execute", "send"]) {
    assert.equal(calls.filter(call => call === name).length, 1, name);
  }

  const before = [...calls];
  // A redelivery after the run has finished still resolves to the original
  // run. A different payload under its permanent event key must never run.
  const redeliver = payload => host.accept(graph.id, CHANGE_SET_TRIGGER_ID,
    { key: requested.eventId, items: [{ json: payload }] }, { operationEvent: true });
  assert.equal(redeliver(requested.payload), runId);
  assert.throws(() => redeliver({ ...requested.payload, facts: { targetCount: 5 } }),
    { reason: "event_id_reused" });

  const verify = (actor, id, revision) =>
    approvals.verifyDraflowDecision(actor, workspace, host, id, revision);
  const unavailable = { status: "unavailable", reason: "missing" };
  assert.deepEqual(await verify(as(requester), runId), unavailable);
  assert.deepEqual(await verify({ ...agent, userId: admin }, runId), unavailable);
  assert.deepEqual(await approvals.verifyDraflowDecision(as(admin), ids.next("wks"), host, runId), unavailable);
  for (const denied of ["audit_log", "task"]) {
    const restricted = createWorkflowApprovalUseCases({
      ...deps,
      authzEvaluator: {
        getMode: () => "dual",
        evaluate: ({ resourceType }) => ({
          allowed: resourceType !== denied,
          deniedByDualEnforcement: resourceType === denied,
        }),
      },
    });
    assert.deepEqual(await restricted.verifyDraflowDecision(as(admin), workspace, host, runId), unavailable);
  }
  assert.deepEqual(await verify(as(admin), runId), {
    status: "matched", revision: 1, comparedRevision: 1, differences: [],
  });
  const candidate = structuredClone(graph);
  candidate.nodes.find(n => n.id === "apply").parameters.input = { changed: true };
  const revision = host.publish(candidate);
  const changed = await verify(as(admin), runId, revision);
  assert.equal(changed.status, "different");
  assert.ok(changed.differences.some(d => d.nodeId === "apply" && d.field === "arguments"));
  assert.equal((await verify(as(admin), runId)).status, "matched");
  decisionAudit.buildId = "other-build";
  assert.deepEqual(await verify(as(admin), runId), { status: "unavailable", reason: "environment" });
  assert.deepEqual(calls, before, "no live port, resolver or network access during replay");
  assert.deepEqual(unwrap(await work.getTask(as(admin), task.id)).task, applied);
  assert.equal(await worker.deliverNext(), undefined);
});
