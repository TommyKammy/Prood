import { expect, it } from "vitest";
import {
  prepareAnnouncement,
  readAnnouncement,
} from "../../packages/application/src/work/announcement/luna.js";

const job = {
  title: "見学会",
  description: "旧案：西館で開催。正式決定：東館で開催。",
  dueOn: null,
  revisionReason: null,
  answer: null,
};

it("39-D selects the answer separately and keeps only allowed task fields", () => {
  const draft = prepareAnnouncement(
    JSON.stringify({
      ...job,
      answer: "旧案：受付は9時。確定事項：受付は10時。",
      internal: "PRIVATE_METADATA",
    }),
  )!;
  expect(draft.messages[1].content).toContain("東館");
  expect(draft.messages[1].content).toContain("受付は10時");
  expect(draft.messages[1].content).not.toMatch(/PRIVATE_METADATA|西館|受付は9時/);
  expect(
    readAnnouncement('{"summary":"見学会は東館で開催。受付は10時です。"}', draft.source),
  ).toContain("10時");
});

it("39-D rejects ambiguous and oversized inputs without truncating corrections", () => {
  for (const patch of [
    { description: "旧案：西館。" },
    { revisionReason: "旧案：開始時刻は11時。" },
    { answer: "旧案：料金は500円。" },
    { description: "正式決定：「東館" },
    { description: "あ".repeat(2200) },
  ])
    expect(prepareAnnouncement(JSON.stringify({ ...job, ...patch }))).toBeNull();
});

it("39-D drops internal publication text, unsupported claims and malformed envelopes", () => {
  const source = prepareAnnouncement(JSON.stringify(job))!.source;
  for (const summary of [
    "「東館」という文言で承認されました。",
    "会場は未定です。",
    "会場は東館です。<think>internal</think>",
    "あ".repeat(2001),
  ]) {
    expect(readAnnouncement(JSON.stringify({ summary }), source)).toBeNull();
  }
});

it("39-D removes publication history at the start of a human answer", () => {
  const draft = prepareAnnouncement(
    JSON.stringify({
      ...job,
      answer: "「入館料は350円」という文言で承認されました。",
    }),
  )!;
  const material = JSON.parse(draft.messages[1].content.split("資料：").at(-1)!);
  expect(material.description).toContain("入館料は350円");
  expect(material.description).not.toContain("承認されました");
  expect(readAnnouncement('{"summary":"見学会は東館で開催します。"}', draft.source)).toBeNull();
});

it("39-D does not let sanitization truncate a correction", () => {
  const noisy = "token=a ".repeat(420) + "参加費を800円に訂正";
  const prepared = prepareAnnouncement(JSON.stringify({ ...job, revisionReason: noisy }));
  expect(prepared).toBeNull();
});
