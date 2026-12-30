import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  compare,
  fixtures,
  withComparisonGateway,
} from "../apps/ai-runner/pilot/cloud-comparison.mjs";

test("same fixed prompts, three rounds including rejected inputs, compatible report", async () => {
  const rounds = [];
  for (const provider of ["openai", "opencode_go"]) {
    let log = "";
    const prompts = [];
    await compare(
      provider,
      async ({ model, system, prompt, index }) => {
        prompts.push([index, system, prompt]);
        return {
          model: provider === "openai" ? model + "-2026-12-01" : model,
          costMicros: 12,
          content: JSON.stringify({ summary: "ご案内します。" }),
        };
      },
      (s) => {
        log += s;
      },
    );
    assert.equal(prompts.length, 183);
    assert.equal(log.match(/44 rejected:input/g)?.length, 3);
    const report = spawnSync(
      process.execPath,
      ["apps/ai-runner/pilot/quality-report.mjs", "generalization"],
      { input: log, encoding: "utf8" },
    );
    assert.equal(report.status, 0, report.stderr);
    assert.equal(JSON.parse(report.stdout.split("\n")[0]).total, 186);
    rounds.push(prompts);
  }
  assert.deepEqual(...rounds);
  assert.equal(fixtures().length, 62);
});
test("exclude Console, stop at first model, billing, transport or format error", async () => {
  let n = 0;
  await assert.rejects(
    compare(
      "opencode",
      () => n++,
      () => {},
    ),
    /Unsupported/,
  );
  assert.equal(n, 0);
  for (const change of [{ model: "other" }, { costMicros: null }, { content: "DO_NOT_LOG" }]) {
    let log = "";
    n = 0;
    await assert.rejects(
      compare(
        "openai",
        async ({ model }) => {
          n++;
          return { model, costMicros: 0, content: "{}", ...change };
        },
        (s) => {
          log += s;
        },
      ),
      /Unexpected|Unverified/,
    );
    assert.equal(n, 1);
    assert.ok(!log.includes("DO_NOT_LOG"));
  }
  await assert.rejects(
    compare(
      "opencode_go",
      async () => {
        throw Error("network");
      },
      () => assert.fail(),
    ),
    /network/,
  );
});

test("schema failures count without logging rejected drafts or resending", async () => {
  let log = "";
  let calls = 0;
  await compare(
    "opencode_go",
    async ({ model }) => {
      calls++;
      return { model, costMicros: 1, content: JSON.stringify({ message: "非公開の文案" }) };
    },
    (s) => {
      log += s;
    },
  );
  assert.equal(calls, 183);
  assert.equal(log.match(/44 rejected:summary/g)?.length, 183);
  assert.ok(!log.includes("非公開"));
});

test("restore the temporary cap on failure and do not overwrite concurrent settings", async () => {
  const initial = { enabled: false, monthlyBudgetMicros: null, updatedAt: "before" };
  for (const conflict of [true, false]) {
    const writes = [];
    await assert.rejects(
      withComparisonGateway(
        initial,
        async (patch) => {
          writes.push(patch);
          if (!patch.enabled && conflict) return { ok: false, status: 409 };
          return { ok: true, data: { settings: { updatedAt: "active" } } };
        },
        async (version) => {
          assert.equal(version, "active");
          throw Error("Interrupted");
        },
      ),
      conflict ? /restoration: 409/ : /Interrupted/,
    );
    assert.deepEqual(writes, [
      { enabled: true, monthlyBudgetMicros: 1000000, expectedUpdatedAt: "before" },
      { enabled: false, monthlyBudgetMicros: null, expectedUpdatedAt: "active" },
    ]);
  }
  await assert.rejects(
    withComparisonGateway(
      { ...initial, enabled: true },
      () => assert.fail(),
      () => assert.fail(),
    ),
    /inactive/,
  );
});

import { requireFacts, draftPrompt } from "../apps/ai-runner/pilot/cloud-draft.mjs";
import { selectInput, SourceRejection } from "../apps/ai-runner/pilot/prompt.mjs";

