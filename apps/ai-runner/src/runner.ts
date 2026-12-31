import { revisionVerified } from "./revision.js";
import { randomUUID } from "node:crypto";
import { client, Halt, type Options, type Page, type Receipt } from "./client.js";
import { exclusive, type Job } from "./journal.js";
import { mock, type Model } from "./model.js";

export async function runOnce(dir: string, o: Options, model: Model = mock()) {
  const margin = o.marginMs ?? 15000;
  const timeout = o.timeoutMs ?? 5000;
  const heartbeat = o.heartbeatMs ?? 30000;
  const generation = o.generationMs ?? 120000;
  const limit = o.summaryLimit ?? 2000;
  for (const n of [margin, timeout, heartbeat, generation, limit, (o.retries ?? 2) + 1])
    if (!Number.isSafeInteger(n) || n < 1 || n > 2147483647) throw new Halt("INVALID_CONFIGURATION");

  return exclusive(dir, async (previous, save) => {
    const runId = previous?.runId ?? randomUUID();
    const request = client(o, runId);
    let policy: { generation: string; offset: number } | undefined;
    async function issueKey() {
      if (!policy) {
        const timeoutSignal = AbortSignal.timeout(timeout);
        const response = await (o.fetch ?? fetch)(o.origin + "/api/v1/replay-policy", {
          method: "GET", redirect: "error", credentials: "omit", cache: "no-store",
          signal: o.signal ? AbortSignal.any([o.signal, timeoutSignal]) : timeoutSignal,
        });
        if (!response.ok) throw new Halt("REPLAY_POLICY_UNAVAILABLE");
        const raw = await response.json();
        if (raw?.format !== "p1" || typeof raw.generation !== "string" || !/^[a-f0-9]{32}$/.test(raw.generation) ||
            !Number.isSafeInteger(raw.serverTimeMs) || !/^[1-9][0-9]{12}$/.test(String(raw.serverTimeMs)))
          throw new Halt("INVALID_REPLAY_POLICY");
        policy = { generation: raw.generation, offset: raw.serverTimeMs - Date.now() };
      }
      return "p1." + policy.generation + "." + (Date.now() + policy.offset) + "." + randomUUID();
    }
    async function select(): Promise<Job | undefined> {
      let cursor = "";
      do {
        const { data } = await request<Page>("v1/tasks?state=pending&limit=1" + cursor);
        const item = data.items.find(row => row.projectId === o.projectId && row.assignmentId && row.taskId);
        if (item) return {
          projectId: o.projectId, origin: o.origin, runId, taskId: item.taskId,
          assignmentId: item.assignmentId, started: Date.now(), changes: 0, claimKey: await issueKey(),
        };
        const next = data.hasMore && data.nextCursor ? "&cursor=" + encodeURIComponent(data.nextCursor) : "";
        if (data.hasMore && (!next || next <= cursor)) throw new Halt("INVALID_CURSOR");
        cursor = next;
      } while (cursor);
    }
    const selected = previous ?? await select();
    if (!selected) return { runId, status: "idle" };
    const job: Job = selected;
    if (job.origin !== o.origin || job.projectId !== o.projectId || !/^[a-zA-Z0-9_-]+$/.test(job.taskId) ||
        !job.assignmentId || !job.claimKey || !(Date.now() - job.started < 86400000))
      throw new Halt("CHECK_JOURNAL");
    if (job.pending?.kind === "result") throw new Halt("VERIFY_SUBMISSION");
    const path = "v1/tasks/" + job.taskId + "/";
    const assignmentId = job.assignmentId;
    const deadline = () => (job.deadline ?? Infinity) - margin;
    function working(r: Receipt) {
      if (r.assignmentId !== assignmentId || !r.claimId || (job.claimId && r.claimId !== job.claimId) ||
          r.currentState !== "working" || r.claimValid !== true) throw new Halt("NOT_WORKING");
    }
    async function readClaim() {
      const reply = await request<Receipt>(path + "claim", job.claimKey, {assignmentId}).catch(error => {
        // A competing runner won this assignment. Do not discard a known
        // claim or an ambiguous transport failure.
        if (!job.claimId && error instanceof Halt && error.message === "INVALID_CLAIM") save();
        throw error;
      });
      const r = reply.data;
      working(r);
      if (typeof r.changed !== "boolean" || !/^[a-f0-9]{64}$/.test(r.inputHash) || !Number.isSafeInteger(r.currentVersion) || typeof r.title !== "string")
        throw new Halt("INVALID_INPUT");
      job.claimId = r.claimId;
      save(job);
      return reply;
    }
    async function renew(confirm?: Receipt, interrupt?: () => void): Promise<boolean> {
      // Replay a pending renewal exactly, then obtain a fresh deadline before any work.
      for (let n = 0; n < 4; n++) {
        const outstanding = job.pending;
        const pending = outstanding ?? {
          kind: "renew" as const, key: await issueKey(),
          confirmedVersion: confirm?.currentVersion, confirmedInputHash: confirm?.inputHash,
        };
        job.pending = pending;
        save(job);
        const { data, retried } = await request<Receipt>(path + "renew", pending.key, {
          assignmentId, claimId: job.claimId, confirmedVersion: pending.confirmedVersion,
          confirmedInputHash: pending.confirmedInputHash,
        }, deadline(), interrupt).catch(error => {
          // A rejected acknowledgement did not advance the baseline.
          // Never retry an obsolete pair on every subsequent startup.
          if (error instanceof Halt && error.message === "VERSION_CONFLICT") {
            job.pending = undefined;
            save(job);
          }
          throw error;
        });
        working(data);
        if (!Number.isSafeInteger(data.baseVersion) || typeof data.changed !== "boolean")
          throw new Halt("INVALID_RENEW");
        job.pending = undefined;
        job.baseVersion = data.baseVersion;
        if (pending.confirmedInputHash) {
          if (data.baseVersion !== pending.confirmedVersion) throw new Halt("INVALID_RENEW");
          job.hash = pending.confirmedInputHash;
          job.changes++;
          if (o.gateway) {
            job.draftKey = await issueKey();
            delete job.draftRetryKey;
          }
        }
        confirm = undefined;
        if (!outstanding && !retried) {
          job.deadline = Date.parse(data.expiresAt);
          if (!(deadline() > Date.now() + timeout)) throw new Halt("LEASE_MARGIN");
          save(job);
          return data.changed;
        }
        save(job);
      }
      throw new Halt("RETRY_EXHAUSTED");
    }

    if (!previous) {
      if (o.gateway) job.draftKey = await issueKey();
      save(job);
    }
    let input = (await readClaim()).data;
    // Receipt expiry is historical. Always verify the current lease and baseline.
    // A successful renewal may have outlived the locally recorded lease.
    // The replay above verified the live claim; no model runs before a fresh renew.
    if (previous && job.pending?.kind === "renew") job.deadline = undefined;
    // A replay can return content different from the original claim. Do not
    // treat that content as acknowledged if it changes back before renewal.
    if (!input.changed) job.hash ??= input.inputHash;
    let changed = await renew();
    for (let round = 0; round < 3; round++) {
      if (changed || job.hash !== input.inputHash) {
        if (job.changes >= 1) throw new Halt("INPUT_UNSTABLE");
        input = (await readClaim()).data;
        if (await renew(input)) throw new Halt("INPUT_UNSTABLE");
      }
      job.hash = input.inputHash;
      save(job);
      const controller = new AbortController();
      const abort = () => controller.abort();
      const signals = [controller.signal, AbortSignal.timeout(generation)];
      if (o.signal) signals.push(o.signal);
      const signal = AbortSignal.any(signals);
      const { title, description, dueOn, revisionReason } = input;
      const draft = (o.gateway
        ? request<{summary:string}>(path + "draft", job.draftKey ?? "draft-" + (job.draftRetryKey ?? job.claimKey) + "-" + job.changes,
            {assignmentId,claimId:job.claimId},deadline(),undefined,signal).then(r=>r.data.summary)
        : model({title, description, dueOn, revisionReason}, signal))
        .then(
          summary => ({ summary, rejected: false }),
          error => ({ summary: "", rejected: o.gateway && error instanceof Halt && error.message === "DRAFT_REJECTED" }),
        );
      // Only a definitive rejection permits a fresh generation on manual restart.
      // Transport failures must keep the same key to avoid duplicate charges.
      const prepareRestart = async () => {
        if (o.gateway) {
          job.draftKey = await issueKey();
          delete job.draftRetryKey;
          save(job);
        }
      };
      try {
        for (;;) {
          const remaining = deadline() - Date.now() - timeout;
          if (remaining <= 0) throw new Halt("LEASE_MARGIN");
          let timer: NodeJS.Timeout | undefined;
          const tick = new Promise<null>(resolve => {
            timer = setTimeout(() => resolve(null), Math.min(heartbeat, Math.max(1, Math.floor(remaining / 2))));
          });
          const result = await Promise.race([draft, tick]);
          clearTimeout(timer);
          if (signal.aborted) throw new Halt("MODEL_ABORTED");
          if (result && (typeof result.summary !== "string" || !result.summary.trim() || [...result.summary].length > limit)) {
            if (result.rejected) await prepareRestart();
            throw new Halt("INVALID_DRAFT");
          }
          changed = await renew(undefined, abort);
          if (changed || controller.signal.aborted) break;
          if (signal.aborted) throw new Halt("MODEL_ABORTED");
          if (!result) continue;
          if (!revisionVerified(result.summary, description, revisionReason)) {
            await prepareRestart();
            throw new Halt("UNVERIFIED_REVISION");
          }
          job.pending = { kind: "result", key: await issueKey() };
          save(job);
          const { data } = await request<Receipt>(path + "result", job.pending.key, {
            assignmentId, claimId: job.claimId, baseVersion: job.baseVersion, summary: result.summary,
          }, deadline());
          if (data.assignmentId !== assignmentId || data.claimId !== job.claimId || data.state !== "review")
            throw new Halt("VERIFY_SUBMISSION");
          save();
          return { runId, status: data.changed ? "review_changed" : "review" };
        }
      } finally {
        abort();
        await draft;
      }
    }
    throw new Halt("RETRY_EXHAUSTED");
  });
}
