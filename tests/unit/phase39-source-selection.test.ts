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
