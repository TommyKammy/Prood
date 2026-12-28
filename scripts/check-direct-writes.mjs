import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const dbWrite = /^(insertInto|updateTable|deleteFrom|replaceInto|mergeInto|createTable|dropTable|alterTable)$/;
const fileWrite = /^(writeFile|appendFile|createWriteStream|unlink|rename|rm|rmdir|copyFile|truncate|mkdir|cp)(Sync)?$/;
const statement = /(?:^|;|\)\s*)\s*(insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update|delete\s+from|truncate(?:\s+table)?|(?:create|alter|drop)\s+table)\s+["`]?([\w.$]+)/i;

// Keep composition roots reviewable at the imported-symbol level. Type-only
// references carry no runtime access to the store.
function entryAccess(node) {
  const declaration = ts.isImportDeclaration(node) || ts.isExportDeclaration(node);
  const call = ts.isCallExpression(node) &&
    (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
      (ts.isIdentifier(node.expression) && node.expression.text === "require"));
  const assignment = ts.isImportEqualsDeclaration(node) &&
    !node.isTypeOnly && ts.isExternalModuleReference(node.moduleReference);
  const spec = assignment ? node.moduleReference.expression :
    declaration ? node.moduleSpecifier : call ? node.arguments[0] : undefined;
  if (!spec || !ts.isStringLiteralLike(spec)) return [];
  const id = spec.text;
  if (!/^(?:(?:node:)?(?:fs|sqlite)|pg|mysql2|postgres|better-sqlite3|kysely|@aws-sdk\/client-s3|@prood\/(?:persistence-[\w-]+|integration-storage))(?:\/|$)/.test(id) &&
      !/(^|\/)(persistence|integrations\/storage)\//.test(id)) return [];
  if (call || assignment) return [id + ":*"];
  const clause = node.importClause ?? node.exportClause;
  if (node.isTypeOnly || clause?.isTypeOnly) return [];
  const bindings = clause?.namedBindings ?? clause;
  if (!bindings?.elements) return [id + ":*"];
  const names = bindings.elements.filter(item => !item.isTypeOnly)
    .map(item => (item.propertyName ?? item.name).text);
  if (clause.name) names.push("default");
  if (!bindings.elements.length) names.push("*");
  return names.map(name => id + ":" + name);
}

export function writeSites(path, source) {
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const sites = [];
  const importsFs = /["'](?:node:)?fs(?:\/promises)?["']/.test(source);
  const aliases = new Map();
  for (const node of file.statements) {
    if (!ts.isImportDeclaration(node) || !/^(node:)?fs(\/promises)?$/.test(node.moduleSpecifier.text)) continue;
    const names = node.importClause?.namedBindings;
    if (names && ts.isNamedImports(names)) {
      for (const item of names.elements) aliases.set(item.name.text, (item.propertyName ?? item.name).text);
    }
  }
  function record(node, operation) {
    // Distinguish moves between named functions even if table and count stay equal.
    const owners = [];
    for (let parent = node.parent; parent; parent = parent.parent) {
      if (!ts.isFunctionLike(parent)) continue;
      const name = parent.name ?? parent.parent?.name;
      if (name && (ts.isIdentifier(name) || ts.isStringLiteral(name))) owners.unshift(name.text);
    }
    const owner = owners.join(".") || "<module>";
    sites.push({ operation, owner, line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1 });
  }
  const entry = /^(apps\/|packages\/(features|integrations\/mcp-sdk)\/)/.test(path);
  function visit(node) {
    if (entry) {
      for (const access of entryAccess(node)) record(node, "import:" + access);
    }
    if (ts.isCallExpression(node)) {
      const fn = node.expression;
      const name = ts.isPropertyAccessExpression(fn) ? fn.name.text :
        ts.isElementAccessExpression(fn) ? fn.argumentExpression.text :
        ts.isIdentifier(fn) ? aliases.get(fn.text) ?? fn.text : "";
      if (dbWrite.test(name)) record(node, name + ":" + (node.arguments[0]?.text ?? "*"));
      if (importsFs && (fileWrite.test(name) || (/^open(Sync)?$/.test(name) && /[wa+]/.test(node.arguments[1]?.text ?? "")))) record(node, "fs:" + name);
      if (/^(put|delete|deleteMany|putObject|deleteObject)$/.test(name) &&
          /storage|bucket\b|blobStore|objectStore/i.test(fn.getText())) record(node, "object:" + name);
    }
    if (ts.isPropertyAssignment(node) && node.name.getText() === "method" &&
        ["PUT", "DELETE"].includes(node.initializer.text) && path.includes("/storage/")) {
      record(node, "object:" + node.initializer.text);
    }
    if (ts.isStringLiteralLike(node) || ts.isTemplateExpression(node)) {
      const sql = ts.isTemplateExpression(node) ? node.head.text : node.text;
      const match = statement.exec(sql);
      if (match && /^update$/i.test(match[1]) && !/\bset\s+[^=]+=/i.test(node.getText()) &&
          !ts.isTaggedTemplateExpression(node.parent) && !ts.isCallExpression(node.parent)) return;
      if (match && /^insert/i.test(match[1]) && !/\b(values|select|default)\b|\(/i.test(node.getText()) &&
          !ts.isTaggedTemplateExpression(node.parent) && !ts.isCallExpression(node.parent)) return;
      if (match) record(node, "sql:" + match[1].toUpperCase().replace(/\s+/g, " ") + ":" + match[2]);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return sites;
}

function scan(dir, inventory) {
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a,b) => a.name.localeCompare(b.name, "en"))) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory()) {
      if (!["node_modules", "dist", "build", "coverage", ".git"].includes(entry.name)) scan(path, inventory);
    } else if (/\.[cm]?[jt]sx?$/.test(path) && !path.endsWith(".d.ts")) {
      const sites = writeSites(path, readFileSync(path, "utf8"));
      if (sites.length) {
        const counts = {};
        for (const { operation, owner } of sites) {
          const key = owner + " " + operation;
          counts[key] = (counts[key] ?? 0) + 1;
        }
        inventory[path] = Object.keys(counts).sort().map(op => counts[op] + " " + op);
      }
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const inventory = {};
  for (const dir of ["apps", "packages", "scripts"]) scan(dir, inventory);
  if (process.argv.includes("--list")) {
    console.log(JSON.stringify(inventory, null, 2));
  } else {
    const allowed = JSON.parse(readFileSync("scripts/direct-writes.json", "utf8"));
    for (const path of new Set([...Object.keys(inventory), ...Object.keys(allowed)])) {
      if (JSON.stringify(inventory[path]) !== JSON.stringify(allowed[path])) {
        console.error("Direct write inventory changed:", path, "Review with node scripts/check-direct-writes.mjs --list");
        process.exitCode = 1;
      }
    }
  }
}
