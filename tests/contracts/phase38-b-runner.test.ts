import { mkdtempSync, writeFileSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { it, expect, onTestFinished, vi } from "vitest";
import { runOnce } from "../../apps/ai-runner/src/runner.js";
import { mock } from "../../apps/ai-runner/src/model.js";
import { setup } from "./worker-job-harness.js";

async function fixture() {
  const f = await setup({ leaseSeconds: 900 });
  vi.useFakeTimers({ toFake: ["Date"], now: f.clock.now() });
  onTestFinished(() => { vi.useRealTimers(); });
  const dutyId = f.worker.duties[0]!.id;
  await f.service.grant({ ...f.actor, dutyId, projectId: f.project.id, expectedVersion: 2,
    operations: ["claim", "renew", "list", "result"] });
  const { credential } = await f.service.issue({ ...f.actor, dutyId });
  const job = await f.job();
  const dir = mkdtempSync(join(tmpdir(), "runner-test-"));
  onTestFinished(() => { rmSync(dir, {recursive: true, force: true}); });
  const send: typeof fetch = async (url, init) => f.app.request(String(url), init);
  const options = { origin: f.origin, projectId: f.project.id, credential, fetch: send };
  const results = () => f.sql.selectFrom("worker_results").selectAll().execute();
  return { f, dir, job, send, options, results };
}

it("38-B recovers lost claim and result responses and submits the subprocess output once", async () => {
  const { dir, send, options, results } = await fixture();
  const lost = new Set(["claim", "result"]);
  const flaky: typeof fetch = async (url, init) => {
    const response = await send(url, init);
    if (lost.delete(String(url).split("/").pop()!)) throw Error("lost");
    return response;
  };
  expect(await runOnce(dir, {...options, fetch: flaky})).toMatchObject({status: "review"});
  expect(lost.size).toBe(0);
  expect(await results()).toHaveLength(1);
  expect(readdirSync(dir)).toEqual([]);
  expect(await runOnce(dir, options)).toMatchObject({status: "idle"});
});

it("38-B discards a stale draft, rereads via claim and confirms the input pair", async () => {
  const { dir, f, job, options, results } = await fixture();
  let calls = 0;
  await runOnce(dir, options, async input => {
    expect(Object.keys(input).sort()).toEqual(["description","dueOn","revisionReason","title"]);
    if (++calls === 1) {
      await f.sql.updateTable("tasks").set({version: 2, description: "replacement"}).where("id","=",job.id).execute();
      return "discard";
    }
    expect(input.description).toBe("replacement");
    return "new draft";
  });
  expect(await results()).toMatchObject([{summary: "new draft", base_version: 2}]);
});

it("38-B interrupts generation on stop, excludes other processes and keeps only metadata", async () => {
  const { dir, f, options, results } = await fixture();
  let aborted = false;
  await expect(runOnce(dir, {...options, heartbeatMs: 100}, async (_, signal) => {
    await expect(runOnce(dir, options)).rejects.toThrow("CHECK_RUNNER_LOCK");
    await f.service.stop({ ...f.actor, workerIds: [f.worker.id], reason: "test" });
    try { return await mock(30000)(_, signal); } finally { aborted = signal.aborted; }
  })).rejects.toThrow("HTTP_401");
  expect(aborted).toBe(true);
  expect(await results()).toEqual([]);
  expect(readFileSync(join(dir,"job.json"),"utf8")).not.toMatch(/draft|pwc_|pwt_|description|summary/);
});

it("38-B refuses to recreate an uncertain submission on restart", async () => {
  const { dir, send, options, results } = await fixture();
  const flaky: typeof fetch = async (url, init) => {
    const response = await send(url, init);
    if (String(url).endsWith("/result")) throw Error("lost");
    return response;
  };
  await expect(runOnce(dir, {...options, fetch: flaky, retries: 0})).rejects.toThrow("RETRY_EXHAUSTED");
  await expect(runOnce(dir, options)).rejects.toThrow("VERIFY_SUBMISSION");
  expect(await results()).toHaveLength(1);
});

it("38-B resumes a pending renew after restart with a new heartbeat before generation", async () => {
  const { dir, send, options, results } = await fixture();
  const keys: string[] = [];
  const flaky: typeof fetch = async (url, init) => {
    const response = await send(url, init);
    if (String(url).endsWith("/renew")) {
      keys.push(new Headers(init?.headers).get("idempotency-key")!);
      if (keys.length === 1) throw Error("offline");
    }
    return response;
  };
  const settings = { ...options, fetch: flaky, retries: 0 };
  await expect(runOnce(dir, settings)).rejects.toThrow("RETRY_EXHAUSTED");
  await runOnce(dir, settings, async () => {
    expect(keys).toHaveLength(3);
    expect(keys[0]).toMatch(/^p1\./);
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
    return "Recovered";
  });
  expect(await results()).toMatchObject([{ summary: "Recovered" }]);
});

it.each(["timeout", "failure", "oversize"])("38-B does not submit after model %s", async mode => {
  const { dir, options, results } = await fixture();
  const model = mode === "oversize" ? async () => "😀".repeat(2001) : mock(mode === "timeout" ? 30000 : 0, mode === "failure");
  await expect(runOnce(dir, { ...options, generationMs: mode === "timeout" ? 50 : 5000 }, model))
    .rejects.toThrow(mode === "timeout" ? "MODEL_ABORTED" : "INVALID_DRAFT");
  expect(await results()).toEqual([]);
  expect(readdirSync(dir)).toEqual(["job.json"]);
});

it("38-B never generates from an intermediate input on lost claim A → B → A", async () => {
  const { f, job, dir, send, options, results } = await fixture();
  let claims = 0;
  const flaky: typeof fetch = async (url, init) => {
    const response = await send(url, init);
    if (String(url).endsWith("/claim") && ++claims <= 2) {
      await f.sql.updateTable("tasks").set({
        description: claims === 1 ? "intermediate" : "draft", version: claims + 1,
      }).where("id", "=", job.id).execute();
      if (claims === 1) throw Error("lost");
    }
    return response;
  };
  await runOnce(dir, {...options, fetch: flaky}, async input => input.description!);
  expect(await results()).toMatchObject([{summary: "draft"}]);
});

it("38-B rechecks a committed renewal after the previous deadline on restart", async () => {
  const { f, dir, send, options, results } = await fixture();
  const advance = (ms: number) => { f.advance(ms); vi.setSystemTime(f.clock.now()); };
  let renewals = 0;
  const flaky: typeof fetch = async (url, init) => {
    const response = await send(url, init);
    if (String(url).endsWith("/renew") && ++renewals === 2) {
      expect(response.status).toBe(200);
      throw Error("lost after commit");
    }
    return response;
  };
  await expect(runOnce(dir, {...options, fetch: flaky, retries: 0}, async () => {
    advance(60000);
    return "interrupted";
  })).rejects.toThrow("RETRY_EXHAUSTED");
  advance(850000);
  await runOnce(dir, options, async () => "Recovered");
  expect(await results()).toMatchObject([{summary: "Recovered"}]);
});

it("38-B refuses a corrupt recovery record before polling", async () => {
  const { dir, options, send } = await fixture();
  writeFileSync(join(dir, "job.json"), "null", {mode: 0o600});
  const request = vi.fn(send);
  await expect(runOnce(dir, {...options, fetch: request})).rejects.toThrow("CHECK_JOURNAL");
  expect(request).not.toHaveBeenCalled();
});

it("38-B clears only a definitively lost first claim and can poll again", async () => {
  const { dir, send, options, results } = await fixture();
  const competing: typeof fetch = async (url, init) => {
    if (String(url).endsWith("/claim")) {
      const headers = new Headers(init?.headers);
      headers.set("idempotency-key", "other-runner");
      expect((await send(url, { ...init, headers })).status).toBe(200);
    }
    return send(url, init);
  };
  await expect(runOnce(dir, {...options, fetch: competing})).rejects.toThrow("INVALID_CLAIM");
  expect(readdirSync(dir)).toEqual([]);
  expect(await runOnce(dir, options)).toMatchObject({status: "idle"});
  expect(await results()).toHaveLength(0);
});

it("38-D cancels the old generation and requires a fresh renew after a dropped heartbeat", async () => {
  const { dir, options, results, send } = await fixture();
  const keys: string[] = [];
  const flaky: typeof fetch = async (url, init) => {
    const response = await send(url, init);
    if (String(url).endsWith("/renew")) {
      keys.push(new Headers(init?.headers).get("idempotency-key")!);
      if (keys.length === 2) throw Error("lost heartbeat");
    }
    return response;
  };
  let generations = 0;
  let resumedKeys: string[] = [];
  const outcome = await runOnce(dir, {...options, heartbeatMs: 100, fetch: flaky}, async (_, signal) => {
    if (++generations === 1) {
      await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), {once:true}));
      return "late draft";
    }
    resumedKeys = [...keys];
    return "fresh draft";
  });
  expect(outcome.status).toBe("review");
  expect(generations).toBe(2);
  expect(resumedKeys).toHaveLength(4);
  expect(resumedKeys[1]).toBeTruthy();
  expect(resumedKeys[2]).toBe(resumedKeys[1]);
  expect(new Set(resumedKeys).size).toBe(3);
  expect(await results()).toMatchObject([{summary:"fresh draft"}]);
});

