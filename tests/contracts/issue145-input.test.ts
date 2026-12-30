import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";

const bodyless = [
  "DELETE /api/v1/approval-delegations/:delegationId",
  "DELETE /api/v1/projects/:projectId/cycles/:cycleId",
  "DELETE /api/v1/projects/:projectId/github-webhook",
  "DELETE /api/v1/projects/:projectId/members/:userId",
  "DELETE /api/v1/projects/:projectId/messages/:messageId/reactions/:emoji",
  "DELETE /api/v1/projects/:projectId/messages/:messageId/replies/:replyId/reactions/:emoji",
  "DELETE /api/v1/projects/:projectId/schedules/:jobId",
  "DELETE /api/v1/tasks/:taskRef",
  "DELETE /api/v1/tasks/:taskRef/comments/:commentId/reactions/:emoji",
  "DELETE /api/v1/tasks/:taskRef/followers/:userId",
  "DELETE /api/v1/tasks/:taskRef/reactions/:emoji",
  "DELETE /api/v1/workspaces/:workspaceId/custom-fields/:libraryFieldId",
  "DELETE /api/v1/workspaces/:workspaceId/invitations/:invitationId",
  "DELETE /api/v1/workspaces/:workspaceId/me/favorites/:targetType/:targetId",
  "DELETE /api/v1/workspaces/:workspaceId/members/:userId",
  "DELETE /api/v1/workspaces/:workspaceId/portfolios/:portfolioId",
  "DELETE /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId",
  "POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/archive",
  "POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/read",
  "POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unarchive",
  "POST /api/v1/workspaces/:workspaceId/inbox/:inboxItemId/unread",
  "POST /api/v1/workspaces/:workspaceId/members/:userId/disable",
  "POST /api/v1/workspaces/:workspaceId/members/:userId/enable",
  "POST /api/v1/workspaces/:workspaceId/trash/:itemType/:itemId/restore",
];

it("#145 refuses unexpected JSON before any bodyless mutation, including requests without Content-Length", async () => {
  const f = await setup();
  for (const route of bodyless) {
    const [method, path] = route.split(" ");
    const res = await f.app.request(f.origin + path!.replace(/:\w+/g, "example"), {
      method: method!,
      headers: { cookie: "session=valid", origin: f.origin, "content-type": "application/json" },
      body: JSON.stringify({ unexpected145: "not-for-output" }),
    });
    expect(res.status, route).toBe(400);
    const result = await res.json();
    expect(result, route).toMatchObject({ error: { details: { fields: ["unexpected145"] } } });
    expect(JSON.stringify(result)).not.toContain("not-for-output");
  }
});

it("#145 rejects worker query and body fields before processing or consuming the key", async () => {
  const f = await setup();
  const a = await f.job();
  const before = await f.state(a.assignmentId);
  const unauthenticated = await f.app.request(f.origin + "/api/worker/v1/tasks/" + a.id + "/claim?unexpected145=test", {
    method: "POST",
    headers: { authorization: "Bearer pwt_" + "0".repeat(64), "x-worker-run-id": "test" },
  });
  expect(unauthenticated.status).toBe(401);
  expect(await unauthenticated.json()).toEqual({ code: "INVALID_WORKER_AUTH", retryable: false });
  for (const op of ["claim", "draft", "renew", "wait", "resume", "result", "release"]) {
    for (const response of [
      await a.send(op + "?unexpected145=not-for-output", {}, op),
      await a.send(op, { unexpected145: "not-for-output" }),
    ]) {
      expect(response.status, op).toBe(400);
      expect(await response.json()).toEqual({ code: "INVALID_INPUT", retryable: false, fields: ["unexpected145"] });
    }
  }
  expect(await f.state(a.assignmentId)).toEqual(before);
  expect((await a.send("claim")).status).toBe(200);
});

it("#145 refuses fields belonging to another human worker action before any transition", async () => {
  const f = await setup();
  const a = await f.job();
  const assignmentId = a.assignmentId;
  const before = await f.state(assignmentId);
  for (const [action, extra, field] of [
    ["takeBack", { assignmentId, reason: "private-value" }, "reason"],
    ["assign", { assignmentId }, "assignmentId"],
    ["answer", { assignmentId, reason: "private-value" }, "reason"],
    ["sendBack", { assignmentId, answer: "private-value" }, "answer"],
  ] as const) {
    const res = await a.human({ action, ...extra });
    expect(res.status, action).toBe(400);
    const payload = await res.json();
    expect(payload).toMatchObject({ error: { details: { fields: [field] } } });
    expect(JSON.stringify(payload)).not.toContain("private-value");
    expect(await f.state(assignmentId)).toEqual(before);
  }
  expect((await a.human({ action: "takeBack", assignmentId })).status).toBe(200);
});

it("#145 identifies unknown nested fields on registration and both reorder anchors", async () => {
  const f = await setup();
  const { displayName, ownerId, expiresAt, duties } = f.registration;
  const task = await f.task();
  const invalid = { typo: "private-value" };
  const responses = [
    await f.adminRequest("/workers/register", {
      displayName, ownerId, expiresAt, duties: [...duties, { name: "Two", origins: [], ...invalid }],
    }),
    ...await Promise.all(["expectedBefore", "expectedAfter"].map(key =>
      f.adminRequest("/tasks/" + task.id + "/reorder", { [key]: invalid }))),
  ];
  for (const response of responses) {
    expect(response.status).toBe(400);
    const payload = await response.json();
    expect(payload).toMatchObject({ error: { details: { fields: ["typo"] } } });
    expect(JSON.stringify(payload)).not.toContain("private-value");
  }
});
