import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { MCP_TOOL_CATALOG } from "@prood/integration-mcp-sdk";

const root = resolve(import.meta.dirname, "../..");
const read = (path: string) => readFileSync(resolve(root, path), "utf8");
const profile = read("docs/project-profile.md");
const server = "apps/server/src";
const entry = read(server + "/index.ts");

it("lists every CLI subcommand in the project profile", () => {
  const commands = new Set<string>();
  const groups = [...entry.matchAll(/process\.argv\[2\]\s*===\s*"([^"]+)"/g)].map(m => m[1]!);
  expect(groups.length).toBeGreaterThan(0);
  for (const group of groups) {
    const cli = group[0]!.toUpperCase() + group.slice(1);
    const body = entry.split("function run" + cli + "Cli(")[1]?.split(/^}/m)[0];
    if (!body) throw new Error("Unknown CLI entry: " + group);
    const matches = body.matchAll(/(?:commandArgs\[0\]|parsed\.command)\s*[!=]==\s*"([^"]+)"/g);
    for (const match of matches) commands.add(group + " " + match[1]);
    expect([...commands].some(name => name.startsWith(group + " "))).toBe(true);
  }
  const section = profile.split("#### CLI")[1]!.split("####")[0]!;
  const rows = [...section.matchAll(/^\| `([^`]+)` \|/gm)].map(m => m[1]);
  expect(rows.sort()).toEqual([...commands].sort());
});

function paths(node: ts.Node): string[] {
  if (ts.isStringLiteralLike(node)) return [node.text];
  if (ts.isArrayLiteralExpression(node)) return node.elements.flatMap(paths);
  if (ts.isAsExpression(node)) return paths(node.expression);
  if (ts.isTemplateExpression(node) && node.templateSpans.length === 1) {
    const span = node.templateSpans[0]!;
    const loop = ts.findAncestor(node, ts.isForOfStatement);
    if (loop && ts.isVariableDeclarationList(loop.initializer) &&
        loop.initializer.declarations[0]?.name.getText() === span.expression.getText()) {
      return paths(loop.expression).map(value => node.head.text + value + span.literal.text);
    }
  }
  throw new Error("Review dynamic route: " + node.getText());
}

// Record registrations, including multi-method routes and the static asset loops.
// Named middleware is visible here. Authentication inside handlers needs review.
function registrations(file: string): string[] {
  const source = ts.createSourceFile(file, read(server + "/" + file), ts.ScriptTarget.Latest, true);
  const rows: string[] = [];
  function visit(node: ts.Node) {
    if (file === "index.ts" && ts.isPropertyAssignment(node) && node.name.getText() === "route") {
      rows.push("GET " + paths(node.initializer).join(","));
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const receiver = node.expression.expression.getText();
      const method = node.expression.name.text;
      if (["app", "api", "rootApp"].includes(receiver) &&
          /^(get|post|put|patch|delete|all|on|options|head|use|route)$/.test(method)) {
        const args = [...node.arguments];
        const verbs = method === "on" ? paths(args.shift()!) : [method.toUpperCase()];
        const path = args.shift()!;
        if (receiver === "rootApp" && path.getText() === "route") return;
        const middleware = args.filter(ts.isIdentifier).map(arg => arg.text);
        for (const url of paths(path)) {
          rows.push([verbs.join(","), url, ...middleware].join(" "));
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return rows.sort();
}

it("tracks HTTP, SSE, webhook, MCP and worker registrations in the profile appendix", async () => {
  const routes = readdirSync(resolve(root, server, "routes")).filter(f => f.endsWith(".ts")).sort();
  const lines = ["# 入口台帳の登録一覧", "", "[認証方式と業務処理](project-profile.md#entry-points)を参照。HTTP行はメソッド、パス、登録時の識別子を示します。ハンドラー内部の認証・認可は別途レビューします。"];
  function section(title: string, rows: string[]) {
    expect(rows.length, title).toBeGreaterThan(0);
    lines.push("", "## " + title, "", "```text", ...rows, "```");
  }
  for (const file of ["index.ts", "app.ts", ...routes.map(f => "routes/" + f)]) {
    section(file, registrations(file));
  }
  section("MCP", MCP_TOOL_CATALOG.map(t => [t.name, ...t.requiredScopes].join(" ")).sort());
  const worker = read("apps/worker/src/worker.ts");
  section("Worker", [...worker.matchAll(/runPhase\(\s*"([^"]+)"/g)].map(m => m[1]!).sort());
  await expect(lines.join("\n") + "\n").toMatchFileSnapshot("../../docs/entry-points.md");
});