it("38-D returns work on grant withdrawal and never submits delayed output", async () => {
  const { dir, options, results, f, job } = await fixture();
  let cancelled = false;
  let submissions = 0;
  const fetch: typeof globalThis.fetch = async (url, init) => {
    if (String(url).endsWith("/result")) submissions++;
    return options.fetch(url, init);
  };
  await expect(runOnce(dir, {...options, fetch, heartbeatMs: 100}, async (_, signal) => {
    await f.service.grant({...f.actor, dutyId:f.worker.duties[0]!.id, projectId:f.project.id,
      expectedVersion:3, operations:[]});
    if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener("abort", () => resolve(), {once:true}));
    cancelled = true;
    return "late draft";
  })).rejects.toThrow("HTTP_404");
  expect(cancelled).toBe(true);
  expect(submissions).toBe(0);
  expect((await f.state(job.assignmentId)).state).toBe("returned");
  expect(await results()).toEqual([]);
});

it("39-C5 blocks a stale meeting point before submission and permits a corrected retry", async () => {
  const { dir, options, job, results } = await fixture();
  await runOnce(dir, options, async () => "西口に集合します。");
  const response = await job.human({
    action: "sendBack", assignmentId: job.assignmentId, reason: "集合場所を北口に訂正してください。",
  });
  expect(response.ok).toBe(true);
  await expect(runOnce(dir, options, async () => "西口に集合します。")).rejects.toThrow("UNVERIFIED_REVISION");
  expect(await results()).toHaveLength(1);
  expect(readFileSync(join(dir, "job.json"), "utf8")).not.toMatch(/北口|西口|訂正|summary/);
  expect(await runOnce(dir, options, async () => "西口ではなく北口に集合します。"))
    .toMatchObject({ status: "review" });
  expect(await results()).toHaveLength(2);
});
