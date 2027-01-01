import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import ts from "typescript";

import { classifyOrigins, eventBinding, origin } from "./audit-origins.mjs";
const origins = [];
const entries = new Map();
const expressions = new Map();

function unwrap(expr) {
  while (ts.isAsExpression(expr) || ts.isParenthesizedExpression(expr) || ts.isSatisfiesExpression(expr)) {
    expr = expr.expression;
  }
  return expr;
}

function collect(file, path, checker) {
  // Resolve only names used by an event helper. Binding by declaration keeps
  // unrelated helpers with the same spelling in different scopes separate.
  const identifiers = new Map();
  function indexNames(node) {
    if (ts.isIdentifier(node)) {
      if (!identifiers.has(node.text)) identifiers.set(node.text, []);
      identifiers.get(node.text).push(node);
    }
    ts.forEachChild(node, indexNames);
  }
  indexNames(file);

  function declaration(id) {
    const symbol = ts.isShorthandPropertyAssignment(id.parent)
      ? checker.getShorthandAssignmentValueSymbol(id.parent)
      : checker.getSymbolAtLocation(id);
    return symbol?.valueDeclaration;
  }

  function* callSites(helper) {
    for (const ref of identifiers.get(helper.name.text) ?? []) {
      if (ref === helper.name || declaration(ref) !== helper) continue;
      const parent = ref.parent;
      if (ts.isCallExpression(parent) && parent.expression === ref) {
        yield parent;
      } else if (ts.isVariableDeclaration(parent) && parent.initializer === ref &&
                 ts.isIdentifier(parent.name) && (parent.parent.flags & ts.NodeFlags.Const)) {
        yield* callSites(parent);
      } else {
        // Passing a helper as a callback or exporting it via an object hides
        // its arguments. Require an explicit finite map instead.
        unresolved(ref);
      }
    }
  }

  function unresolved(expr) {
    const { line } = file.getLineAndCharacterOfPosition(expr.getStart());
    throw new Error(path + ":" + (line + 1) + " cannot enumerate audit event: " + expr.getText() +
      ". Use literal arguments or a finite *_EVENT_MAP.");
  }

  function add(value, expr) {
    // Keep the concrete-name grammar aligned with the outbox marker test.
    if (expr && !/^[a-zA-Z][\w.-]*$/.test(value)) unresolved(expr);
    if (expr) origins.push({ event: value, ...origin(expr, file) });
    const files = entries.get(value) ?? new Set();
    files.add(path);
    entries.set(value, files);
  }

  // Resolve named local helpers from their actual arguments, including options
  // objects. Never treat an unbounded input as an already tested event name.
  function parameterValues(expr) {
    const property = ts.isPropertyAccessExpression(expr) ? expr.name.text : undefined;
    const base = property ? expr.expression : expr;
    if (!ts.isIdentifier(base)) return;
    const param = declaration(base);
    if (!param || !ts.isParameter(param)) return;
    const fn = param.parent;
    if (!ts.isFunctionDeclaration(fn) || !fn.name) unresolved(expr);
    const index = fn.parameters.indexOf(param);
    const values = [];
    for (const site of callSites(fn)) {
      const arg = site.arguments[index];
      if (!arg || site.arguments.slice(0, index + 1).some(ts.isSpreadElement)) unresolved(site);
      if (!property) {
        values.push(...literalValues(arg));
        continue;
      }
      const obj = unwrap(arg);
      if (!ts.isObjectLiteralExpression(obj)) unresolved(obj);
      for (const field of obj.properties) {
        if (!ts.isPropertyAssignment(field) || ts.isComputedPropertyName(field.name)) unresolved(field);
        if (field.name.text === property) values.push(...literalValues(field.initializer));
      }
    }
    return values;
  }

  function literalValues(node) {
    const expr = unwrap(node);
    if (ts.isStringLiteralLike(expr)) return [expr.text];
    if (ts.isConditionalExpression(expr)) return [...literalValues(expr.whenTrue), ...literalValues(expr.whenFalse)];
    return unresolved(expr);
  }

  // A finite map describes possible names, not proof that every branch ran.
  // Resolve the local binding at each use, never a same-named declaration elsewhere.
  function describeExpression(expr) {
    const ref = ts.isElementAccessExpression(expr) ? expr.expression : expr;
    if (ts.isCallExpression(expr) && path === "packages/features/task-timeline/browser/index.ts" &&
        expr.getText() === 'key.slice("eventType.".length)') return "表示辞書のキー";
    if (ts.isElementAccessExpression(expr) && !ts.isIdentifier(ref)) return "要確認";
    if (!ts.isIdentifier(ref)) return "値の受け渡し";
    const binding = eventBinding(expr, declaration, unwrap, literalValues, unresolved, path);
    if (binding) {
      for (const event of binding.names) origins.push({ event, ...origin(expr, file) });
      return binding.label;
    }
    return ref.text === "eventType" ? "値の受け渡し" : "要確認";
  }

  function record(node) {
    const expr = unwrap(node);
    if (ts.isConditionalExpression(expr)) {
      record(expr.whenTrue);
      record(expr.whenFalse);
      return;
    }
    if (ts.isStringLiteralLike(expr)) {
      add(expr.text, expr);
      return;
    }
    let values;
    if (ts.isTemplateExpression(expr) && expr.templateSpans.length === 1) {
      const span = expr.templateSpans[0];
      values = parameterValues(span.expression)?.map(v => expr.head.text + v + span.literal.text);
    } else if (ts.isBinaryExpression(expr) && expr.operatorToken.kind === ts.SyntaxKind.PlusToken &&
               ts.isStringLiteralLike(expr.right)) {
      values = parameterValues(expr.left)?.map(v => v + expr.right.text);
    } else if (ts.isIdentifier(expr)) {
      values = parameterValues(expr);
    }
    if (values) {
      if (!values.length) unresolved(expr);
      for (const name of values) add(name, expr);
      return;
    }
    // Relays do not introduce a new name. Keep their source in the inventory.
    const text = node.getText().replace(/\s+/g, " ");
    if (!(ts.isIdentifier(expr) && (expr.text === "eventType" || expr.text.endsWith("_EVENT_TYPE"))) &&
        !(ts.isElementAccessExpression(expr) && expr.expression.getText().endsWith("_EVENT_MAP")) &&
        !(ts.isPropertyAccessExpression(expr) && ["eventType", "event_type"].includes(expr.name.text)) &&
        text !== 'key.slice("eventType.".length)') unresolved(expr);
    const key = "式 " + text.replaceAll("|", "&#124;").replaceAll("`", "ˋ");
    add(key);
    origins.push({ event: key, ...origin(expr, file) });
    const sources = expressions.get(key) ?? new Map();
    const descriptions = sources.get(path) ?? new Set();
    descriptions.add(describeExpression(expr));
    sources.set(path, descriptions);
    expressions.set(key, sources);
  }

  function visit(n) {
    if (ts.isPropertyAssignment(n) || ts.isShorthandPropertyAssignment(n)) {
      const key = ts.isComputedPropertyName(n.name) ? unwrap(n.name.expression) : n.name;
      if ((ts.isStringLiteralLike(key) || ts.isIdentifier(n.name)) && key.text === "eventType") {
        record(ts.isPropertyAssignment(n) ? n.initializer : n.name);
      }
    }
    if (ts.isVariableDeclaration(n) && n.initializer && ts.isIdentifier(n.name)) {
      if (n.name.text.endsWith("_EVENT_TYPE") || n.name.text === "eventType") record(n.initializer);
      if (n.name.text.endsWith("_EVENT_MAP")) {
        const map = unwrap(n.initializer);
        if (!ts.isObjectLiteralExpression(map)) unresolved(map);
        for (const prop of map.properties) {
          if (!ts.isPropertyAssignment(prop)) unresolved(prop);
          for (const value of literalValues(prop.initializer)) add(value, prop.initializer);
        }
      }
    }
    ts.forEachChild(n, visit);
  }
  visit(file);
}

