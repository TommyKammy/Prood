import { describe, expect, it } from "vitest";
import {
  computeLatestCronFireAt,
  computeNextCronFireAt,
  evaluateDueReminderTriggers,
  formatUtcMinuteSlot,
  getZonedDateTimeParts,
  isValidCronExpression,
  parseCronExpression,
  zonedWallTimeToUtc,
} from "@prood/domain";

describe("Stage 4 PR 24 domain cron & timezone schedule engine", () => {
  it("parses valid 5-field cron expressions and rejects malformed inputs", () => {
    expect(isValidCronExpression("* * * * *")).toBe(true);
    expect(isValidCronExpression("*/15 9-17 * * 1-5")).toBe(true);
    expect(isValidCronExpression("0 0 1,15 * 0,7")).toBe(true);

    const sunSeven = parseCronExpression("30 8 * * 7");
    expect(sunSeven?.dayOfWeek.values.has(0)).toBe(true);
    expect(sunSeven?.dayOfWeek.values.has(7)).toBe(false);

    expect(isValidCronExpression("")).toBe(false);
    expect(isValidCronExpression("* * * *")).toBe(false);
    expect(isValidCronExpression("* * * * * *")).toBe(false);
    expect(isValidCronExpression("60 * * * *")).toBe(false);
    expect(isValidCronExpression("* 24 * * *")).toBe(false);
    expect(isValidCronExpression("* * 0 * *")).toBe(false);
    expect(isValidCronExpression("* * * 13 *")).toBe(false);
    expect(isValidCronExpression("* * * * 8")).toBe(false);
    expect(isValidCronExpression("*/0 * * * *")).toBe(false);
    expect(isValidCronExpression("10-5 * * * *")).toBe(false);
  });

  it("computes deterministic next & latest cron fire instants in Asia/Tokyo and UTC", () => {
    // 09:00 Asia/Tokyo == 00:00 UTC
    const after = new Date("2026-12-04T23:59:30.000Z"); // 2026-12-05 08:59:30 JST
    const nextJst = computeNextCronFireAt("0 9 * * *", after, "Asia/Tokyo");
    expect(nextJst?.toISOString()).toBe("2026-12-05T00:00:00.000Z");

    const nextAfterExact = computeNextCronFireAt(
      "0 9 * * *",
      new Date("2026-12-05T00:00:00.000Z"),
      "Asia/Tokyo",
    );
    expect(nextAfterExact?.toISOString()).toBe("2026-12-06T00:00:00.000Z");

    // Latest missed occurrence across 3 hours of downtime
    const latest = computeLatestCronFireAt(
      "0 * * * *",
      new Date("2026-12-05T05:25:00.000Z"),
      new Date("2026-12-05T01:00:00.000Z"),
      "UTC",
    );
    expect(latest?.toISOString()).toBe("2026-12-05T05:00:00.000Z");
    expect(formatUtcMinuteSlot(latest!)).toBe("2026-12-05T05:00Z");
  });

  it("handles DST transitions in America/New_York and leap-year Feb 29 deterministically", () => {
    // Spring forward 2026-03-08: 02:00 EST jumps to 03:00 EDT (07:00Z).
    // 03:30 EDT on 2026-03-08 is 07:30Z.
    const springNext = computeNextCronFireAt(
      "30 3 * * *",
      new Date("2026-03-08T06:50:00.000Z"), // 01:50 EST
      "America/New_York",
    );
    expect(springNext?.toISOString()).toBe("2026-03-08T07:30:00.000Z");
    expect(getZonedDateTimeParts(springNext!, "America/New_York").hour).toBe(3);

    // Fall back 2026-11-01: 09:00 EST is 14:00Z (after clocks fall back at 02:00).
    const fallNext = computeNextCronFireAt(
      "0 9 * * *",
      new Date("2026-11-01T04:00:00.000Z"),
      "America/New_York",
    );
    expect(fallNext?.toISOString()).toBe("2026-11-01T14:00:00.000Z");

    // Leap year Feb 29 (2028)
    const leapNext = computeNextCronFireAt(
      "0 0 29 2 *",
      new Date("2026-12-05T00:00:00.000Z"),
      "UTC",
    );
    expect(leapNext?.toISOString()).toBe("2028-02-29T00:00:00.000Z");

    // Wall-clock conversion check for Asia/Tokyo midnight
    const jstMidnight = zonedWallTimeToUtc(
      { year: 2026, month: 12, day: 6, hour: 0, minute: 0 },
      "Asia/Tokyo",
    );
    expect(jstMidnight.toISOString()).toBe("2026-12-05T15:00:00.000Z");

    // Skipping non-matching days must never jump past 00:00 of the matching day
    const newYears = computeNextCronFireAt(
      "0 0 1 1 *",
      new Date("2026-12-05T00:01:00.000Z"),
      "UTC",
    );
    expect(newYears?.toISOString()).toBe("2027-01-01T00:00:00.000Z");

    // Backward scan must never skip :59 of the previous matching hour
    const latestBefore = computeLatestCronFireAt(
      "59 4 * * *",
      new Date("2026-12-05T05:25:00.000Z"),
      new Date("2026-12-05T00:00:00.000Z"),
      "UTC",
    );
    expect(latestBefore?.toISOString()).toBe("2026-12-05T04:59:00.000Z");

    // Half-hour timezone offset (Asia/Kolkata UTC+05:30): 09:00 IST == 03:30Z
    const kolkata = computeNextCronFireAt(
      "0 9 * * *",
      new Date("2026-12-05T00:01:00.000Z"),
      "Asia/Kolkata",
    );
    expect(kolkata?.toISOString()).toBe("2026-12-05T03:30:00.000Z");
  });

  it("evaluates workspace-timezone relative due-date triggers deterministically", () => {
    // Task due on 2026-12-05 in Asia/Tokyo (default cutoff 24:00 = 2026-12-05T15:00:00Z)
    // 1. Day before (2026-12-04 23:30 JST = 14:30Z) -> none
    expect(
      evaluateDueReminderTriggers({
        dueOn: "2026-12-05",
        now: new Date("2026-12-04T14:30:00.000Z"),
        timeZone: "Asia/Tokyo",
      })?.activeTriggers,
    ).toEqual([]);

    // 2. Morning of due day (2026-12-05 09:00 JST = 00:00Z) -> due_today only
    expect(
      evaluateDueReminderTriggers({
        dueOn: "2026-12-05",
        now: new Date("2026-12-05T00:00:00.000Z"),
        timeZone: "Asia/Tokyo",
      })?.activeTriggers,
    ).toEqual(["due_today"]);

    // 3. 1 hour before end-of-day cutoff (2026-12-05 23:05 JST = 14:05Z) -> due_today + due_before_1h
    expect(
      evaluateDueReminderTriggers({
        dueOn: "2026-12-05",
        now: new Date("2026-12-05T14:05:00.000Z"),
        timeZone: "Asia/Tokyo",
      })?.activeTriggers,
    ).toEqual(["due_today", "due_before_1h"]);

    // 4. Past midnight JST (2026-12-06 00:00 JST = 15:00Z) -> due_overdue only
    expect(
      evaluateDueReminderTriggers({
        dueOn: "2026-12-05",
        now: new Date("2026-12-05T15:00:00.000Z"),
        timeZone: "Asia/Tokyo",
      })?.activeTriggers,
    ).toEqual(["due_overdue"]);

    // 5. Custom cutoffHour = 17 (17:00 JST = 08:00Z) -> 16:15 JST (07:15Z) fires due_before_1h
    expect(
      evaluateDueReminderTriggers({
        dueOn: "2026-12-05",
        now: new Date("2026-12-05T07:15:00.000Z"),
        timeZone: "Asia/Tokyo",
        cutoffHour: 17,
      })?.activeTriggers,
    ).toEqual(["due_today", "due_before_1h"]);
  });

  it("preserves wildcard semantics for stepped cron fields (*/N) in next and latest fire evaluation", () => {
    // Saturday 2026-12-05: `0 9 */1 * 1` must match Monday 2026-12-07 09:00Z, NOT Saturday 2026-12-05
    const nextMon = computeNextCronFireAt(
      "0 9 */1 * 1",
      new Date("2026-12-05T00:00:00.000Z"),
      "UTC",
    );
    expect(nextMon?.toISOString()).toBe("2026-12-07T09:00:00.000Z");

    // Latest fire on Saturday 2026-12-05 12:00Z looking back to 2026-11-28 must match Monday 2026-11-30 09:00Z
    const latestMon = computeLatestCronFireAt(
      "0 9 */1 * 1",
      new Date("2026-12-05T12:00:00.000Z"),
      new Date("2026-11-28T00:00:00.000Z"),
      "UTC",
    );
    expect(latestMon?.toISOString()).toBe("2026-11-30T09:00:00.000Z");

    // Stepped DOM with restricted DOW: `0 9 */2 * 1` (odd days of month AND Monday)
    // Dec 7 is odd Monday; Dec 14 is even Monday -> should match Dec 7
    const oddMon = computeNextCronFireAt(
      "0 9 */2 * 1",
      new Date("2026-12-05T00:00:00.000Z"),
      "UTC",
    );
    expect(oddMon?.toISOString()).toBe("2026-12-07T09:00:00.000Z");
  });

  it("explicitly resolves DST spring-forward gaps forward and fall-back overlaps deterministically", () => {
    // Europe/Berlin 2026-03-29 springs forward 02:00 CET -> 03:00 CEST at 01:00Z.
    // Nonexistent wall time 02:00 must resolve forward to 01:00Z (03:00 CEST), NEVER backward to 00:00Z (01:00 CET).
    const berlinGap = zonedWallTimeToUtc(
      { year: 2026, month: 3, day: 29, hour: 2, minute: 0 },
      "Europe/Berlin",
    );
    expect(berlinGap.toISOString()).toBe("2026-03-29T01:00:00.000Z");

    // At 01:30 CET (00:30Z), cutoffHour=2 must NOT be overdue yet; it is due_today + due_before_1h
    const beforeTransition = evaluateDueReminderTriggers({
      dueOn: "2026-03-29",
      now: new Date("2026-03-29T00:30:00.000Z"),
      timeZone: "Europe/Berlin",
      cutoffHour: 2,
    });
    expect(beforeTransition?.deadlineUtc.toISOString()).toBe("2026-03-29T01:00:00.000Z");
    expect(beforeTransition?.oneHourBeforeUtc.toISOString()).toBe("2026-03-29T00:00:00.000Z");
    expect(beforeTransition?.activeTriggers).toEqual(["due_today", "due_before_1h"]);

    // At 03:00 CEST (01:00Z), cutoffHour=2 becomes due_overdue
    const atTransition = evaluateDueReminderTriggers({
      dueOn: "2026-03-29",
      now: new Date("2026-03-29T01:00:00.000Z"),
      timeZone: "Europe/Berlin",
      cutoffHour: 2,
    });
    expect(atTransition?.activeTriggers).toEqual(["due_overdue"]);

    // Fall-back overlap: America/New_York 2026-11-01 01:30 resolves deterministically to first occurrence (05:30Z = 01:30 EDT)
    const nyFold = zonedWallTimeToUtc(
      { year: 2026, month: 11, day: 1, hour: 1, minute: 30 },
      "America/New_York",
    );
    expect(nyFold.toISOString()).toBe("2026-11-01T05:30:00.000Z");
  });
});
