import ts from "typescript";
import { readFileSync, writeFileSync } from "node:fs";
import { MCP_TOOL_CATALOG } from "../packages/integrations/mcp-sdk/dist/index.js";

// Inspect success DTOs at the actual serialization sites, including inline responses.
const src = "packages/integrations/mcp-sdk/src/tool-registry.ts";
const program = ts.createProgram([src], { module: ts.ModuleKind.NodeNext, target: ts.ScriptTarget.ES2022, strict: true });
const checker = program.getTypeChecker();
const root = program.getSourceFile(src);
const outputs = new Map();
function fields(type, seen = new Set()) {
  if (seen.has(type)) return "…";
  const next = new Set([...seen, type]);
  if (type.isUnion()) return [...new Set(type.types.map(t => fields(t, next)).filter(Boolean))].join(" / ");
  if (checker.isArrayType(type)) return "[" + fields(checker.getTypeArguments(type)[0], next) + "]";
  if (!(type.flags & ts.TypeFlags.Object)) return "";
  const parts = checker.getPropertiesOfType(type).map(p => {
    const nested = fields(checker.getTypeOfSymbolAtLocation(p, root), next);
    return p.name + (nested ? " " + nested : "");
  });
  parts.sort();
  return parts.length ? "{ " + parts.join(", ") + " }" : "{…}";
}
function visit(node) {
  if (!ts.isCallExpression(node) || node.expression.getText() !== "defineTool") return ts.forEachChild(node, visit);
  const obj = node.arguments[0];
  const name = obj.properties.find(p => p.name.getText() === "name").initializer.text;
  function inspect(n) {
    if (ts.isReturnStatement(n) && n.expression && ts.isCallExpression(n.expression)) {
      const call = n.expression;
      let type = checker.getTypeAtLocation(call.arguments[0]);
      if (call.expression.getText() === "unwrapWorkResult") {
        const ok = (type.isUnion() ? type.types : [type]).find(t => t.getProperty("data"));
        type = checker.getTypeOfSymbolAtLocation(ok.getProperty("data"), call);
      } else if (call.expression.getText() !== "JSON.stringify") throw Error(name);
      const shape = fields(type);
      if (!shape || outputs.has(name)) throw Error(name);
      outputs.set(name, shape);
    }
    ts.forEachChild(n, inspect);
  }
  inspect(obj.properties.find(p => p.name.getText() === "execute"));
}
visit(root);
const doc = [
  "# MCPの用途と返却項目", "",
  "scripts/mcp-outputs.mjs で生成。成功時の任意項目を含む。[] は配列、… は可変項目。更新結果が上限を超える場合は識別子等の抜粋と truncated、maxOutputBytes、originalBytes を返す。", "",
  "| ツール | 用途 | 返却項目 |", "|---|---|---|",
  ...MCP_TOOL_CATALOG.map(tool => {
    if (!outputs.has(tool.name)) throw Error(tool.name);
    return "| " + tool.name + " | " + tool.description.replaceAll("|", " / ") + " | " + outputs.get(tool.name) + " |";
  }), "",
].join("\n");
const path = "docs/mcp-outputs.md";
if (!process.argv.includes("--check")) writeFileSync(path, doc);
else if (doc !== readFileSync(path, "utf8")) throw Error("Regenerate " + path);
