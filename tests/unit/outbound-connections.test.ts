import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");

function rejectsRedirects(init?: ts.Expression): boolean {
  if (!init || !ts.isObjectLiteralExpression(init)) return false;
  // A later spread or computed key could override an earlier policy.
  for (const prop of [...init.properties].reverse()) {
    if (ts.isSpreadAssignment(prop) || ts.isComputedPropertyName(prop.name)) return false;
    if (prop.name.getText().replace(/["']/g, "") === "redirect") {
      return ts.isPropertyAssignment(prop) && ts.isStringLiteral(prop.initializer)
        && prop.initializer.text === "error";
    }
  }
  return false;
}

function countCalls(text: string, file?: string): number {
  if (!/fetch|request|https?\s*\./i.test(text)) return 0;
  const source = ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest, true);
  let count = 0;
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      if (ts.isIdentifier(name) && /^(fetch|fetchImpl|fetchFn|customFetch)$/.test(name.text)) {
        if (file && !rejectsRedirects(node.arguments[1])) {
          const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
          throw new Error(`${file}:${line} requires explicit redirect rejection`);
        }
        count++;
      } else if (ts.isPropertyAccessExpression(callee) &&
          /^(http|https|mod)$/.test(callee.expression.getText()) &&
          /^(request|get)$/.test(callee.name.text)) {
        const llm = file === "packages/integrations/llm/src/index.ts" &&
          callee.getText() === "mod.request" && node.arguments[0]?.getText() === "requestOptions";
        const notice = file === "apps/worker/src/task-notification-transport.ts" &&
          callee.getText() === "https.request" && node.arguments[0]?.getText().includes('path: "/.well-known/prood/task-events"');
        if (file && !llm && !notice) {
          throw new Error(`${file}: unreviewed Node HTTP transport`);
        }
        count++;
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return count;
}

function* sources(dir: string): Generator<string> {
  for (const entry of readdirSync(resolve(root, dir), { withFileTypes: true })) {
    const path = dir + "/" + entry.name;
    if (entry.isDirectory()) {
      if (!["dist", "node_modules", "vendor", "browser"].includes(entry.name)) {
        yield* sources(path);
      }
    } else if (entry.isFile() && /\.[cm]?ts$/.test(path) && !path.endsWith(".d.ts")) {
      yield path;
    }
  }
}

it("counts direct, injected and Node HTTP calls without counting comments or handlers", () => {
  expect(countCalls(`
    // fetch("example")
    const label = "http.request()";
    const handler = app.fetch;
    globalThis.fetch(url);
    fetchImpl(url);
    https.request(opts);
    http.get(url);
  `)).toBe(4);
});

it("keeps server-side HTTP call sites in sync with the outbound inventory", () => {
  const doc = readFileSync(resolve(root, "docs/outbound-connections.md"), "utf8");
  const documented = [...doc.matchAll(/\]\(\.\.\/([^)]+\.ts)\) \| (\d+) \|$/gm)]
    .map(([, file, count]) => file + ": " + count);
  expect(documented.length).toBeGreaterThan(0);
  const actual: string[] = [];
  for (const dir of ["apps/server/src", "apps/worker/src", "packages"]) {
    for (const file of sources(dir)) {
      const count = countCalls(readFileSync(resolve(root, file), "utf8"), file);
      if (count) actual.push(file + ": " + count);
    }
  }
  expect(actual.sort()).toEqual(documented.sort());
});

it("requires a final redirect policy at each fetch and reviews raw transports", () => {
  for (const text of [
    "fetch(url)", "fetchFn(url, options)", 'fetchImpl(url, { redirect: "manual" })',
    'customFetch(url, { redirect: "error", ...options })',
    'fetch(url, { redirect: "error", [key]: value })', "https.request(options)",
  ]) {
    expect(() => countCalls(text, "fixture.ts")).toThrow(/fixture.ts/);
  }
  expect(countCalls('globalThis.fetch(url, { ...options, redirect: "error" })', "fixture.ts")).toBe(1);
});
