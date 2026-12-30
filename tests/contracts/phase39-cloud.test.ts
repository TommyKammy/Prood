import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOnce } from "../../apps/ai-runner/src/runner.js";
import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";

it("limits cloud drafts to granted live claims and bills without submitting", async () => {
  let calls = 0;
  let expire = false;
  const f = await setup(
    {},
    {
      aiSecretCipher: {
        async encrypt() {
          return "sealed";
        },
        async decrypt() {
          return "test-key-1234";
        },
      },
      llmGateway: {
        async listCloudModels(){return ["gpt-6-luna","deepseek-v4.1-flash"];},
        async completeChat(req) {
          calls++;
          if (expire) f.advance(6000);
          return {
            model: req.model,
            content: "draft only",
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            estimatedCostMicros: 9,
          };
        },
      },
    },
  );
  const patch = (body: object) =>
    f.app.request(f.origin + "/api/v1/workspaces/" + f.workspaceId + "/ai/settings", {
      method: "PATCH",
      headers: { cookie: "session=valid", origin: f.origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const settings = await patch({
    enabled: true,
    cloudKeys: { opencode: "test-key-1234" },
    cloudRoutes: { worker: "opencode" },
    monthlyBudgetMicros: 1,
  });
  expect(settings.status).toBe(200);
  const a = await f.job();
  const { claimId } = await (await a.send("claim")).json();
  expect((await a.send("draft", { claimId }, "no-grant")).status).toBe(404);
  await f.service.grant({
    ...f.actor,
    dutyId: f.worker.duties[0]!.id,
    expectedVersion: 2,
    projectId: f.project.id,
    operations: ["list", "claim", "renew", "wait", "resume", "release", "result", "operations", "draft"],
  });
  expect((await a.send("draft", { claimId }, "capped")).status).toBe(429);
  expect(calls).toBe(0);
  expect(
    (
      await patch({
        expectedUpdatedAt: (await settings.json()).settings.updatedAt,
        monthlyBudgetMicros: 100000,
      })
    ).status,
  ).toBe(200);
  expect(await (await a.send("draft", { claimId })).json()).toEqual({ summary: "draft only" });
  expect((await a.send("draft", { claimId })).status).toBe(409);
  expect(calls).toBe(1);
  expect((await f.state(a.assignmentId)).state).toBe("working");
  expire = true;
  const late = await a.send("draft", { claimId }, "expire");
  expect(late.status).toBe(409);
  expect(await late.text()).not.toContain("draft only");
  expect(calls).toBe(2);
});

it("runs through the gateway without exposing model keys or replaying an interrupted draft", async () => {
  let calls = 0;
  const f = await setup(
    { leaseSeconds: 900 },
    {
      aiSecretCipher: {
        async encrypt() {
          return "sealed";
        },
        async decrypt() {
          return "only-at-server";
        },
      },
      llmGateway: {
        async listCloudModels(){return ["gpt-6-luna","gpt-6.2-sol"];},
        async completeChat(req) {
          expect(req.model).toBe("gpt-6.2-sol");
          expect(req.apiKey).toBe("only-at-server");
          calls++;
          return {
            model: req.model,
            content: calls === 2 ? "西口に集合します。" : calls === 3 ? "北口に集合します。" : "For human review",
            promptTokens: 10,
            completionTokens: 5,
            totalTokens: 15,
            estimatedCostMicros: 9,
          };
        },
      },
    },
    true,
  );
  const dutyId = f.worker.duties[0]!.id;
  await f.service.grant({
    ...f.actor,
    dutyId,
    projectId: f.project.id,
    expectedVersion: 2,
    operations: ["list", "claim", "renew", "result", "draft"],
  });
  const saved = await f.app.request(f.origin + "/api/v1/workspaces/" + f.workspaceId + "/ai/settings", {
    method: "PATCH",
    headers: { cookie: "session=valid", origin: f.origin, "content-type": "application/json" },
    body: JSON.stringify({
      enabled: true,
      cloudKeys: { openai: "only-at-server" },
      selectCloudModel: {provider:"openai",model:"gpt-6.2-sol"},
      cloudRoutes: { worker: "openai" },
    }),
  });
  expect(saved.status).toBe(200);
  const dir = mkdtempSync(join(tmpdir(), "gateway-"));
  let lose = false;
  let requests = 0;
  const send: typeof fetch = async (url, init) => {
    const response = await f.app.request(String(url), init);
    expect(await response.clone().text()).not.toContain("only-at-server");
    if (String(url).endsWith("/draft")) {
      requests++;
      if (lose) throw Error("lost");
    }
    return response;
  };
  const opts = {
    origin: f.origin,
    projectId: f.project.id,
    credential: f.pilotCredential!,
    gateway: true,
    fetch: send,
  };
  try {
    const first = await f.job();
    expect(await runOnce(dir, opts)).toMatchObject({ status: "review" });
    const back = await first.human({
      action: "sendBack", assignmentId: first.assignmentId, reason: "集合場所を北口に訂正してください。",
    });
    expect(back.ok).toBe(true);
    await expect(runOnce(dir, opts)).rejects.toThrow("UNVERIFIED_REVISION");
    expect(calls).toBe(2);
    expect(await runOnce(dir, opts)).toMatchObject({ status: "review" });
    expect(calls).toBe(3);
    const second = await f.job();
    lose = true;
    await expect(runOnce(dir, opts)).rejects.toThrow("INVALID_DRAFT");
    expect(requests).toBe(4);
    expect(calls).toBe(4);
    lose = false;
    await expect(runOnce(dir, opts)).rejects.toThrow("INVALID_DRAFT");
    expect(calls).toBe(4);
    expect((await f.state(second.assignmentId)).state).toBe("working");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