test("C3a keeps the original inputs, specifies the summary envelope even for meetings and preserves quoted titles", () => {
  const original = fixtures(),
    current = fixtures("c3a");
  assert.deepEqual(
    current.map((row) => row.input),
    original.map((row) => row.input),
  );
  assert.equal(current.length, 62);
  for (const { source, prompt } of current) {
    assert.ok(source);
    assert.ok(prompt.includes('{"summary":'));
    assert.ok(Buffer.byteLength(prompt) < 3900);
  }
  assert.equal(current[49].source.description, "正式決定：日曜に大劇場で開催。");
  assert.equal(original[49].source, undefined);
  const data = {
    title: "講座",
    description: "旧情報：中庭。正式決定：講堂。",
    revisionReason: null,
    dueOn: null,
  };
  assert.equal(selectInput(data, true, true).description, "正式決定：講堂。");
  for (const description of [
    "旧案：中庭、正式決定：講堂。",
    "旧案：中庭。正式決定：",
    "旧案：中庭。「正式決定：講堂」。",
  ])
    assert.throws(() => selectInput({ ...data, description }, true, true), SourceRejection);
  assert.ok(draftPrompt(current[22].source).includes("旧案：港の風景"));
  assert.throws(() => fixtures("other"));
});

test("C3a checks corrections and missing facts independently of matching expressions", () => {
  const rows = fixtures("c3a");
  for (const [i, good, bad] of [
    [8, "午後3時に開催します。", "開催します。"],
    [21, "昼食を配ります。", "ご参加ください。"],
    [17, "参加費は700円です。", "ご参加ください。"],
    [22, "「旧案：港の風景」", "「港の風景」"],
    [31, "事前に添付資料をご確認ください。", "添付資料あり。"],
    [35, "開始が早まりました。", "午後3時から。"],
    [43, "添付資料はありません。", "添付資料があります。"],
    [47, "撮影はご遠慮ください。", "撮影可能です。"],
    [56, "入場料は未定です。", "未定です。"],
    [59, "南棟か北棟か確認中。", "南棟か確認中。"],
    [0, "水曜日に開催します。", "後日お知らせします。"],
  ]) {
    assert.doesNotThrow(() => requireFacts(good, rows[i].source));
    assert.throws(() => requireFacts(bad, rows[i].source), /Missing/);
  }
  assert.doesNotThrow(() => requireFacts("15:00に開始。", rows[8].source));
});

import { reviewRisk } from "../apps/ai-runner/pilot/cloud-draft.mjs";
test("retrospective screen flags invented uncertainty and withdrawn details without rejecting real pending decisions", () => {
  const risk = (description, text) => reviewRisk(text, { title: "説明会", description });
  assert.equal(risk("木曜に開催。", "木曜日に開催します。日時は未定です。"), "unsupported-pending");
  assert.equal(risk("資料では時間は調整中。", "開始時刻は未定です。"), null);
  assert.equal(
    risk("旧文面『受講料は1,500円』は無効です。", "受講料は1500円ではありません。"),
    "withdrawn-detail",
  );
  assert.equal(
    risk("「お茶を提供」という案内は白紙です。", "お茶を提供という計画は白紙になりました。"),
    "withdrawn-detail",
  );
  assert.equal(risk("「お茶を提供」という案内が承認されました。", "お茶を提供します。"), null);
});

test("withdrawing an announcement does not imply the opposite", () => {
  const source = { title: "催し", description: "「記念品を配布」という案内は撤回しました。" };
  assert.equal(reviewRisk("記念品の配布はありません。", source), "withdrawn-detail");
  assert.equal(reviewRisk("催しのお知らせです。", source), null);
});

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { requireGrounding, withdrawnSentence } from "../apps/ai-runner/pilot/cloud-draft.mjs";

test("C3b freezes a separate set, removes only withdrawn sentences and rejects unsupported claims before logging", async () => {
  const rows = fixtures("c3b");
  const old = new Set(fixtures("c3a").map((row) => JSON.stringify(row.input)));
  assert.equal(rows.length, 20);
  assert.equal(
    createHash("sha256")
      .update(JSON.stringify(rows.map((r) => r.entry)))
      .digest("hex"),
    "c8bfe98c55fda5ad2e57970139a48dfd901a1112a82d6dc7f8d9e5d3d98cfbc9",
  );
  for (const row of rows) assert.ok(row.prompt && !old.has(JSON.stringify(row.input)));
  assert.doesNotMatch(rows[14].prompt, /700円/);
  assert.match(rows[14].prompt, /500円/);
  assert.match(rows[15].prompt, /350円/);
  assert.throws(
    () =>
      selectInput(
        { title: "展示", description: "「茶を販売します」は白紙です。" },
        true,
        true,
        withdrawnSentence,
      ),
    SourceRejection,
  );
  assert.throws(() => requireGrounding("参加費は未定です。会場も未定です。", rows[5].source));
  assert.doesNotThrow(() =>
    requireGrounding("参加費は未定です。会場は染色室です。", rows[5].source),
  );
  assert.throws(() => requireGrounding("蜂蜜の販売はありません。", rows[8].source));
  assert.throws(() => requireGrounding("受講料は900円ではありません。", rows[10].source));
  let log = "";
  await compare(
    "openai",
    async ({ model }) => ({
      model,
      costMicros: 1,
      content: JSON.stringify({ summary: "根拠のない販売をします。" }),
    }),
    (line) => {
      log += line;
    },
    "c3b",
  );
  assert.doesNotMatch(log, /根拠のない/);
  const report = spawnSync(
    process.execPath,
    ["apps/ai-runner/pilot/quality-report.mjs", "grounding"],
    { input: log, encoding: "utf8" },
  );
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout.split("\n")[0]).total, 60);
});

