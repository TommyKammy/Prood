import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { createLocalFsAttachmentStorage } from "@prood/integration-storage";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { it, expect } from "vitest";
import { setup } from "./worker-job-harness.js";

const inventory = readFileSync("docs/mutation-inventory.md", "utf8");
const routes = Array.from(inventory.matchAll(/^\| (POST|PUT|PATCH|DELETE) \| \[`([^`]+)`\]/gm),
  ([, method, path]) => ({ method: method!, path: path! }));

// Tested separately with actual bearer credentials in issue145-input and stage5a-34.
const separate = new Set([
  ...["claim", "draft", "renew", "resume", "wait", "release", "result"].map(op => "POST /api/worker/v1/tasks/:id/" + op),
  "POST /api/integrations/v1/tasks", "POST /api/integrations/v1/tasks/:id/source-state",
  // Authentication and the externally defined GitHub event envelope are not business request bodies.
  "POST /api/worker/oauth/token", "POST /api/v1/auth/password-reset/complete", "POST /api/webhooks/github/:webhookId",
]);

it("#145 rejects unknown body and query fields across the registered HTTP routes", async ({ onTestFinished }) => {
  const rootDir = mkdtempSync(join(tmpdir(), "prood-145-"));
  onTestFinished(() => rmSync(rootDir, { recursive: true, force: true }));
  const f = await setup({}, {
    attachmentStorage: createLocalFsAttachmentStorage({ rootDir }),
    timelineHistory: { newer: true, summary: true, navigation: true, bookmark: true },
  });
  const task = await f.task();
  const values: Record<string, string> = {
    workspaceId: f.workspaceId, projectId: f.project.id, userId: f.approverId,
    taskRef: task.id, taskId: task.id, sectionId: f.idGenerator.next("sec"),
    statusId: f.idGenerator.next("sts"), cycleId: f.idGenerator.next("cyc"),
    portfolioId: f.idGenerator.next("ptf"), jobId: f.idGenerator.next("sch"),
    attachmentId: f.idGenerator.next("att"),
  };
  const snapshot = async () => ({
    tasks: await f.sql.selectFrom("tasks").selectAll().orderBy("id").execute(),
    approvals: await f.sql.selectFrom("task_approvals").selectAll().orderBy("id").execute(),
    events: await f.sql.selectFrom("outbox_events").select("id").orderBy("id").execute(),
    inbox: await f.sql.selectFrom("inbox_items").select("id").orderBy("id").execute(),
    mail: await f.sql.selectFrom("email_notifications").select("id").orderBy("id").execute(),
  });
  const before = await snapshot();
  const remaining = new Set(separate);
  for (const { method, path } of routes) {
    if (remaining.delete(method + " " + path)) continue;
    const url = new URL(path.replace(/:(\w+)/g, (_, key) => key === "templateId"
      ? f.idGenerator.next(path.includes("project-templates") ? "ptm" : "ttm")
      : values[key] ?? "example"), f.origin);
    if (/^\/api\/v1\/(approval-|due-change-)/.test(path) || path.endsWith("/timeline/bookmark")) {
      url.searchParams.set("workspaceId", f.workspaceId);
    }
    if (path.startsWith("/api/v1/attachments/:attachmentId")) {
      // Missing Content-Type must not turn a supplied body into an empty request.
      const response = await f.app.request(url.href, {
        method, headers: { cookie: "session=valid", origin: f.origin },
        body: new TextEncoder().encode('{"unexpected145":"private-value"}'),
      });
      expect(response.status, path).toBe(400);
      expect(await response.text()).not.toContain("private-value");
    }
    for (const part of ["body", "query"]) {
      const label = [method, path, part].join(" ");
      const query = part === "query";
      if (query) url.searchParams.set("unexpected145", "private-value");
      const headers = new Headers({ cookie: "session=valid", origin: f.origin });
      let body: FormData | string;
      const csv = path.endsWith("/import-csv");
      if (path === "/api/v1/attachments") {
        headers.set("x-prood-upload", "1");
        body = new FormData();
        body.set("workspaceId", f.workspaceId);
        body.set("ownerType", "task");
        body.set("ownerId", task.id);
        body.set("file", new Blob(["example"], { type: "text/plain" }), "example.txt");
        if (!query) body.set("unexpected145", "private-value");
      } else if (csv) {
        headers.set("content-type", "text/csv; charset=utf-8");
        headers.set("x-prood-upload", "1");
        body = query ? "title\nExample" : "title,unexpected145\nExample,private-value";
      } else {
        headers.set("content-type", "application/json");
        body = JSON.stringify(query ? {} : { unexpected145: "private-value" });
      }
      const response = await f.app.request(url.href, { method, headers, body });
      const result = await response.json();
      expect(response.status, label).toBe(400);
      expect(result, label).toMatchObject({ error: { details: csv && !query
        ? { errors: [{ row: 1, field: "unexpected145" }] }
        : { fields: ["unexpected145"] } } });
      expect(JSON.stringify(result), label).not.toContain("private-value");
    }
  }
  expect([...remaining]).toEqual([]);
  expect(await snapshot()).toEqual(before);
}, 30000);

it.each(["read", "write"] as const)("#145 audits a denied parent %s exactly once without changing the task", async action => {
  const evaluator = createProodAccessKitEvaluator({ mode: "dual" });
  const evaluate = evaluator.evaluate.bind(evaluator);
  const f = await setup({}, { authzEvaluator: evaluator });
  const parent = await f.task();
  const child = await f.task();
  evaluator.evaluate = input => input.resourceId === parent.id && input.action === action
    ? { allowed: false, mode: "dual", matched: false, deniedByDualEnforcement: true,
        accessKitOutcome: "deny", reasonCode: "MANDATORY_DENY" }
    : evaluate(input);
  const tasks = () => f.sql.selectFrom("tasks").selectAll().orderBy("id").execute();
  const before = await tasks();
  const events = () => f.sql.selectFrom("outbox_events").selectAll().execute();
  const send = async (method: string, path: string, body: object, eventType: string, targetId: string, field: string) => {
    const prior = await events();
    const response = await f.app.request(f.origin + "/api/v1/" + path, {
      method, headers: { cookie: "session=valid", origin: f.origin, "content-type": "application/json" },
      body: JSON.stringify({ title: "private-value", ...body }),
    });
    expect(response.status).toBe(action === "read" ? 404 : 403);
    expect(await response.text()).not.toContain("private-value");
    expect(await tasks()).toEqual(before);
    const added = (await events()).filter(row => !prior.some(previous => previous.id === row.id));
    expect(added).toEqual([expect.objectContaining({
      actor_user_id: f.adminId, target_id: targetId, event_type: eventType,
      reason_code: "ACCESSKIT_DUAL_DENY", outcome: "denied",
    })]);
    expect(added[0]!.payload_json).not.toContain("private-value");
    expect(added[0]!.payload_json).not.toContain(parent.id);
    expect(JSON.parse(added[0]!.payload_json)).toMatchObject({ changedFields: [field] });
  };
  const version = before.find(row => row.id === child.id)!.version;
  for (const prefix of ["", "workspaces/" + f.workspaceId + "/"]) {
    await send("PATCH", prefix + "tasks/" + child.id, { parentTaskId: parent.id, expectedVersion: version },
      "task.update.denied", child.id, "parentTaskId");
  }
  if (action === "read") {
    await send("POST", "projects/" + f.project.id + "/tasks", { insertBeforeTaskId: parent.id, idempotencyKey: "denied-parent" },
      "task.create.denied", f.project.id, "insertBeforeTaskId");
  }
});

it("#145 records cross-project reorder denials without exposing the neighboring task", async () => {
  const evaluator = createProodAccessKitEvaluator({ mode: "dual" });
  const evaluate = evaluator.evaluate.bind(evaluator);
  const f = await setup({}, { authzEvaluator: evaluator });
  const parent = await f.task();
  const other = await f.work.createProject(f.admin, f.workspaceId, { name: "Other", visibility: "private" });
  if (!other.ok) throw Error("Failed to create sibling project");
  const sibling = (projectId: typeof f.project.id, position: number) =>
    f.db.uow.run(repos => repos.tasks.create({
      id: f.idGenerator.next("tsk"), workspaceId: f.workspaceId, projectId, parentTaskId: parent.id,
      statusId: null, title: "Sibling", description: "", assigneeId: null, createdBy: f.adminId,
      dueOn: null, position, sortOrder: position ? "a1" : "a0", createdAt: f.clock.now().toISOString(),
    }));
  const target = await sibling(f.project.id, 0);
  const neighbor = await sibling(other.data.project.id, 1);
  evaluator.evaluate = input => input.resourceId === neighbor.id && input.action === "read"
    ? { allowed: false, mode: "dual", matched: false, deniedByDualEnforcement: true,
        accessKitOutcome: "deny", reasonCode: "MANDATORY_DENY" }
    : evaluate(input);
  const anchor = { version: neighbor.version, updatedAt: neighbor.updatedAt, sortOrder: neighbor.sortOrder };
  const events = () => f.sql.selectFrom("outbox_events").selectAll().execute();
  for (const field of ["beforeTaskId", "afterTaskId"]) {
    const before = await events();
    const response = await f.app.request(f.origin + "/api/v1/tasks/" + target.id + "/reorder", {
      method: "POST", headers: { cookie: "session=valid", origin: f.origin, "content-type": "application/json" },
      body: JSON.stringify({
        expectedVersion: target.version, expectedUpdatedAt: target.updatedAt, [field]: neighbor.id,
        [field === "beforeTaskId" ? "expectedBefore" : "expectedAfter"]: anchor,
      }),
    });
    expect(response.status).toBe(400);
    const added = (await events()).filter(row => !before.some(previous => previous.id === row.id));
    expect(added).toEqual([expect.objectContaining({
      event_type: "task.update.denied", action: "task.reorder", outcome: "denied",
      target_id: target.id, actor_user_id: f.adminId, reason_code: "ACCESSKIT_DUAL_DENY",
    })]);
    expect(added[0]!.payload_json).not.toContain(neighbor.id);
    expect(JSON.parse(added[0]!.payload_json)).toMatchObject({ changedFields: [field] });
    expect(await f.db.uow.run(repos => repos.tasks.findById(target.id))).toEqual(target);
  }
});
