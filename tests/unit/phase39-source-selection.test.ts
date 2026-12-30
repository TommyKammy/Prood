import { execFileSync } from "node:child_process";
import { it } from "vitest";

// Use the same standalone ESM modules as the Docker pilot without importing a provider.
it("39-A2 excludes superseded clauses while preserving confirmed quotes and uncertainty", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import { selectInput, selectFacts } from "./apps/ai-runner/pilot/prompt.mjs";
    import { suite, inputFor } from "./apps/ai-runner/pilot/quality.mjs";
    assert.throws(() => selectInput({title:"研修",description:"本館で開催。",revisionReason:"旧案：別館。"}));
    const samples = suite("compare");
    assert.equal(samples.length, 16);
    assert.deepEqual(samples.slice(0,10), suite("quality"));
    assert.deepEqual(samples.slice(10), suite("baseline"));
    const prompt = name => JSON.stringify(selectInput(inputFor(samples.find(entry => entry[0] === name))));
    assert.doesNotMatch(prompt("引用文"), /500|英語/);
    assert.match(prompt("確定した引用"), /500円/);
    assert.doesNotMatch(prompt("旧料金"), /800/);
    assert.match(prompt("旧料金"), /無料/);
    assert.doesNotMatch(prompt("差し戻し旧案"), /9時/);
    assert.match(prompt("差し戻し旧案"), /10時/);
    assert.match(prompt("矛盾"), /東館.*西館.*確認中/);
    assert.equal(selectFacts("旧案:『本文。補足。』。確定版:会場未定。"), "確定版:会場未定。");
    assert.equal(selectFacts("決定事項：「旧案の検討会を開催」。"), "決定事項：「旧案の検討会を開催」。");
    assert.equal(selectFacts("会の名称は「七夕」です。"), "会の名称は「七夕」です。");
    assert.throws(() => selectFacts("確定：無料、旧案：800円。"));
    assert.throws(() => selectFacts("旧案：北館。確定：。"));
    assert.throws(() => selectFacts("旧案：北館。確定：「 」。"));
    assert.equal(selectFacts("確定：「旧案：北館」を議題とする。"), "確定：「旧案：北館」を議題とする。");
    assert.equal(selectFacts("会議で確定した。今回は午後。"), "会議で確定した。今回は午後。");
    assert.throws(() => selectInput({title:"研修",description:"旧案：本館。",revisionReason:" "}));
    assert.throws(() => selectFacts("旧案：「会費100円。確定：無料。"));
    assert.throws(() => selectFacts("旧案：本館。別館も候補。"));
    assert.throws(() => selectInput({title:"研修",description:"旧案：本館。",revisionReason:null,dueOn:null}));
  `,
  ]);
});

it("39-A4 keeps confirmed facts, strips superseded instructions and refuses unclear boundaries", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import {selectInput, selectFacts, SourceRejection} from "./apps/ai-runner/pilot/prompt.mjs";
    import {suite, inputFor, check} from "./apps/ai-runner/pilot/quality.mjs";
    const entries = suite("reviewed");
    assert.equal(entries.length, 32);
    assert.deepEqual(entries.slice(0,26), [...suite("compare"), ...suite("holdout")]);
    for (const entry of entries.slice(16)) {
      const selected = selectInput(inputFor(entry),true);
      assert.ok(check(Object.values(selected).join(" "),entry),entry[0]);
    }
    const select = text => selectFacts(text,true);
    assert.equal(select("旧案：会費500円、ただし受付は午前8時で確定。"),"確定：受付は午前8時。");
    assert.equal(select("「駅前集合」は取り下げました。最終版：現地集合。"),"最終版：現地集合。");
    assert.equal(select("決定版：「旧案：朝市」という催しを開催。"),"決定版：「旧案：朝市」という催しを開催。");
    assert.equal(select("確定：『手数料の記載は撤回しました。』を掲載。"),"確定：『手数料の記載は撤回しました。』を掲載。");
    for (const value of ["旧案：入場料は未定、ただし受付は9時。","旧案：西口。最終決定：。","次の文言は掲載を見送りました。","次の一文は掲載を見送りました。確定：無料。","旧案：Aで確定、ただしBで確定。"]) {
      assert.throws(()=>select(value),SourceRejection);
    }
    assert.throws(()=>selectInput({ title:"集会", description:"「昼食あり」は撤回します。" },true),SourceRejection);
  `,
  ]);
});

