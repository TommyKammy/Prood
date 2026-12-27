import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

const entries = new Map();
function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", "build", "coverage", ".git"].includes(entry.name)) scan(path);
      continue;
    }
    if (!path.endsWith(".ts") || /\.(test|spec|d)\.ts$/.test(path)) continue;
    const source = readFileSync(path, "utf8");
    if (!source.includes("eventType")) continue;
    const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
    function visit(n) {
      if ((ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) &&
          n.name.text === "eventType") {
        const expr = ts.isPropertyAssignment(n) ? n.initializer : n.name;
        const value = ts.isStringLiteralLike(expr) ? expr.text :
          "式 " + expr.getText().replace(/\s+/g, " ").replaceAll("|", "&#124;").replaceAll("`", "ˋ");
        const files = entries.get(value) ?? new Set();
        files.add(path);
        entries.set(value, files);
      }
      ts.forEachChild(n, visit);
    }
    visit(file);
  }
}
scan("apps");
scan("packages");
const output = [
  "# イベント種別と参照元", "",
  "scripts/audit-inventory.mjs で生成。eventType を持つオブジェクトを広く収集し、転送処理やリアルタイム専用も含める。式は実行時に複数種別になり得る。全種別に共通の保存規則を適用する。", "",
  "| 種別または式 | 定義・参照 |", "|---|---|",
  ...[...entries.keys()].sort().map(key =>
    `| \`${key}\` | ${[...entries.get(key)].sort().map(p => `[${p.split("/").pop()}](../${p})`).join(" ")} |`), ""
].join("\n");
const path = "docs/audit-inventory.md";
if (process.argv.includes("--check")) {
  if (output !== readFileSync(path, "utf8")) throw Error("Run node scripts/audit-inventory.mjs");
} else writeFileSync(path, output);
