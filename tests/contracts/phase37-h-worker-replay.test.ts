import { expect, it } from "vitest";
import { setup } from "./worker-job-harness.js";

it("37-H renew compares content, only advances an acknowledged live version and never repeats it", async () => {
  const f = await setup();
  const job = await f.job();
  const { claimId } = await (await job.send("claim")).json();
  const renew = (key: string, confirmedVersion?: unknown) => job.send("renew", { claimId, confirmedVersion }, key);
  const state = () => f.state(job.assignmentId);
  const first = await state();
  f.advance(1000);
  await f.sql.updateTable("tasks").set({ progress: 25, version: 2 }).where("id", "=", job.id).execute();
  expect(await (await renew("progress")).json()).toMatchObject({
    changed: false, baseVersion: 1, currentVersion: 2, currentState: "working", claimValid: true,
  });
  expect((await state()).expires_at).not.toBe(first.expires_at);
  await f.sql.updateTable("tasks").set({ description: "revision", version: 3 }).where("id", "=", job.id).execute();
  const detected = await (await renew("check")).json();
  expect(detected).toMatchObject({ changed: true, baseVersion: 1, currentVersion: 3 });
  expect(detected).not.toHaveProperty("description");
  const before = await state();
  expect(before).toMatchObject({ base_version: 1, input_hash: first.input_hash });
  f.advance(500);
  for (const value of [null, 0, -1, 1.5, "3", true, Number.MAX_SAFE_INTEGER + 1])
    expect((await renew("invalid", value)).status).toBe(400);
  const stale = await renew("stale", 2);
  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({ code: "VERSION_CONFLICT" });
  expect((await renew("check", 3)).status).toBe(409);
  expect(await state()).toEqual(before);

  const latest = await (await f.call("operations/claim")).json();
  expect(latest).toMatchObject({ version: 1, currentVersion: 3, description: "revision", changed: true });
  const ack = await (await renew("ack", latest.currentVersion)).json();
  expect(ack).toMatchObject({ changed: false, baseVersion: 3, currentVersion: 3, version: 3 });
  const accepted = await state();
  expect(accepted.input_hash).not.toBe(first.input_hash);
  expect(accepted.base_version).toBe(3);
  await f.sql.updateTable("tasks").set({ title: "new title", version: 4 }).where("id", "=", job.id).execute();
  const replay = await (await renew("ack", 3)).json();
  expect(replay).toMatchObject({ changed: true, baseVersion: 3, version: 3, currentVersion: 4, expiresAt: ack.expiresAt });
  expect(await (await f.call("operations/ack")).json()).toEqual(replay);
  expect((await renew("ack", 4)).status).toBe(409);
  expect(await state()).toEqual(accepted);
  const result = { claimId, summary: "Draft", baseVersion: 3 };
  expect((await job.send("result", { ...result, baseVersion: 1 }, "old")).status).toBe(409);
  expect(await (await job.send("result", result)).json()).toMatchObject({ version: 3, changed: true });
});