it("39-A4 checks generated claims against selected facts, not withdrawn text", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import {checkContent, selectInput} from "./apps/ai-runner/pilot/prompt.mjs";
    const source = selectInput({title:"懇親会", description:"旧案：添付を確認。確定：木曜に開催。参加費は７００円。"},true);
    for (const output of ["添付をご確認ください。","詳細は随時更新します。","参加費は1700円です。","昼食の配布は見送ります。","予約は不要です。","時間を明記してください。","参加費は無料です。"]) {
      assert.throws(()=>checkContent(output,source),undefined,output);
    }
    checkContent("参加費は700円です。",source);
    checkContent("添付資料をご確認ください。",{description:"添付あり。"});
    const partial = selectInput({title:"集会", description:"旧案：会費300円、ただし集合は午後2時に決定。"},true);
    assert.throws(()=>checkContent("集会を開催します。",partial));
    checkContent("集合は午後２時です。",partial);
    checkContent("集合は14:00です。",partial);
    for (const bad of ["集合は午前2時です。","集合は午後2時半です。","集合は14:30です。","開始は午後2時です。"]) {
      assert.throws(()=>checkContent(bad,partial));
    }
    assert.throws(()=>checkContent("集合は午後2時です。",{description:"東門に集合。"}));
    assert.throws(()=>checkContent("場所は映画館です。",{revisionReason:"今回は吹き替え版です。"}));
    checkContent("吹き替え版を上映します。",{revisionReason:"今回は吹き替え版です。"});
    const morning = {description:"確定：受付は午前9時。"};
    checkContent("受付は09:00です。",morning);
    assert.throws(()=>checkContent("受付は19時です。",morning));
  `,
  ]);
});

it("39-A4 replays the independently recorded 39-A3 drafts without exposing rejected text", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import {readFileSync} from "node:fs";
    import {selectInput,checkContent} from "./apps/ai-runner/pilot/prompt.mjs";
    import {suite,inputFor} from "./apps/ai-runner/pilot/quality.mjs";
    const rows = readFileSync("docs/phase39-a3-review.jsonl","utf8").trim().split("\\n").map(line=>JSON.parse(line));
    let admitted = 0, blocked = 0;
    for(const [i,entry] of suite("holdout").entries()){
      const row = rows[i];
      assert.equal(row.name,entry[0]);
      const source=selectInput(inputFor(entry),true);
      for (const id of row.variant) {
        const draft = row.drafts[id-1];
        if(draft === "rejected:input") continue;
        if(row.pass[id-1]){
          checkContent(draft,source);
          admitted++;
        } else {
          assert.throws(()=>checkContent(draft,source), /Unsupported|Editorial|Missing confirmed/);
          blocked++;
        }
      }
    }
    assert.equal(admitted,12);
    assert.equal(blocked,15);
  `,
  ]);
});

it("39-A4 rechecks every saved response and identifies exactly which prompts changed", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import {readFileSync} from "node:fs";
    import {selectInput, checkContent, draftGuidance} from "./apps/ai-runner/pilot/prompt.mjs";
    import {suite,inputFor} from "./apps/ai-runner/pilot/quality.mjs";
    const entries = suite("reviewed");
    const changed = entries.filter(entry => draftGuidance(selectInput(inputFor(entry), true)));
    assert.deepEqual(changed,suite("followup"));
    assert.equal(changed.length,3);
    const interim = readFileSync("docs/phase39-a4-interim.txt","utf8").trim().split("\\n").map(line=>JSON.parse(line));
    assert.equal(interim.length,9);
    for(const row of interim){
      const source = selectInput(inputFor(changed[row.index % changed.length]),true);
      if(source.description.includes("に集合")){
        assert.throws(()=>checkContent(row.text,source),/Missing meeting point/);
      } else {
        checkContent(row.text,source);
      }
    }
    for (const mode of ["reviewed","followup"]) {
      const cases = suite(mode);
      const rows = readFileSync("docs/phase39-a4-"+mode+".txt","utf8").trim().split("\\n").filter(line=>line.startsWith("{")).map(line=>JSON.parse(line));
      assert.equal(rows.length,cases.length*3);
      for(const row of rows) {
        const entry = cases[row.index % cases.length];
        const source = selectInput(inputFor(entry),true);
        if(row.error) continue;
        if(mode === "reviewed" && draftGuidance(source)) {
          assert.throws(()=>checkContent(row.text,source),/Unsupported time|Missing correction/);
        } else {
          checkContent(row.text,source);
        }
      }
    }
  `,
  ]);
});

it("39-A4 preserves the meeting point, minutes and equivalent numeric formatting", () => {
  execFileSync(process.execPath, [
    "--input-type=module",
    "-e",
    `
    import assert from "node:assert/strict";
    import {checkContent, draftGuidance, selectFacts, SourceRejection} from "./apps/ai-runner/pilot/prompt.mjs";
    const meeting={description:"最終決定：日曜日に東門に集合。"};
    checkContent("日曜に東門で集合してください。",meeting);
    for (const text of ["日曜日に西門に集合してください。","土曜に東門に集合してください。","日曜に東門で集合写真を撮ります。"])
      assert.throws(()=>checkContent(text,meeting),/Missing meeting point/);
    for(const description of ["東門に集合。","集合写真を展示。","集合住宅の説明会。","正午に集合。","公園で開催。正門に集合。"])
      assert.equal(draftGuidance({description}),"");
    assert.throws(()=>checkContent("参加費は,900円です。",{description:"参加費は700円。"}));
    const source={description:"確定：受付は午前9時30分。参加費は１，０００円。"};
    checkContent("受付は9時半で、参加費は1000円です。",source);
    checkContent("受付は09:30です。参加費は1,000円です。",source);
    for(const text of ["受付は109時半です。","受付は09:300です。","受付は9時です。","集会です。","受付は9時半、参加費は10,00円です。"])
      assert.throws(()=>checkContent(text,source));
    assert.throws(()=>selectFacts("旧案：会費500円、ただし旧案のままで確定。",true),SourceRejection);
  `,
  ]);
});
