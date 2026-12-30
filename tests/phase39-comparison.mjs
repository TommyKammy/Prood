import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  compare,
  fixtures,
  withComparisonGateway,
} from "../apps/ai-runner/pilot/cloud-comparison.mjs";

test("same fixed prompts, three rounds including rejected inputs, compatible report", async () => {
  const rounds = [];
  for (const provider of ["openai", "opencode_go"]) {
    let log = "";
    const prompts = [];
    await compare(
      provider,
      async ({ model, system, prompt, index }) => {
        prompts.push([index, system, prompt]);
        return {
          model: provider === "openai" ? model + "-2026-12-01" : model,
          costMicros: 12,
          content: JSON.stringify({ summary: "ご案内します。" }),
        };
      },
      (s) => {
        log += s;
      },
    );
    assert.equal(prompts.length, 183);
    assert.equal(log.match(/44 rejected:input/g)?.length, 3);
    const report = spawnSync(
      process.execPath,
      ["apps/ai-runner/pilot/quality-report.mjs", "generalization"],
      { input: log, encoding: "utf8" },
    );
    assert.equal(report.status, 0, report.stderr);
    assert.equal(JSON.parse(report.stdout.split("\n")[0]).total, 186);
    rounds.push(prompts);
  }
  assert.deepEqual(...rounds);
  assert.equal(fixtures().length, 62);
});
test("exclude Console, stop at first model, billing, transport or format error", async () => {
  let n = 0;
  await assert.rejects(
    compare(
      "opencode",
      () => n++,
      () => {},
    ),
    /Unsupported/,
  );
  assert.equal(n, 0);
  for (const change of [{ model: "other" }, { costMicros: null }, { content: "DO_NOT_LOG" }]) {
    let log = "";
    n = 0;
    await assert.rejects(
      compare(
        "openai",
        async ({ model }) => {
          n++;
          return { model, costMicros: 0, content: "{}", ...change };
        },
        (s) => {
          log += s;
        },
      ),
      /Unexpected|Unverified/,
    );
    assert.equal(n, 1);
    assert.ok(!log.includes("DO_NOT_LOG"));
  }
  await assert.rejects(
    compare(
      "opencode_go",
      async () => {
        throw Error("network");
      },
      () => assert.fail(),
    ),
    /network/,
  );
});

test("schema failures count without logging rejected drafts or resending", async () => {
  let log = "";
  let calls = 0;
  await compare(
    "opencode_go",
    async ({ model }) => {
      calls++;
      return { model, costMicros: 1, content: JSON.stringify({ message: "非公開の文案" }) };
    },
    (s) => {
      log += s;
    },
  );
  assert.equal(calls, 183);
  assert.equal(log.match(/44 rejected:summary/g)?.length, 183);
  assert.ok(!log.includes("非公開"));
});

test("restore the temporary cap on failure and do not overwrite concurrent settings", async () => {
  const initial = { enabled: false, monthlyBudgetMicros: null, updatedAt: "before" };
  for (const conflict of [true, false]) {
    const writes = [];
    await assert.rejects(
      withComparisonGateway(
        initial,
        async (patch) => {
          writes.push(patch);
          if (!patch.enabled && conflict) return { ok: false, status: 409 };
          return { ok: true, data: { settings: { updatedAt: "active" } } };
        },
        async (version) => {
          assert.equal(version, "active");
          throw Error("Interrupted");
        },
      ),
      conflict ? /restoration: 409/ : /Interrupted/,
    );
    assert.deepEqual(writes, [
      { enabled: true, monthlyBudgetMicros: 1000000, expectedUpdatedAt: "before" },
      { enabled: false, monthlyBudgetMicros: null, expectedUpdatedAt: "active" },
    ]);
  }
  await assert.rejects(
    withComparisonGateway(
      { ...initial, enabled: true },
      () => assert.fail(),
      () => assert.fail(),
    ),
    /inactive/,
  );
});
