// Read-only source inventory. A candidate is neither a unique policy nor proof of test coverage.
import { readFileSync, globSync } from "node:fs";
import ts from "typescript";

const sites = [];
const files = globSync(["apps/**/src/**/*.ts", "packages/**/src/**/*.ts"], {
  exclude: ["apps/web/**", "**/node_modules/**", "**/dist/**", "**/vendor/**", "**/*.d.ts", "**/*.test.ts"],
}).sort();
const isJob = /^(apps\/worker\/src\/|packages\/.*\/src\/(?:.*\/)?(?:maintenance|retention|ai-workers|schedules?|.*-cli)\.ts$)/;
const cli = /^(?:run\w*Cli|auditedCommand|operatorId|parseCliArgs|resolveCli\w+)$/;
const auth = /^(?:can[A-Z]\w*|(?:evaluate|resolve)\w*Authz\w*|require(?:Auth|Admin|Permission|Membership)\w*|authorize\w*|activeOperator|load\w*(?:Readable|Writable)Project)$/;
const audit = /^(?:append\w*Outbox\w*|auditDenial|audit|audited|auditedCommand|(?:write|record|append)\w*Audit\w*)$/;
function name(node) {
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return node.argumentExpression.text;
  return "";
}
function usesAuthority(node) {
  if (ts.isIdentifier(node)) return /^(allowed|role|isAdmin|isInstanceAdmin|requesterUserId|approverUserId|workspaceRole|permission)$/.test(node.text);
  return ts.forEachChild(node, usesAuthority) || false;
}
function exit(statement) {
  if (ts.isBlock(statement)) return statement.statements.some(exit);
  return ts.isReturnStatement(statement) || ts.isThrowStatement(statement) ||
    ts.isContinueStatement(statement) || ts.isBreakStatement(statement);
}
for (const path of files) {
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest, true);
  if (source.parseDiagnostics.length) throw new Error("Cannot parse " + path);
  function visit(node, owner, job) {
    if (ts.isFunctionLike(node)) {
      const label = node.name?.getText(source) ??
        (ts.isVariableDeclaration(node.parent) ? node.parent.name.getText(source) : undefined);
      if (label) {
        owner = label;
        job ||= cli.test(label);
      }
    }
    function add(category, kind) {
      const pos = source.getLineAndCharacterOfPosition(node.getStart(source));
      sites.push({ category, path, line: pos.line + 1, column: pos.character + 1, owner, kind });
    }
    if (ts.isCallExpression(node)) {
      const callee = name(node.expression);
      const receiver = ts.isPropertyAccessExpression(node.expression) || ts.isElementAccessExpression(node.expression)
        ? name(node.expression.expression) : "";
      if (auth.test(callee) || (callee === "evaluate" && /evaluator/i.test(receiver))) add("authorization", callee);
      if (audit.test(callee) || (/^(append|write|record|insert)$/.test(callee) && /outbox|audit/i.test(receiver)) ||
          (callee === "insertInto" && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0]) &&
            /^(outbox_events|\w+_audit)$/.test(node.arguments[0].text))) add("audit", callee);
    }
    if (ts.isIfStatement(node)) {
      if (job && (exit(node.thenStatement) || (node.elseStatement && exit(node.elseStatement)))) add("stop", "if");
      if (usesAuthority(node.expression))
        add("authorization", "if");
    }
    ts.forEachChild(node, child => visit(child, owner, job));
  }
  visit(source, "<module>", isJob.test(path));
}
if (!files.length) throw new Error("No source files. Run from the repository root.");
const counts = Object.fromEntries(["authorization", "audit", "stop"].map(key =>
  [key, sites.filter(site => site.category === key).length]));
console.log(JSON.stringify({ files: files.length, counts, ...(process.argv.includes("--json") ? { sites } : {}) }, null, 2));
