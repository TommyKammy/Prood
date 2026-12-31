import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cloudCostMicros } from "@prood/domain";
import { expect, it, onTestFinished } from "vitest";
import { runOnce } from "../../apps/ai-runner/src/runner.js";
import { readPilotAudit } from "../worker-reconciliation.js";
import { setup } from "./worker-job-harness.js";
import { rejectDisclosure } from "./reject-disclosure.js";

async function fixture(model = "gpt-6-luna", monthlyBudgetMicros = 100000) {
  let beforeReply: (() => Promise<void>) | undefined;
  const requests: string[] = [];
  let content = JSON.stringify({ summary: "青空会議は水曜日に図書室で開催します。" });
  const f = await setup(
    { leaseSeconds: 900 },
    {
      aiSecretCipher: {
        async encrypt() {
          return "sealed";
        },
        async decrypt() {
          return "server-only-key";
        },
      },
      llmGateway: {
        async listCloudModels() {
          return ["gpt-6-luna", "gpt-6.2-sol"];
        },
        async completeChat(req) {
          requests.push(
            JSON.stringify({
              model: req.model,
              messages: req.messages,
              json: req.responseFormatJson,
            }),
          );
          await beforeReply?.();
          return {
            model: req.model,
            content,
            promptTokens: 20,
            completionTokens: 10,
            totalTokens: 30,
            estimatedCostMicros: 7,
          };
        },
      },
    },
    true,
    true,
  );
  await f.service.grant({
    ...f.actor,
    dutyId: f.worker.duties[0]!.id,
    projectId: f.project.id,
    expectedVersion: 2,
    operations: ["list", "claim", "renew", "result", "draft"],
  });
  const response = await f.app.request(
    f.origin + "/api/v1/workspaces/" + f.workspaceId + "/ai/settings",
    {
      method: "PATCH",
      headers: { cookie: "session=valid", origin: f.origin, "content-type": "application/json" },
      body: JSON.stringify({
        enabled: true,
        cloudKeys: { openai: "server-only-key" },
        cloudRoutes: { worker: "openai" },
        selectCloudModel: { provider: "openai", model },
        monthlyBudgetMicros,
      }),
    },
  );
  expect(response.status).toBe(200);
  const dir = mkdtempSync(join(tmpdir(), "luna-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const drafts: { status: number; body: unknown }[] = [];
  const draftKeys: (string | null)[] = [];
  let submissionAttempts = 0;
  const run = (loseRejection = false) =>
    runOnce(dir, {
      origin: f.origin,
      projectId: f.project.id,
      credential: f.pilotCredential!,
      gateway: true,
      fetch: async (url, init) => {
        const path = new URL(String(url)).pathname;
        if (path.endsWith("/result")) submissionAttempts++;
        if (path.endsWith("/draft")) draftKeys.push(new Headers(init?.headers).get("idempotency-key"));
        const response = await f.app.request(String(url), init);
        if (path.endsWith("/draft")) {
          drafts.push({ status: response.status, body: await response.clone().json() });
          if (loseRejection && response.status === 422) throw Error("lost rejection");
        }
        return response;
      },
    });
  const results = () => f.sql.selectFrom("worker_results").select(["summary"]).execute();
  const logs = () =>
    f.sql
      .selectFrom("ai_execution_logs")
      .select(["outcome", "estimated_cost_micros", "error_code"])
      .execute();
  return {
    f,
    run,
    drafts,
    draftKeys,
    submissionAttempts: () => submissionAttempts,
    requests,
    results,
    logs,
    onGeneration(fn: () => Promise<void>) {
      beforeReply = fn;
    },
    reply: (s: string) => {
      content = s;
    },
  };
}

it("39-D uses Luna via worker draft and submits the parsed summary for human review", async () => {
  const { f, run, requests, results, reply } = await fixture();
  const job = await f.job();
  expect(await run()).toMatchObject({ status: "review" });
  expect(JSON.parse(requests[0]!)).toMatchObject({ model: "gpt-6-luna", json: true });
  expect(requests[0]).toContain("文言を承認");
  expect(requests[0]).not.toContain("server-only-key");
  expect(await results()).toEqual([{ summary: "青空会議は水曜日に図書室で開催します。" }]);
  const back = await job.human({
    action: "sendBack",
    assignmentId: job.assignmentId,
    reason: "会場を講堂に訂正してください。",
  });
  expect(back.ok).toBe(true);
  await expect(run()).rejects.toThrow("UNVERIFIED_REVISION");
  expect(requests[1]).toContain("会場を講堂");
  expect(await results()).toHaveLength(1);
  reply(JSON.stringify({ summary: "青空会議は水曜日に講堂で開催します。" }));
  expect(await run()).toMatchObject({ status: "review" });
  expect(await results()).toHaveLength(2);
});

it("39-D refuses another configured model before spending", async () => {
  const { f, run, requests, logs } = await fixture("gpt-6.2-sol");
  await f.job();
  await expect(run()).rejects.toThrow("INVALID_DRAFT");
  expect(requests).toHaveLength(0);
  expect(await logs()).toHaveLength(0);
});

it("39-D bills rejected content without returning the draft or submitting results", async () => {
  const { f, reply, logs, results } = await fixture();
  const job = await f.job();
  const { claimId } = await (await job.send("claim")).json();
  const bad = [
    "unstructured",
    JSON.stringify({ summary: "会議です。", extra: true }),
    JSON.stringify({ summary: "参加費は無料です。" }),
  ];
  for (const [i, draft] of bad.entries()) {
    reply(draft);
    const response = await job.send("draft", { claimId }, "rejected-" + i);
    expect(response.status).toBe(422);
    expect(await response.json()).toEqual({ code: "DRAFT_REJECTED", retryable: false });
  }
  expect(await results()).toEqual([]);
  const entries = await logs();
  expect(entries).toHaveLength(3);
  for (const entry of entries) {
    expect(entry).toMatchObject({ outcome: "failed", error_code: "INVALID_ANNOUNCEMENT" });
    expect(Number(entry.estimated_cost_micros)).toBe(7);
  }
});

it("39-D permits a manual restart after a definitive content rejection only", async () => {
  const { f, run, requests, results, reply } = await fixture();
  await f.job();
  reply("bad output");
  await expect(run()).rejects.toThrow("INVALID_DRAFT");
  expect(requests).toHaveLength(1);
  expect(await results()).toHaveLength(0);
  reply(JSON.stringify({ summary: "青空会議は水曜日に図書室で開催します。" }));
  expect(await run()).toMatchObject({ status: "review" });
  expect(requests).toHaveLength(2);
  expect(await results()).toHaveLength(1);
});

it("39-D keeps the generation key when a rejected response is lost", async () => {
  const { f, run, requests, results, reply } = await fixture();
  await f.job();
  reply("bad output");
  await expect(run(true)).rejects.toThrow("INVALID_DRAFT");
  await expect(run()).rejects.toThrow("INVALID_DRAFT");
  expect(requests).toHaveLength(1);
  expect(await results()).toHaveLength(0);
});

it("39-D does not treat the legacy provider default as an explicit selection", async () => {
  const { f, run, requests, logs } = await fixture();
  const settings = f.sql
    .selectFrom("workspace_ai_settings")
    .select("models_json")
    .where("workspace_id", "=", f.workspaceId);
  const models = JSON.parse((await settings.executeTakeFirstOrThrow()).models_json);
  delete models._cloud.keys.openai.catalog;
  await f.sql
    .updateTable("workspace_ai_settings")
    .set({ models_json: JSON.stringify(models) })
    .where("workspace_id", "=", f.workspaceId)
    .execute();
  await f.job();
  await expect(run()).rejects.toThrow("INVALID_DRAFT");
  expect(requests).toHaveLength(0);
  expect(await logs()).toHaveLength(0);
});

async function reconcile(
  f: Awaited<ReturnType<typeof fixture>>["f"],
  expectedRuns: Record<string, { cost: number; events: string[] }>,
) {
  const events = await f.sql
    .selectFrom("outbox_events")
    .select(["event_type", "payload_json"])
    .where("event_type", "like", "ai.execution.%")
    .execute();
  const rows = await f.sql
    .selectFrom("ai_execution_logs")
    .select(["id", "outcome", "estimated_cost_micros"])
    .execute();
  expect(rows.map((r) => r.outcome).sort()).toEqual(Object.keys(expectedRuns).sort());
  const expected = rows.flatMap((row) => {
    const run = expectedRuns[row.outcome]!;
    expect(Number(row.estimated_cost_micros)).toBe(run.cost);
    return run.events.map((step) => "ai.execution." + step + ":" + row.id);
  });
  expect(
    events.map((e) => e.event_type + ":" + JSON.parse(e.payload_json).executionId).sort(),
  ).toEqual(expected.sort());
  expect(JSON.stringify(events)).not.toMatch(/青空会議|server-only-key/);
}

it("39-F stops during generation, records the cost once and withholds the response", async () => {
  const { f, requests, results, onGeneration } = await fixture();
  const job = await f.job();
  const { claimId } = await (await job.send("claim")).json();
  onGeneration(async () => {
    await f.service.stop({ ...f.actor, workerIds: [f.worker.id], reason: "maintenance" });
  });
  for (const key of ["during", "after"]) {
    const response = await job.send("draft", { claimId }, key);
    expect([401, 403, 404]).toContain(response.status);
    expect(await response.text()).not.toContain("青空会議");
  }
  expect((await f.state(job.assignmentId)).state).toBe("returned");
  expect(
    await f.sql.selectFrom("worker_audit").select("id").where("operation", "=", "stop").execute(),
  ).toHaveLength(1);
  expect(requests).toHaveLength(1);
  expect(await results()).toEqual([]);
  await reconcile(f, {
    succeeded: { cost: 7, events: ["dispatch_authorized", "completed"] },
  });
});

it("39-F keeps the reservation on uncertain delivery and blocks the next dispatch", async () => {
  const reserve = cloudCostMicros("openai", 8192, 1024, "gpt-6-luna");
  const { f, requests, results, onGeneration } = await fixture("gpt-6-luna", reserve);
  const job = await f.job();
  const { claimId } = await (await job.send("claim")).json();
  onGeneration(async () => {
    throw Error("transport interrupted");
  });
  expect((await job.send("draft", { claimId })).ok).toBe(false);
  expect((await job.send("draft", { claimId }, "another")).status).toBe(429);
  expect(requests).toHaveLength(1);
  await reconcile(f, {
    failed: { cost: reserve, events: ["dispatch_authorized", "failed"] },
    budget_exceeded: { cost: 0, events: ["denied"] },
  });
  expect(await results()).toEqual([]);
});

it("39-F does not send or charge when dispatch authorization cannot be recorded", async () => {
  const { f, run, requests, results } = await fixture();
  await f.job();
  const restore = await rejectDisclosure(f.db);
  try {
    await expect(run()).rejects.toThrow("INVALID_DRAFT");
  } finally {
    await restore();
  }
  expect(requests).toHaveLength(0);
  await reconcile(f, { failed: { cost: 0, events: ["failed"] } });
  expect(await results()).toEqual([]);
});

for (const action of ["stop", "revoke", "disconnect"] as const) {
  it(`40-B withholds the draft and prevents repeat billing on ${action}`, async () => {
    const { f, run, drafts, draftKeys, submissionAttempts, requests, results, logs, onGeneration } =
      await fixture("gpt-6-luna", 3333);
    const job = await f.job();
    const state = () => f.state(job.assignmentId);
    const audit = async () =>
      (await readPilotAudit(f.service, f.actor)).filter((row) =>
        row.workerId === f.worker.id && ["stop", "grant"].includes(row.operation),
      );
    const prior = new Set((await audit()).map((row) => row.id));
    const stop = () =>
      f.service.stop({ ...f.actor, workerIds: [f.worker.id], reason: "end of trial" });
    let interrupted = false;
    onGeneration(async () => {
      if (action === "stop") await stop();
      if (action === "revoke") {
        await f.service.grant({
          ...f.actor,
          dutyId: f.worker.duties[0]!.id,
          projectId: f.project.id,
          expectedVersion: 3,
          operations: [],
        });
      }
      interrupted = true;
      if (action === "disconnect") throw Error("response lost");
    });
    await expect(run()).rejects.toThrow("INVALID_DRAFT");
    expect(interrupted).toBe(true);
    expect(drafts).toHaveLength(1);
    if (action === "disconnect") {
      expect(drafts[0]!.status).toBe(503);
      expect((await state()).state).toBe("working");
      await expect(run()).rejects.toThrow("INVALID_DRAFT");
      expect(drafts).toEqual([
        { status: 503, body: { code: "DRAFT_UNAVAILABLE", retryable: false } },
        { status: 409, body: { code: "DRAFT_ALREADY_REQUESTED", retryable: false } },
      ]);
      expect(draftKeys[0]).toBeTruthy();
      expect(draftKeys).toEqual([draftKeys[0], draftKeys[0]]);
      expect((await state()).state).toBe("working");
      expect(await logs()).toMatchObject([{ error_code: "AI_PROVIDER_ERROR" }]);
      await stop();
      await reconcile(f, {
        failed: {
          cost: cloudCostMicros("openai", 8192, 1024, "gpt-6-luna"),
          events: ["dispatch_authorized", "failed"],
        },
      });
    } else {
      expect(drafts).toEqual([
        action === "stop"
          ? { status: 401, body: { code: "INVALID_TOKEN", retryable: false } }
          : { status: 404, body: { code: "NOT_FOUND", retryable: false } },
      ]);
      await reconcile(f, {
        succeeded: { cost: 7, events: ["dispatch_authorized", "completed"] },
      });
    }
    expect(await state()).toMatchObject({
      state: "returned",
      reason: action === "revoke" ? "permission_revoked" : "stopped",
    });
    expect(requests).toHaveLength(1);
    expect(submissionAttempts()).toBe(0);
    expect(await results()).toEqual([]);
    const changes = (await audit()).filter((row) => !prior.has(row.id));
    expect(changes).toMatchObject([
      { operation: action === "revoke" ? "grant" : "stop", outcome: "succeeded" },
    ]);
    if (action === "revoke") await stop();
  });
}
