import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import ts from "typescript";

const rows = [];
// Registration syntax alone cannot tell whether a version is required downstream.
const classes = new Map([
  ["照合", "既存更新"], ["条件付", "既存更新"], ["任意", "既存更新"],
  ["未指定", "既存更新"], ["部分", "既存更新"],
  ["追記", "新規・追記"], ["状態", "状態遷移"], ["再評価", "自動処理"], ["出力", "更新対象外"],
]);
const reviews = new Map();
const counts = new Map([...classes.keys()].map(key => [key, 0]));
for (const { check, condition, routes } of JSON.parse(readFileSync("scripts/mutation-review.json", "utf8"))) {
  if (!classes.has(check) || typeof condition !== "string" || !condition.trim() ||
      /[|\r\n]/.test(condition) || !Array.isArray(routes) || !routes.length) {
    throw Error("Invalid mutation review: " + check + " " + condition);
  }
  for (const route of routes) {
    if (reviews.has(route)) throw Error("Duplicate mutation review: " + route);
    reviews.set(route, { check, condition });
  }
}
function paths(arg) {
  if (ts.isStringLiteralLike(arg)) return [arg.text];
  if (ts.isTemplateExpression(arg) && arg.templateSpans.length === 1) {
    const span = arg.templateSpans[0];
    for (let parent = arg.parent; parent; parent = parent.parent) {
      if (!ts.isForOfStatement(parent)) continue;
      const binding = parent.initializer;
      if (!ts.isVariableDeclarationList(binding) ||
          binding.declarations[0].name.getText() !== span.expression.getText()) continue;
      const list = ts.isAsExpression(parent.expression) ? parent.expression.expression : parent.expression;
      if (ts.isArrayLiteralExpression(list) && list.elements.every(ts.isStringLiteral)) {
        return list.elements.map(item => arg.head.text + item.text + span.literal.text);
      }
    }
  }
  throw Error("Unsupported mutation route: " + arg.getText());
}

const policies = new Map();
for (const [policy, routes] of Object.entries(JSON.parse(readFileSync("scripts/mutation-policies.json", "utf8")))) {
  for (const route of routes) {
    if (policies.has(route)) throw Error("Duplicate policy: " + route);
    policies.set(route, policy);
  }
}

function scan(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const call = node.expression.getText();
      const args = node.arguments;
      const code = node.getText();
      const add = (kind, name) => {
        if (!name) throw Error("Unknown route in " + file);
        const route = kind + " " + name;
        const policy = policies.get(route);
        if (!policy) throw Error("Missing mutation policy: " + route);
        policies.delete(route);
        const review = reviews.get(route);
        if (!review) throw Error("Missing mutation review: " + route);
        reviews.delete(route);
        const { check, condition } = review;
        counts.set(check, counts.get(check) + 1);
        const version = /\b(?:expected(?:Task|Field)?Versions?|expectedUpdatedAt|expectedRevision|revision|version)\b/i.test(code);
        const key = /readSubmissionKey|idempotency-?Key|submissionId|requestKey/i.test(code);
        rows.push(`| ${kind} | [\`${name}\`](../${file}) | ${version ? "○" : "—"} | ${key ? "○" : "—"} | ${policy} | ${classes.get(check)} | ${check} | ${condition} |`);
      };
      if (/^(?:app|api)\.(post|put|patch|delete|on)$/.test(call)) {
        const multi = call.endsWith(".on");
        const methods = multi ? args[0].getText().match(/POST|PUT|PATCH|DELETE/g) ?? [] : [call.slice(4).toUpperCase()];
        for (const method of methods) {
          for (const path of paths(args[multi ? 1 : 0])) add(method, path);
        }
      }
      if (call === "defineTool" && /readOnlyHint:\s*false/.test(code)) {
        add("MCP", code.match(/name:\s*"([^"]+)"/)?.[1]);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
}
const dir = "apps/server/src/routes";
for (const name of readdirSync(dir).sort()) if (name.endsWith(".ts")) scan(dir + "/" + name);
scan("packages/integrations/mcp-sdk/src/tool-registry.ts");
if (policies.size) throw Error("Unmatched policies: " + [...policies.keys()].join(", "));
if (reviews.size) throw Error("Unmatched mutation reviews: " + [...reviews.keys()].join(", "));
const path = "docs/mutation-inventory.md";
const report = [
  "# 更新入口一覧", "",
  "HTTP の変更メソッドと readOnlyHint が false の MCP ツールを列挙。○ は登録箇所の文字列に版・再送キーの識別子があることを示す。— でも共通ハンドラーで検査する場合がある。必須性や再送の保証はこの表だけでは判定できない。", "",
  "後半3列は [#143 の分類基準と調査結果](issue143-entry-review.md) に沿った静的レビュー。件数は入口単位で集計する。", "",
  [...counts].map(([key, count]) => key + " " + count + "件").join("、") + "。", "",
  "| 種別 | 入口 | 版の識別子 | 再送キー | 従来の確認観点 | 分類 | 判定 | 版の対象・操作条件 |", "|---|---|---|---|---|---|---|---|", ...rows.sort(), ""
].join("\n");
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== report) throw Error("Run node scripts/mutation-inventory.mjs");
} else writeFileSync(path, report);
