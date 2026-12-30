import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

export class Halt extends Error {}
export interface Options {
  gateway?: boolean;
  origin: string;
  projectId: string;
  credential: string;
  signal?: AbortSignal;
  fetch?: typeof fetch;
  timeoutMs?: number;
  retries?: number;
  marginMs?: number;
  heartbeatMs?: number;
  generationMs?: number;
  summaryLimit?: number;
}

export interface Receipt {
  assignmentId: string;
  state: string;
  currentState: string;
  claimId: string;
  claimValid: boolean;
  expiresAt: string;
  inputHash: string;
  currentVersion: number;
  baseVersion: number;
  changed: boolean;
  title: string;
  description: string | null;
  dueOn: string | null;
  revisionReason: string | null;
}
export interface Page {
  items: { assignmentId: string; projectId: string; taskId: string }[];
  hasMore: boolean;
  nextCursor: string | null;
}

export function client(o: Options, runId: string) {
  const url = new URL(o.origin);
  if (url.protocol !== "https:" || url.origin !== o.origin || !/^pwc_[a-f0-9]{64}$/.test(o.credential))
    throw new Halt("INVALID_CONFIGURATION");
  const fetcher = o.fetch ?? fetch;
  const timeout = o.timeoutMs ?? 5000;
  const trace = runId.replaceAll("-", "");
  let token = "";
  let until = 0;

  async function request<T>(path: string, key?: string, body?: object, deadline = Infinity,
    onInterrupt?: () => void, draftSignal?: AbortSignal): Promise<{ data: T; retried: boolean }> {
    const exchange = path === "oauth/token";
    let interrupted = false;
    for (let attempt = 0; ; attempt++) {
      o.signal?.throwIfAborted();
      if (!exchange && until <= Date.now() + timeout) {
        const auth = await request<{ access_token: string; expires_at: string }>(
          "oauth/token", undefined, undefined, deadline, onInterrupt);
        token = auth.data.access_token;
        until = Date.parse(auth.data.expires_at);
        if (!/^pwt_[a-f0-9]{64}$/.test(token) || !(until > Date.now() + timeout))
          throw new Halt("INVALID_TOKEN_RESPONSE");
        interrupted ||= auth.retried;
      }
      if (Date.now() + timeout >= deadline) throw new Halt("LEASE_MARGIN");
      const headers: Record<string, string> = {
        authorization: exchange ? "Basic " + Buffer.from("worker:" + o.credential).toString("base64") : "Bearer " + token,
        "x-worker-run-id": runId,
        traceparent: "00-" + trace + "-" + randomBytes(8).toString("hex") + "-01",
      };
      if (key) headers["idempotency-key"] = key;
      if (exchange || body) headers["content-type"] = exchange ? "application/x-www-form-urlencoded" : "application/json";
      const timer = draftSignal ?? AbortSignal.timeout(timeout);
      let delay = 250 * (attempt + 1);
      try {
        const response = await fetcher(o.origin + "/api/worker/" + path, {
          method: exchange || body ? "POST" : "GET", headers, redirect: "error",
          body: exchange ? "grant_type=client_credentials" : JSON.stringify(body),
          signal: o.signal ? AbortSignal.any([timer, o.signal]) : timer,
        });
        if (response.ok) return { data: await response.json() as T, retried: interrupted || attempt > 0 };
        const error = await response.json().catch(() => null) as {code?: string; retryable?: boolean} | null;
        if (draftSignal && response.status === 422 && error?.code === "DRAFT_REJECTED")
          throw new Halt("DRAFT_REJECTED");
        if (response.status === 409 && (error?.code === "VERSION_CONFLICT" || error?.code === "INVALID_CLAIM"))
          throw new Halt(error.code);
        if (![429, 503].includes(response.status) || error?.retryable !== true)
          throw new Halt("HTTP_" + response.status);
        delay = Math.max(delay, Number(response.headers.get("retry-after")) * 1000);
      } catch (error) {
        if (error instanceof Halt) throw error;
        o.signal?.throwIfAborted();
      }
      if (draftSignal) throw new Halt("DRAFT_INTERRUPTED");
      onInterrupt?.();
      if (attempt >= (o.retries ?? 2) || !Number.isFinite(delay) || delay > 86400000 ||
          Date.now() + delay + timeout >= deadline) throw new Halt("RETRY_EXHAUSTED");
      await sleep(delay, undefined, { signal: o.signal });
    }
  }
  return request;
}
