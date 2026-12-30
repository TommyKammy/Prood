import { expect, it } from "vitest";
import { revisionVerified } from "../../apps/ai-runner/src/revision.js";

it.each([
  [
    "集合場所を北口に訂正してください。",
    "西口に集合します。",
    "西口ではなく北口に集合します。",
    "西口に集合します。",
  ],
  ["会場を東館から西館に変更", "東館で開催。", "西館で開催します。", "西館ではなく東館で開催。"],
  [
    "参加費を１，２００円に修正してください。",
    "参加費は500円。",
    "参加費は1200円です。",
    "参加費は11200円です。",
  ],
  ["料金を無料に変更", "料金は800円。", "料金は無料です。", "無料ではありません。"],
  ["開催日を火曜日に訂正", "水曜日に開催。", "火曜日に開催します。", "火曜日か水曜日に開催。"],
  ["日付を4月3日に変更", "4月2日", "4月3日です。", "14月3日です。"],
  ["開始時刻を午後2時半に変更", "午後1時", "14:30に開始。", "午前2時半から開始。"],
  ["開催日時を5月8日午前9時に訂正", "5月7日", "5月8日9:00に開催。", "5月7日9:00に開催。"],
])("validates %s", (reason, description, good, bad) => {
  expect(revisionVerified(good, description, reason)).toBe(true);
  expect(revisionVerified(bad, description, reason)).toBe(false);
  expect(revisionVerified("案内です。", description, reason)).toBe(false);
});

it("keeps corrections distinct and fails closed on conflicting or unclear targets", () => {
  const check = (text: string, reason = "集合場所を北口に訂正してください。") =>
    revisionVerified(text, "西口に集合します。", reason);
  for (const text of [
    "西口または北口に集合。",
    "西口に集合。北口に集合。",
    "北口ではなく西口に集合。",
    "北口に集合しません。",
    "北口は未定です。",
  ])
    expect(check(text)).toBe(false);
  expect(check("北口に集合。", "集合場所を北口または西口に変更")).toBe(false);
  expect(check("北口に集合。", "集合場所を北口に変更。料金を500円に変更。")).toBe(false);
  expect(check("北口に集合。料金は500円。", "集合場所を北口に変更。料金を500円に変更。")).toBe(
    true,
  );
  expect(check("短い案内です。", "短くしてください。")).toBe(true);
  expect(revisionVerified("本文", null, null)).toBe(true);
});

it("preserves unrelated facts and refuses ambiguous corrections", () => {
  expect(
    revisionVerified(
      "参加費は500円です。北口に集合。",
      "参加費は500円です。西口に集合。",
      "集合場所を北口に訂正",
    ),
  ).toBe(true);
  expect(
    revisionVerified(
      "集合場所は北口です。西口に集合。",
      "集合場所は西口です。",
      "集合場所を北口に訂正",
    ),
  ).toBe(false);
  expect(revisionVerified("25時です。", null, "開始時刻を25時に訂正")).toBe(false);
  expect(revisionVerified("料金は500円です。", null, "料金を見直して変更してください。")).toBe(
    false,
  );
});

it.each([
  ["北口に集合せず、南口に集合します。", "集合場所を北口に訂正"],
  ["東北口に集合します。", "集合場所を北口に訂正"],
  ["解散場所は北口です。集合場所は南口です。", "集合場所を北口に訂正"],
  ["西口に集合します。", "集合場所を北口へしてください。"],
  ["参加費は750円からです。", "参加費を750円に訂正"],
  ["参加費は750円ではございません。", "参加費を750円に訂正"],
  ["開始は14:300です。", "開始時刻を14:30に訂正"],
  ["開催は4月3日です。", "日付を4月4日に訂正してください！"],
  ["開始時刻は15時です。", "集合時刻を15時に訂正"],
  ["開催日は月曜日です。", "訂正：開催日を火曜日に変更"],
])("does not accept an unverified correction in %s", (summary, reason) => {
  expect(revisionVerified(summary, null, reason)).toBe(false);
});

it.each([
  [
    "会場は東館です。北口に集合します。",
    "集合場所を北口に訂正",
    "会場は東館です。西口に集合します。",
  ],
  ["開始は未定です。参加費は750円です。", "参加費を750円に訂正", null],
  ["開始は14時、終了は16時です。", "開始時刻を午後2時に変更", null],
  ["開催は火曜日です。", "開催日を火曜に訂正", null],
  ["会場は西館です。", "会場を西館に変更してください！", null],
])("accepts the corrected field in %s", (summary, reason, description) => {
  expect(revisionVerified(summary, description, reason)).toBe(true);
});
