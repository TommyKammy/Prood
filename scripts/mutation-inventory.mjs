import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import ts from "typescript";

const rows = [];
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

function scan(file) {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isCallExpression(node)) {
      const call = node.expression.getText();
      const args = node.arguments;
      const code = node.getText();
      const add = (kind, name) => {
        if (!name) throw Error("Unknown route in " + file);
        const version = /expectedVersion|expectedUpdatedAt|expectedRevision|revision|\bversion\b/i.test(code);
        const key = /idempotencyKey|submissionId|requestKey/i.test(code);
        rows.push(`| ${kind} | [\`${name}\`](../${file}) | ${version ? "○" : "—"} | ${key ? "○" : "—"} |`);
      };
      if (/^app\.(post|put|patch|delete|on)$/.test(call)) {
        const multi = call === "app.on";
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
const path = "docs/mutation-inventory.md";
const report = [
  "# 更新入口一覧", "",
  "HTTP の変更メソッドと readOnlyHint が false の MCP ツールを列挙。○ は登録コードに版・再送キー関連の識別子あり。— は委譲先を含め個別確認が必要。必須性や再送の保証はこの表だけでは判定できない。", "",
  "| 種別 | 入口 | 版 | 再送キー |", "|---|---|---|---|", ...rows.sort(), ""
].join("\n");
if (process.argv.includes("--check")) {
  if (readFileSync(path, "utf8") !== report) throw Error("Run node scripts/mutation-inventory.mjs");
} else writeFileSync(path, report);
