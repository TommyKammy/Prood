import { isolated } from "/dist/socket.js";
import assert from "node:assert/strict";

const model = await isolated(AbortSignal.timeout(5000));
const input = { title: "架空の青空会議のお知らせ", description: "水曜日に図書室で開催。参加者への案内を作成。",
  dueOn: null, revisionReason: null };
if (process.argv[2] === "cancel") {
  await assert.rejects(model(input, AbortSignal.timeout(300)));
} else {
  const start = Date.now();
  const summary = await model(input, AbortSignal.timeout(120000));
  assert.match(summary, /図書室/);
  assert.match(summary, /水曜/);
  console.log("synthetic draft", summary, Date.now() - start, "ms");
}