test("C3b distinguishes confirmed and pending subjects in a combined sentence", () => {
  const { source } = fixtures("c3b").find(({ entry }) => entry[0] === "未定の範囲");
  const combined = "探鳥散歩は日曜日に実施しますが集合場所は未定です。";
  assert.doesNotThrow(() => requireGrounding(combined, source));
  assert.doesNotThrow(() => requireGrounding("集合場所は未定ですが日曜日に実施します。", source));
  for (const draft of [
    "開催日と集合場所は未定です。",
    "集合場所は未定で開催日も未定です。",
    "未定の開催日です。",
  ]) {
    assert.throws(() => requireGrounding(draft, source), /Unsupported uncertainty/);
    assert.throws(
      () => requireGrounding(draft, { ...source, description: combined }),
      /Unsupported uncertainty/,
    );
  }
});

test("C3b screens archived C3a drafts without losing reviewed passes", () => {
  const cases = fixtures("c3a");
  const read = (file) =>
    readFileSync(new URL("../docs/phase39-c3a-" + file, import.meta.url), "utf8");
  for (const [provider, review] of Object.entries(JSON.parse(read("review.json")))) {
    const critical = review.exceptions
      .filter((e) => e.grade === "critical")
      .flatMap((e) => e.indices);
    const rejected = [];
    for (const line of read(provider + ".txt")
      .trim()
      .split("\n")) {
      if (!line.startsWith("{")) continue;
      const { index, text } = JSON.parse(line);
      if (!text) continue;
      const source = selectInput(cases[index % cases.length].input, true, true, withdrawnSentence);
      try {
        requireGrounding(text, source);
      } catch {
        rejected.push(index);
      }
    }
    assert.ok(critical.every((i) => rejected.includes(i)));
    assert.ok(review.passed.every((i) => !rejected.includes(i)));
    assert.equal(rejected.length, provider === "openai" ? 2 : 34);
  }
});

import { participantPrompt, requireParticipantCopy } from "../apps/ai-runner/pilot/cloud-draft.mjs";

test("C4 separates publication decisions from reader conditions without mutating archived inputs", () => {
  const rows = fixtures("c4");
  assert.equal(rows.length, 20);
  const entries = rows.map((r) => r.entry);
  assert.equal(
    createHash("sha256").update(JSON.stringify(entries)).digest("hex"),
    "5a9f887703216193e001eae244b63ad2e3107595854ff36d1d0dd950d34ff892",
  );
  const prior = new Set(
    [...fixtures("c3a"), ...fixtures("c3b")].map((r) => JSON.stringify(r.input)),
  );
  for (const { input, prompt } of rows) {
    assert.ok(prompt && !prior.has(JSON.stringify(input)));
    prior.add(JSON.stringify(input));
  }
  const material = (prompt) => JSON.parse(prompt.split("資料：").at(-1)).description;
  const original = fixtures("c3b")[15].source;
  assert.equal(material(participantPrompt(original)), "入館料は350円。");
  assert.match(original.description, /文言で承認/);
  assert.equal(material(rows[5].prompt), "参加には学校の承認が必要です。参加費は800円。");
  assert.equal(material(rows[6].prompt), rows[6].input.description);
  assert.equal(material(rows[2].prompt), "録音はできません");
  for (const row of [rows[4], rows[5], rows[6]])
    assert.doesNotThrow(() => requireParticipantCopy(material(row.prompt)));
  for (const p of ["openai", "opencode_go"]) {
    const log = readFileSync(new URL("../docs/phase39-c3b-" + p + ".txt", import.meta.url), "utf8");
    const blocked = log
      .trim()
      .split("\n")
      .map(JSON.parse)
      .filter((row) => {
        try {
          requireParticipantCopy(row.text);
          return false;
        } catch {
          return true;
        }
      });
    assert.deepEqual(
      blocked.map((r) => r.index),
      p === "openai" ? [15, 35] : [15, 35, 55],
    );
  }
});
