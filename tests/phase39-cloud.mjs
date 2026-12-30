import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, chmodSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { evaluate } from "../apps/ai-runner/pilot/cloud-evaluation.mjs";
import { openBudget } from "../apps/ai-runner/pilot/cloud-budget.mjs";

function temporary(t) {
  const home = mkdtempSync(join(tmpdir(), "prood-39c2-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  return home;
}
const key = "offline-example-not-a-key";
const summary = "水曜日に図書室で開催します。";
const generate = (text = summary) => JSON.stringify({ summary: text });
function answer(name, raw = generate()) {
  return name === "opencode"
    ? {
        model: "deepseek-v4.1-flash",
        usage: { prompt_tokens: 50, completion_tokens: 20, total_tokens: 70 },
        choices: [{ finish_reason: "stop", message: { role: "assistant", content: raw } }],
      }
    : {
        model: "gpt-6-luna",
        status: "completed",
        usage: { input_tokens: 50, output_tokens: 20, total_tokens: 70 },
        output: [{ type: "message", role: "assistant", content: [{ type: "output_text", text: raw }] }],
      };
}
function setup(t) {
  const file = join(temporary(t), "budget.sqlite");
  const log = [];
  return {
    file,
    log,
    opts: {
      live: true,
      emit: (r) => log.push(r),
      open: () => ({ key, ledger: openBudget(file) }),
      send: () => assert.fail("unexpected transport"),
    },
  };
}

for (const provider of ["opencode", "openai"])
  test(provider + " sends only five pinned examples and accounts for rejected drafts", async (t) => {
    const { log, opts } = setup(t);
    const openai = provider === "openai";
    let requests = 0;
    await evaluate(provider, {
      ...opts,
      send: async (url, init) => {
        assert.equal(
          url,
          openai
            ? "https://api.openai.com/v1/responses"
            : "https://opencode.ai/inference/openai/v1/chat/completions",
        );
        assert.equal(init.headers.Authorization, "Bearer " + key);
        assert.equal(init.redirect, "error");
        const data = JSON.parse(init.body);
        assert.equal(data.stream, false);
        assert.equal(data.model, answer(provider).model);
        assert.equal(openai ? data.max_output_tokens : data.max_tokens, 1024);
        assert.ok(!init.body.includes(key));
        if (openai) assert.equal(data.store, false);
        requests++;
        return Response.json(answer(provider, generate(requests === 1 ? "参加費は100円です。" : summary)));
      },
    });
    assert.equal(requests, 5);
    assert.equal(log[1].status, "content");
    assert.equal(log.at(-1).cumulativeNano, 5 * (openai ? 15000 : 39000));
    assert.ok(!JSON.stringify(log).includes(key) && !JSON.stringify(log).includes(summary));
  });

test("invalid provider and dry run never read keys", async () => {
  const opts = { emit: () => {}, open: () => assert.fail() };
  await evaluate("openai", opts);
  await assert.rejects(evaluate("other", { ...opts, live: true }), /provider/);
});
for (const status of [401, 403, 429, 500])
  test("stop without retry or fallback on HTTP " + status, async (t) => {
    const { file, opts, log } = setup(t);
    let calls = 0;
    const run = (name) =>
      evaluate(name, {
        ...opts,
        send: async () => {
          calls++;
          return new Response(key, { status });
        },
      });
    await assert.rejects(run("opencode"), /http_/);
    await assert.rejects(run("openai"), /pending/);
    assert.equal(calls, 1);
    assert.ok(!JSON.stringify(log).includes(key));
    const ledger = openBudget(file);
    assert.equal(ledger.status().used, 3686400);
    ledger.close();
  });
test("timeout, transport, cancellation, bad model and missing usage keep reservation", async (t) => {
  for (const issue of ["timeout", "transport", "cancelled", "usage", "model", "response_size"]) {
    const { file, opts } = setup(t);
    const controller = new AbortController();
    const promise = evaluate("openai", {
      ...opts,
      signal: controller.signal,
      timeoutMs: issue === "timeout" ? 5 : 30000,
      send: async (_, init) => {
        if (issue === "timeout") {
          await new Promise((resolve) => setTimeout(resolve, 20));
          init.signal.throwIfAborted();
        }
        if (issue === "transport") throw Error(key);
        if (issue === "cancelled") {
          controller.abort();
          init.signal.throwIfAborted();
        }
        if (issue === "response_size") return new Response("x".repeat(131073));
        return Response.json({ ...answer("openai"), [issue]: undefined });
      },
    });
    await assert.rejects(promise, new RegExp(issue));
    const ledger = openBudget(file);
    assert.equal(ledger.status().pending, 1);
    ledger.close();
  }
});
test("known usage is charged even if the response is malformed", async (t) => {
  const { file, opts } = setup(t);
  await assert.rejects(
    evaluate("openai", { ...opts, send: async () => Response.json(answer("openai", "{}")) }),
    /format/,
  );
  const ledger = openBudget(file);
  assert.deepEqual(ledger.status(), { used: 15000, pending: 0, pendingId: null });
  ledger.close();
});
test("reservations survive restarts, block concurrent calls and cannot be released twice", (t) => {
  const file = join(temporary(t), "budget.sqlite");
  const a = openBudget(file, 100),
    b = openBudget(file, 100);
  const id = a.reserve("openai", "sample", 80);
  assert.throws(() => b.reserve("opencode", "other", 10), /pending/);
  assert.throws(() => a.settle(id, 81), /settlement/);
  assert.equal(a.settle(id, 60), 60);
  assert.throws(() => b.settle(id, 0), /settlement/);
  assert.throws(() => b.reserve("openai", "sample", 41), /budget/);
  const last = b.reserve("openai", "sample", 40);
  a.close();
  b.close();
  const ledger = openBudget(file, 100);
  assert.throws(() => ledger.accountPending(last), /pending_id_or_age/);
  const db = new DatabaseSync(file);
  db.exec("UPDATE attempts SET created=datetime('now','-5 minutes')");
  db.close();
  assert.equal(ledger.accountPending(last), 100);
  assert.throws(() => ledger.reserve("opencode", "other", 1), /budget/);
  ledger.close();
});
test("CLI denies permissive or symlinked key files and rejects arbitrary input", (t) => {
  const home = temporary(t);
  const dir = join(home, ".config", "prood-ai-eval");
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const file = join(dir, "openai.key");
  writeFileSync(file, key);
  chmodSync(file, 0o644);
  symlinkSync(file, join(dir, "opencode.key"));
  const deny = join(home, "deny.mjs");
  writeFileSync(deny, 'globalThis.fetch=()=>{throw Error("offline")};');
  for (const provider of ["openai", "opencode"]) {
    const run = (...args) =>
      spawnSync(process.execPath, ["--import", deny, "apps/ai-runner/pilot/cloud.mjs", provider, ...args], {
        encoding: "utf8",
        env: { HOME: home },
      });
    assert.equal(run().status, 0);
    const result = run("--live");
    assert.equal(result.status, 1);
    assert.match(result.stderr, /permissions/);
    assert.ok(!result.stderr.includes(key));
    for (const arg of ["101", "0", "custom"]) assert.match(run("--live", arg).stderr, /arguments/);
  }
});

test("CLI reads only the selected private file and persists charges across providers with fake fetch", (t) => {
  const home = temporary(t);
  const dir = join(home, ".config", "prood-ai-eval");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const stub = join(home, "stub.mjs");
  writeFileSync(
    stub,
    `
    globalThis.fetch=async (url,{headers})=>{
      const provider=new URL(url).hostname==="opencode.ai"?"opencode":"openai";
      if(headers.Authorization!=="Bearer offline-only-example-"+provider)throw Error();
      return Response.json(provider==="openai"?${JSON.stringify(answer("openai"))}:${JSON.stringify(answer("opencode"))});
    };
  `,
  );
  const run = (...args) =>
    spawnSync(process.execPath, ["--import", stub, "apps/ai-runner/pilot/cloud.mjs", ...args], {
      encoding: "utf8",
      env: { HOME: home },
    });
  for (const provider of ["openai", "opencode"]) {
    writeFileSync(join(dir, provider + ".key"), "offline-only-example-" + provider, { mode: 0o600 });
    const result = run(provider, "--live", "5");
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim().split("\n").length, 6);
    assert.doesNotMatch(result.stdout + result.stderr, /offline-only-example|図書室/);
  }
  assert.deepEqual(JSON.parse(run("--status").stdout), { used: 270000, pending: 0, pendingId: null });
});

test("late cancellation on the last case settles known usage but discards the result", async (t) => {
  const { file, opts, log } = setup(t);
  const controller = new AbortController();
  let count = 0;
  await assert.rejects(
    evaluate("openai", {
      ...opts,
      signal: controller.signal,
      send: async () => {
        if (++count === 5) controller.abort();
        return Response.json(answer("openai"));
      },
    }),
    /cancelled/,
  );
  assert.equal(log.filter((r) => r.status).length, 4);
  const db = openBudget(file);
  assert.deepEqual(db.status(), { used: 75000, pending: 0, pendingId: null });
  db.close();
});

test("nonstandard billing, model and invalid token totals cannot free the reservation", async (t) => {
  for (const [patch, reason] of [
    [{ service_tier: "priority" }, /tier/],
    [{ model: 17 }, /model/],
    [{ usage: { input_tokens: 50, output_tokens: 0, total_tokens: 50 } }, /usage/],
    [{ usage: { input_tokens: 50, output_tokens: 7, total_tokens: 90 } }, /usage/],
    [{ usage: { input_tokens: 50, output_tokens: 1025, total_tokens: 1075 } }, /usage/],
  ]) {
    const { file, opts } = setup(t);
    await assert.rejects(
      evaluate("openai", { ...opts, send: async () => Response.json({ ...answer("openai"), ...patch }) }),
      reason,
    );
    const db = openBudget(file);
    assert.deepEqual(db.status(), { used: 1331200, pending: 1, pendingId: 1 });
    db.close();
  }
});

test("malformed envelopes and unexpected tool calls stop after charging one response", async (t) => {
  for (const [name, patch] of [
    ["openai", { output: {} }],
    ["openai", { output: [null] }],
    ["openai", { output: [{ ...answer("openai").output[0], status: "incomplete" }] }],
    ["openai", { output: [{ ...answer("openai").output[0], content: [null] }] }],
    [
      "opencode",
      {
        choices: [
          { finish_reason: "stop", message: { role: "assistant", content: generate(), function_call: {} } },
        ],
      },
    ],
    ["opencode", { error: { message: key } }],
  ]) {
    const { file, opts, log } = setup(t);
    await assert.rejects(
      evaluate(name, { ...opts, send: async () => Response.json({ ...answer(name), ...patch }) }),
      /envelope/,
    );
    assert.equal(log.length, 2);
    assert.ok(!JSON.stringify(log).includes(key));
    const db = openBudget(file);
    assert.equal(db.status().used, name === "openai" ? 15000 : 39000);
    db.close();
  }
});

test("an insufficient budget prevents dispatch before the first request", async (t) => {
  const { file, opts } = setup(t);
  let calls = 0;
  await assert.rejects(
    evaluate("opencode", {
      ...opts,
      open: () => ({ key, ledger: openBudget(file, 3686399) }),
      send: async () => {
        calls++;
      },
    }),
    /budget/,
  );
  assert.equal(calls, 0);
});
