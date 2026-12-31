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
  expect(readSubmissionKey({}, undefined, "required")).toBe(false);
  expect(readSubmissionKey({}, "  ", "required")).toBe(false);
  expect(readSubmissionKey({}, "x".repeat(129), "required")).toBe(false);
  expect(readSubmissionKey({ idempotencyKey: "one" }, "two", "required")).toBe(false);
  expect(readSubmissionKey({ idempotencyKey: "one" }, undefined, "required")).toBe(true);
  expect(readSubmissionKey({}, "one", "required")).toBe(true);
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

it("keeps a view creation key across reloads per actor and rotates it after success", async () => {
  mockSessionStorage();
  const send = vi.fn()
    .mockRejectedValueOnce(new Error("response lost"))
    .mockImplementation(async () => Response.json({ tab: { id: "v" } }, { status: 201 }));
  vi.stubGlobal("fetch", send);
  const submit = async (user: string) => {
    vi.resetModules();
    const { ViewTabsController } = await import("../../apps/web/src/workspace/view-tabs-controller.js");
    const tabs = new ViewTabsController({
      getActiveUserId: () => user, getActiveWorkspaceId: () => "w", getActiveProjectId: () => "p",
      getActiveView: () => "board", render: vi.fn(),
      // Simulate leaving the page before rendering the result.
      guard: { begin: vi.fn(), isCurrent: () => false },
    } as unknown as ConstructorParameters<typeof ViewTabsController>[0]);
    tabs.viewTabNameDraft = "Board";
    tabs.viewTabSaveFilters = false;
    await Promise.all([tabs.submitCreateViewTab(), tabs.submitCreateViewTab()]);
  };
  await submit("alice");
  await submit("bob");
  await submit("alice");
  await submit("alice");
  expect(send).toHaveBeenCalledTimes(4);
  const keys = send.mock.calls.map(([, opts]) => JSON.parse(opts.body).idempotencyKey);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).not.toBe(keys[0]);
  expect(keys[2]).toBe(keys[0]);
  expect(keys[3]).not.toBe(keys[0]);
});

it("isolates unconfirmed common HTTP writes across sign-out and user changes", async () => {
  mockSessionStorage();
  const { apiRequest } = await import("../../apps/web/src/api.js");
  const { setSubmissionUser } = await import("../../apps/web/src/submission-key.js");
  const send = vi.fn().mockRejectedValue(new Error("offline"));
  vi.stubGlobal("fetch", send);
  for (const actor of ["alice", null, "bob", "alice"]) {
    setSubmissionUser(actor);
    await apiRequest("/api/v1/projects/p/sections", "POST", { name: "Inbox" });
  }
  const keys = send.mock.calls.map(([, opts]) => opts.headers["Idempotency-Key"]);
  expect(keys[0]).toBeTruthy();
  expect(new Set(keys).size).toBe(3);
  expect(keys[3]).toBe(keys[0]);
});

it("#196 keeps the exact p1 key across reload and generation changes until an explicit new operation", async () => {
  mockSessionStorage();
  const url = "/api/v1/projects/test/tasks";
  const policy = { format: "p1" as const, generation: "a".repeat(32), serverTimeMs: Date.now(), legacyCutoverMs: null };
  const web = await import("../../apps/web/src/submission-key.js");
  web.setSubmissionUser("user", policy);
  const first = web.httpSubmissionKey(url, { title: "new" });
  expect(first.key.startsWith("p1." + policy.generation + ".")).toBe(true);
  first.settle({ ok: false, status: 503 });
  vi.resetModules();
  const restored = await import("../../apps/web/src/submission-key.js");
  restored.setSubmissionUser("user", { ...policy, generation: "b".repeat(32) });
  const retry = restored.httpSubmissionKey(url, { title: "new" });
  expect(retry.key).toBe(first.key);
  retry.settle({ ok: false, status: 409 });
  expect(restored.httpSubmissionKey(url, { title: "new" }).key.startsWith("p1." + "b".repeat(32))).toBe(true);
});

it("#196 issues p1 keys when the browser only exposes getRandomValues", async () => {
  const web = await import("../../apps/web/src/submission-key.js");
  const generation = "c".repeat(32);
  web.setSubmissionUser("user", { format: "p1", generation, serverTimeMs: Date.now(), legacyCutoverMs: null });
  vi.stubGlobal("crypto", { getRandomValues: crypto.getRandomValues.bind(crypto) });
  try {
    const first = web.newOperationKey();
    expect(first.startsWith("p1." + generation + ".")).toBe(true);
    expect(web.newOperationKey()).not.toBe(first);
  } finally {
    vi.unstubAllGlobals();
    web.setSubmissionUser(null);
  }
});