const sources = [];
function scan(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", "build", "coverage", ".git"].includes(entry.name)) scan(path);
      continue;
    }
    if (!path.endsWith(".ts") || /\.(test|spec|d)\.ts$/.test(path)) continue;
    const source = readFileSync(path, "utf8");
    if (!/eventType|_EVENT_TYPE|_EVENT_MAP/.test(source)) continue;
    sources.push(path);
  }
}
scan("apps");
scan("packages");
// Local binding only. Do not load dependencies, ambient declarations, or emit code.
const program = ts.createProgram(sources, {
  noLib: true, noResolve: true, types: [], moduleDetection: ts.ModuleDetectionKind.Force,
  target: ts.ScriptTarget.Latest,
});
const checker = program.getTypeChecker();
for (const path of sources) collect(program.getSourceFile(path), path, checker);

function sourceLink(key, path) {
  const link = `[${path.split("/").pop()}](../${path})`;
  const descriptions = expressions.get(key)?.get(path);
  return descriptions ? link + "（" + [...descriptions].sort().join("；") + "）" : link;
}

const classified = classifyOrigins(origins);
const labels = { audit: "監査", realtime: "リアルタイム", display: "表示", delivery: "配送",
  declaration: "定義のみ", expression: "式", unclassified: "要確認" };
const purposes = new Map(classified.map(row => [row.event, labels[row.purpose]]));
const output = [
  "# イベント種別と参照元", "",
  "scripts/audit-inventory.mjs で生成。eventType を持つオブジェクトを広く収集し、転送処理やリアルタイム専用も含める。動的な種別は呼出引数と対応表から展開し、中継や定数参照は式として併記する。全種別に共通の保存規則を適用する。自動化結果とルール操作は記録処理に到達する候補に絞る。監査はOutboxへの記録経路を優先した分類であり、全操作の試験合格を意味しない。", "",
  "| 種別または式 | 用途 | 定義・参照 |", "|---|---|---|",
  ...[...entries.keys()].sort().map(key =>
    `| \`${key}\` | ${purposes.get(key)} | ${[...entries.get(key)].sort().map(p => sourceLink(key, p)).join(" ")} |`), ""
].join("\n");
const path = "docs/audit-inventory.md";
if (process.argv.includes("--origins")) {
  console.log(JSON.stringify(classified));
} else if (process.argv.includes("--check")) {
  const saved = readFileSync(path, "utf8");
  if (output !== saved) {
    const rows = new Set(saved.split("\n"));
    const changes = output.split("\n").filter(line => line.startsWith("| `") && !rows.has(line));
    for (const line of changes) console.error("Missing or changed audit entry:", line.split(" | ")[0]);
    throw new Error("Audit inventory is stale. Run node scripts/audit-inventory.mjs");
  }
} else writeFileSync(path, output);
