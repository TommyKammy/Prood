import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";
import { runOnce } from "../../apps/ai-runner/src/runner.js";
import { setup } from "./worker-job-harness.js";

async function fixture(model = "gpt-6-luna") {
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
        monthlyBudgetMicros: 100000,
      }),
    },
  );
  expect(response.status).toBe(200);
  const dir = mkdtempSync(join(tmpdir(), "luna-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  const run = (loseRejection = false) =>
    runOnce(dir, {
      origin: f.origin,
      projectId: f.project.id,
      credential: f.pilotCredential!,
      gateway: true,
      fetch: async (url, init) => {
        const response = await f.app.request(String(url), init);
        if (loseRejection && response.status === 422 && String(url).endsWith("/draft"))
          throw Error("lost rejection");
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
    requests,
    results,
    logs,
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
