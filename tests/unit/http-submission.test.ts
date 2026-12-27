import { afterEach, expect, it, vi } from "vitest";
import { readSubmissionKey } from "../../apps/server/src/submission-key.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.resetModules();
});

it("normalizes matching keys, rejects ambiguous keys and allows legacy requests", () => {
  const body = { idempotencyKey: " same " };
  expect(readSubmissionKey(body, "same")).toBe(true);
  expect(body.idempotencyKey).toBe("same");
  expect(readSubmissionKey(body, "other")).toBe(false);
  expect(readSubmissionKey({}, " ")).toBe(false);
  expect(readSubmissionKey({})).toBe(true);
});

it.each([
  "projects/p/tasks", "projects/p/tasks/bulk", "projects/p/sections", "projects/p/views",
  "projects/p/task-templates/t/apply", "projects/p/messages/m/convert-to-task",
  "tasks/t/comments", "tasks/t/approvals", "tasks/t/due-change-requests?workspaceId=w",
])("retains an unconfirmed operation on %s and rotates after success", async path => {
  const { apiRequest } = await import("../../apps/web/src/api.js");
  const send = vi.fn().mockRejectedValueOnce(new Error("offline"))
    .mockImplementation(async () => Response.json({ ok: true }));
  vi.stubGlobal("fetch", send);
  const submit = () => apiRequest("/api/v1/" + path, "POST", { title: "A" });
  await submit();
  await submit();
  await submit();
  const keys = send.mock.calls.map(([, opts]) => opts.headers["Idempotency-Key"]);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});

function mockSessionStorage() {
  const rows = new Map<string, string>();
  vi.stubGlobal("sessionStorage", {
    get length() { return rows.size; }, key: (n: number) => [...rows.keys()][n],
    setItem: (k: string, v: string) => rows.set(k, v),
    getItem: (k: string) => rows.get(k), removeItem: (k: string) => rows.delete(k),
  });
  return rows;
}

it("reuses the key after an unreadable 201 response, including after reload", async () => {
  const rows = mockSessionStorage();
  const send = vi.fn()
    .mockResolvedValueOnce(new Response('{"id":', { status: 201 }))
    .mockResolvedValueOnce(new Response("", { status: 201 }))
    .mockImplementation(async () => Response.json({ id: "t" }, { status: 201 }));
  vi.stubGlobal("fetch", send);
  const submit = async () => {
    const { apiRequest } = await import("../../apps/web/src/api.js");
    return apiRequest("/api/v1/projects/p/tasks", "POST", { title: "A" });
  };
  expect(await submit()).toMatchObject({ ok: false, status: 201 });
  expect(await submit()).toMatchObject({ ok: false, status: 201 });
  vi.resetModules();
  expect(await submit()).toMatchObject({ ok: true });
  expect(rows.size).toBe(0);
  await submit();
  const keys = send.mock.calls.map(([, opts]) => opts.headers["Idempotency-Key"]);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).toBe(keys[0]);
  expect(keys[3]).not.toBe(keys[0]);
});

it("recovers ambiguous submissions across reloads without storing content or reusing expired keys", async () => {
  vi.useFakeTimers();
  const rows = mockSessionStorage();
  const args = ["actor-a", "private note"];
  const first = await (await import("../../apps/web/src/submission-key.js")).submissionKey("approval", args);
  first.settle({ ok: false, status: 503 });
  expect(rows.size).toBe(1);
  expect(JSON.stringify([...rows])).not.toContain("private note");
  vi.resetModules();
  const { submissionKey } = await import("../../apps/web/src/submission-key.js");
  expect((await submissionKey("approval", args)).key).toBe(first.key);
  expect((await submissionKey("approval", ["actor-b", args[1]])).key).not.toBe(first.key);
  expect((await submissionKey("approval", ["actor-a", "new"])).key).not.toBe(first.key);
  vi.advanceTimersByTime(901_000);
  expect((await submissionKey("approval", args)).key).not.toBe(first.key);
  expect(rows.size).toBe(1);
});
