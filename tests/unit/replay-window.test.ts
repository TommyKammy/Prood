import { expect, it } from "vitest";
import {
  createReplayKey, evaluateReplayWindow, REPLAY_WINDOW_MS as days30, type ReplayWindow,
} from "@prood/domain";
import { readSubmissionKey } from "../../apps/server/src/submission-key.js";

const now = 1_800_000_000_000;
const uuid = "12345678-1234-4234-8234-123456789abc";
const generation = "a".repeat(32);
const key = createReplayKey(generation, now, uuid);
const receipt = { createdAtMs: now, invalidated: false };
const expired = { action: "reject", code: "REPLAY_EXPIRED" };
const invalid = { action: "reject", code: "INVALID_INPUT" };
function at(dbNowMs: number, extra: Partial<ReplayWindow> = {}): ReplayWindow {
  return { generation, generationStartMs: now, legacyCutoverMs: now + days30,
    collectedThroughMs: 0, dbNowMs, ...extra };
}

it("round trips a p1 key through the HTTP parser and fixes expiry at issuance", () => {
  expect(key).toHaveLength(86);
  const body = { idempotencyKey: key };
  expect(readSubmissionKey(body, " " + key, "required")).toBe(true);
  const deadline = now + days30;
  expect(evaluateReplayWindow(body.idempotencyKey, at(now), null))
    .toEqual({ action: "create", expiresAtMs: deadline, retainUntilMs: deadline });
  expect(evaluateReplayWindow(key, at(deadline - 1), { ...receipt, createdAtMs: now + 500 }))
    .toEqual({ action: "compare", expiresAtMs: deadline, retainUntilMs: deadline });
});

it.each([-1, 0, 1])("does not allow expired keys back in after collection (offset %i)", offset => {
  const time = at(now + days30 + offset);
  for (const row of [null, receipt]) {
    const decision = evaluateReplayWindow(key, time, row);
    if (offset < 0) expect(decision.action).toBe(row ? "compare" : "create");
    else expect(decision).toEqual(expired);
  }
});

it("rejects deleted results, including on the last valid millisecond", () => {
  for (const id of [key, "legacy"]) {
    expect(evaluateReplayWindow(id, at(now + days30 - 1), { ...receipt, invalidated: true }))
      .toEqual({ action: "reject", code: "REPLAY_INVALIDATED" });
  }
});

it("rechecks after a lock wait and uses the collection watermark on rollback", () => {
  expect(evaluateReplayWindow(key, at(now), null).action).toBe("create");
  expect(evaluateReplayWindow(key, at(now + days30), null)).toEqual(expired);
  expect(evaluateReplayWindow(key, at(now, { collectedThroughMs: now + days30 }), null)).toEqual(expired);
});

it("bounds future clock skew and rejects pre-generation keys", () => {
  const check = (offset: number) =>
    evaluateReplayWindow(createReplayKey(generation, now + offset, uuid), at(now), null);
  expect(check(-1)).toEqual(expired);
  expect(check(300_000).action).toBe("create");
  expect(check(300_001)).toEqual(invalid);
});

it.each(["p1.", "P1.bad", key.slice(0, -1), key + "x", key.replace("-4", "-3"),
  key.replace("-8", "-7"), key.replace(String(now), "0" + now), " ", "x".repeat(129)])(
  "never falls back to legacy for malformed input %s", raw => {
    expect(evaluateReplayWindow(raw, at(now), null)).toEqual(invalid);
  });

it("rejects old generations and all legacy keys after restore", () => {
  const restored = at(now, { generation: "b".repeat(32), legacyCutoverMs: null });
  for (const row of [null, receipt]) {
    for (const id of [key, "legacy"]) expect(evaluateReplayWindow(id, restored, row)).toEqual(expired);
  }
  expect(evaluateReplayWindow(createReplayKey(restored.generation, now, uuid), restored, null).action)
    .toBe("create");
});

it("limits legacy replays to their original lifetime and blocks new requests from T", () => {
  const t = now + days30;
  const last = { ...receipt, createdAtMs: t - 1 };
  expect(evaluateReplayWindow("old", at(t - 1), null).action).toBe("create");
  expect(evaluateReplayWindow("old", at(t), null)).toEqual(expired);
  expect(evaluateReplayWindow("old", at(t), receipt)).toEqual(expired);
  expect(evaluateReplayWindow("old", at(t), last).action).toBe("compare");
  expect(evaluateReplayWindow("old", at(t + days30 - 1), last)).toEqual(expired);
  expect(evaluateReplayWindow("old", at(t + days30), null)).toEqual(expired);
  expect(evaluateReplayWindow("old", at(now), { ...last, createdAtMs: null })).toEqual(expired);
});

it("retains a legacy tombstone through cutover without extending response access", () => {
  const t = now + 2 * days30;
  expect(evaluateReplayWindow("old", at(now, { legacyCutoverMs: t }), receipt))
    .toEqual({ action: "compare", expiresAtMs: now + days30, retainUntilMs: t });
  expect(evaluateReplayWindow("old", at(now + days30, { legacyCutoverMs: t }), receipt)).toEqual(expired);
});

it("fails closed on invalid policy or generation inputs", () => {
  expect(() => createReplayKey("bad", now, uuid)).toThrow(RangeError);
  expect(() => evaluateReplayWindow(key, at(NaN), null)).toThrow(RangeError);
  expect(() => evaluateReplayWindow("old", at(now, { legacyCutoverMs: NaN }), null)).toThrow(RangeError);
});

it("#196 keeps service cutovers independent while enforcing the shorter receipt deadline", () => {
  const day = 86400000;
  const t = now + days30;
  const worker = (time: number) => at(time, { legacyCutoverMs: t });
  const integration = at(t, { legacyCutoverMs: t + day });
  const last = { createdAtMs: t - 1, invalidated: false };
  expect(evaluateReplayWindow("old", worker(t), null, day)).toEqual(expired);
  expect(evaluateReplayWindow("old", integration, null).action).toBe("create");
  expect(evaluateReplayWindow("old", worker(t), last, day)).toEqual({
    action: "compare", expiresAtMs: t - 1 + day, retainUntilMs: t - 1 + day,
  });
  expect(evaluateReplayWindow("old", worker(t - 1 + day), last, day)).toEqual(expired);
  expect(evaluateReplayWindow("old", worker(now), null, day)).toEqual({
    action: "create", expiresAtMs: now + day, retainUntilMs: t,
  });
  expect(evaluateReplayWindow(key, worker(now + day), null, day)).toEqual(expired);
  expect(evaluateReplayWindow("old", at(t - 1, { collectedThroughMs: t }), null, day)).toEqual(expired);
  for (const duration of [0, -1, NaN, days30 + 1]) {
    expect(() => evaluateReplayWindow("old", worker(now), null, duration)).toThrow(RangeError);
  }
});
