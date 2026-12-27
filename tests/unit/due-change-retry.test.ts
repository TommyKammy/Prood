import { expect, it, vi } from "vitest";
import { TaskPaneDueChangeSection } from "../../apps/web/src/task-pane/due-change-section.js";
import type { TaskPaneSectionHost } from "../../apps/web/src/task-pane/types.js";

const send = vi.hoisted(() => vi.fn());
vi.mock("../../apps/web/src/task-api.js", () => ({ createDueChangeRequest: send }));

it("ignores double submits and keeps a retry key until the due request succeeds", async () => {
  const section = new TaskPaneDueChangeSection({
    opts: { taskId: "task" }, getState: () => ({ task: { workspaceId: "workspace" } }),
    canWrite: () => true, isDeleted: () => false, isDestroyed: () => false, t: () => "",
  } as unknown as TaskPaneSectionHost);
  vi.spyOn(section, "render").mockImplementation(() => {});
  vi.spyOn(section, "load").mockResolvedValue();
  const submit = () => section["submitRequest"]("2027-03-11");
  send.mockResolvedValueOnce({ ok: false }).mockResolvedValue({
    ok: true, data: { request: { operationId: "operation" } },
  });
  await Promise.all([submit(), submit()]);
  expect(send).toHaveBeenCalledTimes(1);
  await submit();
  await submit();
  const keys = send.mock.calls.map(call => call[2].idempotencyKey);
  expect(keys[0]).toBeTruthy();
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});
