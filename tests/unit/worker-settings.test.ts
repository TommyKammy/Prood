import { expect, it } from "vitest";
import { workerSettings } from "../../apps/server/src/worker-settings.js";

it("validates all worker budgets at startup and permits explicit overrides", () => {
  expect(workerSettings({})).toEqual({
    registrationDays: 90, minuteLimit: 60, dailyLimit: 100, pageLimit: 50, tokenSeconds: 900,
    leaseSeconds: 900, reviewDays: 30, replayDays: 30, summaryLimit: 2000,
  });
  for (const name of ["REGISTRATION_DAYS", "MINUTE_LIMIT", "DAILY_LIMIT", "PAGE_LIMIT", "TOKEN_SECONDS",
    "LEASE_SECONDS", "REVIEW_DAYS", "REPLAY_DAYS", "SUMMARY_LIMIT"]) {
    const key = "PROOD_WORKER_" + name;
    expect(Object.values(workerSettings({ [key]: "7" }))).toContain(7);
    for (const raw of ["0", "-1", "0.1", "", " 3", "2147483648"]) {
      expect(() => workerSettings({ [key]: raw })).toThrow(key);
    }
  }
});
