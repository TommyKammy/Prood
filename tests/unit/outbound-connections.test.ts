import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";

const root = resolve(import.meta.dirname, "../..");

// Inventory known HTTP call forms, not the behavior of a transport or its SDK.
function countCalls(text: string): number {
  if (!/fetch|request|https?\s*\./i.test(text)) return 0;
  const source = ts.createSourceFile("source.ts", text, ts.ScriptTarget.Latest, true);
  let count = 0;
  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const name = ts.isPropertyAccessExpression(callee) ? callee.name : callee;
      if (ts.isIdentifier(name) && /^(fetch|fetchImpl|fetchFn|customFetch)$/.test(name.text)) {
        count++;
      } else if (ts.isPropertyAccessExpression(callee) &&
          /^(http|https|mod)$/.test(callee.expression.getText()) &&
          /^(request|get)$/.test(callee.name.text)) {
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
      const count = countCalls(readFileSync(resolve(root, file), "utf8"));
      if (count) actual.push(file + ": " + count);
    }
  }
  expect(actual.sort()).toEqual(documented.sort());
});
