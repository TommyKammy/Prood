import { expect, it } from "vitest";
import { createAiUseCases } from "@prood/application";
import { setup } from "./worker-job-harness.js";

it("reserves benchmark capacity, pins model and version and keeps prompts out of HTTP probes", async () => {
  let calls = 0;
  const aiSecretCipher = {
    async encrypt() {
      return "sealed";
    },
    async decrypt() {
      return "test-key-1234";
    },
  };
  const f = await setup();
  const ai = createAiUseCases({
    uow: f.db.uow,
    clock: f.clock,
    idGenerator: f.idGenerator,
    aiSecretCipher,
    llmGateway: {
      async listCloudModels() {
        return ["gpt-6-luna"];
      },
      async completeChat(req) {
        calls++;
        expect(req.maxTokens).toBe(1024);
        expect(req.responseFormatJson).toBe(true);
        return {
          model: req.model,
          content: '{"summary":"案内です。"}',
          promptTokens: 10,
          completionTokens: 4,
          totalTokens: 14,
          estimatedCostMicros: 3,
        };
      },
    },
  });
  const actor = { userId: f.adminId, actorType: "user", channel: "system" } as const;
  const enabled = await ai.updateAiSettings(actor, f.workspaceId, {
    enabled: true,
    cloudKeys: { openai: "test-key-1234" },
    monthlyBudgetMicros: 1333,
  });
  if (!enabled.ok) throw Error(enabled.code);
  const job = {
    probe: "openai" as const,
    version: enabled.data.settings!.updatedAt!,
    evaluation: { system: "JSON", prompt: "架空", model: "gpt-6-luna" },
  };
  const send = (input: typeof job) => ai.directGeneration(actor, f.workspaceId, input);
  expect(await send({ ...job, version: "stale" })).toMatchObject({ status: 409 });
  expect(await send({ ...job, evaluation: { ...job.evaluation, model: "other" } })).toMatchObject({
    status: 409,
  });
  expect(
    await ai.directGeneration({ ...actor, userId: f.approverId }, f.workspaceId, job),
  ).toMatchObject({ status: 403 });
  expect(await send(job)).toMatchObject({ ok: true, data: { costMicros: 3, model: "gpt-6-luna" } });
  // 8192 input + 1024 output reserve 1332 micros, even for a short prompt.
  expect(await send(job)).toMatchObject({ status: 429 });
  expect(calls).toBe(1);
  const response = await f.app.request(
    f.origin + "/api/v1/workspaces/" + f.workspaceId + "/ai/connection-test",
    {
      method: "POST",
      headers: { cookie: "session=valid", origin: f.origin, "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openai",
        expectedUpdatedAt: job.version,
        evaluation: job.evaluation,
      }),
    },
  );
  expect(response.status).toBe(400);
  const now = f.clock.now().toISOString();
  await f.db.uow.run(async (repos) => {
    await repos.users.setDisabled(f.adminId, now, now);
  });
  expect(await send(job)).toMatchObject({ status: 403 });
  expect(calls).toBe(1);
});
