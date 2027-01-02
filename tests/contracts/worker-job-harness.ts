import { expect } from "vitest";
import { createWorkerService, type WorkerOptions } from "@prood/persistence-common";
import { createApp } from "@prood/server";

import { setupHarness } from "./automation-harness.js";

export async function setup(
  options: WorkerOptions = {},
  features: Pick<Parameters<typeof createApp>[0], "llmGateway" | "aiSecretCipher" | "attachmentStorage" | "timelineHistory" | "authzEvaluator"> = {},
  pilot = false,
  luna = false,
) {
  const h = await setupHarness();
  const { workspaceId, adminId, approverId, project, db, idGenerator } = h;
  const sql = db.kysely;
  let millis = pilot ? Date.now() : h.clock.now().getTime();
  const clock = { now: () => pilot ? new Date() : new Date(millis) };
  let blocked = false;
  const service = createWorkerService(db, {
    ...clock,
    leaseSeconds: 5,
    ...options,
    async checkCapacity() {
      if (blocked) throw Error("backlog");
    },
  });
  const actor = { workspaceId, userId: adminId };
  const registration = {
    ...actor,
    ownerId: approverId,
    backupId: null,
    displayName: "Agent",
    expiresAt: new Date(millis + 3600000).toISOString(),
    duties: [{ name: "Draft", origins: ["https://docs.example"] }],
  };
  const worker = await service.register(registration);
  const dutyId = worker.duties[0]!.id;
  await service.grant({
    ...actor,
    dutyId,
    expectedVersion: 1,
    projectId: project.id,
    operations: pilot ? ["list", "claim", "renew", "result"] : ["list", "claim", "renew", "wait", "resume", "release", "result", "operations"],
  });
  const issued = await service.issue({ ...actor, dutyId });
  const { accessToken } = await service.exchange(issued);
  const identity = { authProvider: "oidc-test", authSubject: "admin" };
  await db.uow.run((repos) =>
    repos.users.linkAuthIdentity({ ...identity, userId: adminId, createdAt: clock.now().toISOString() }),
  );
  const origin = "https://prood.test";
  let sessionRevocations = 0;
  const app = createApp({
    ...features,
    dbHealth: db,
    uow: db.uow,
    idGenerator,
    clock,
    businessAppHttps: true,
    workerService: service,
    lunaAnnouncementProjectId: luna ? project.id : undefined,
    trustedOrigins: [origin],
    auth: {
      async handler() {
        return new Response(null, { status: 404 });
      },
      async getSession(headers) {
        if (headers.get("cookie") === "session=other") return { ...identity, authSubject: "other", sessionId: "other", email: "other@p23.test", emailVerified: true, name: "Other", expiresAt: registration.expiresAt };
        return headers.get("cookie") === "session=valid"
          ? {
              ...identity,
              sessionId: "test",
              email: "admin@p23.test",
              emailVerified: true,
              name: "Admin",
              expiresAt: registration.expiresAt,
            }
          : null;
      },
      async revokeUserSessions() { sessionRevocations++; },
    },
  });
  const admin = (path: string, body: object) =>
    app.request(origin + "/api/v1/workspaces/" + workspaceId + path, {
      method: "POST",
      headers: { cookie: "session=valid", origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const task = async (pilotDescription?: string) => {
    const row = await db.uow.run((repos) =>
      repos.tasks.create({
        id: idGenerator.next("tsk"),
        workspaceId,
        projectId: project.id,
        parentTaskId: null,
        statusId: null,
        title: pilot ? "架空の青空会議のお知らせ" : "Task",
        description: pilot ? (pilotDescription ?? "水曜日に図書室で開催。参加者への案内を作成。") : "draft",
        assigneeId: approverId,
        createdBy: adminId,
        dueOn: null,
        position: 0,
        createdAt: clock.now().toISOString(),
      }),
    );
    const human = (body: object) => admin("/tasks/" + row.id + "/worker", body);
    const assign = () => human({ action: "assign", dutyId, expectedVersion: row.version });
    return { id: row.id, assign, human };
  };
  const call = (path: string, body?: object, key = "test") =>
    app.request(origin + "/api/worker/v1/" + path, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + accessToken,
        "x-worker-run-id": "run1",
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  const job = async (pilotDescription?: string) => {
    const t = await task(pilotDescription);
    const response = await t.assign();
    expect(response.status).toBe(200);
    const { assignmentId } = await response.json();
    const send = (op: string, body: object = {}, key = op) =>
      call("tasks/" + t.id + "/" + op, { assignmentId, ...body }, key);
    return { ...t, assignmentId, send };
  };
  const state = (id: string) =>
    sql.selectFrom("worker_assignments").selectAll().where("id", "=", id).executeTakeFirstOrThrow();
  return {
    ...h,
    sessionRevocations: () => sessionRevocations,
    pilotCredential: pilot ? issued.credential : undefined,
    app,
    origin,
    clock,
    service,
    sql,
    actor,
    registration,
    worker,
    results: (id: string) =>
      app.request(origin + "/api/v1/workspaces/" + workspaceId + "/tasks/" + id + "/worker", {
        headers: { cookie: "session=valid" },
      }),
    inbox: () =>
      app.request(origin + "/api/v1/workspaces/" + workspaceId + "/projects/" + project.id + "/worker-inbox", {
        headers: { cookie: "session=valid" },
      }),
    adminRequest: admin,
    call,
    task,
    job,
    state,
    advance: (ms: number) => {
      millis += ms;
    },
    block: () => {
      blocked = true;
    },
  };
}
