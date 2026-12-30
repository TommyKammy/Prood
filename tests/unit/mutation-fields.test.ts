import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import ts from "typescript";
import { expect, it } from "vitest";
import { checkInputFields, UnknownInputFields } from "../../apps/server/src/middleware.js";

const routes = resolve(import.meta.dirname, "../../apps/server/src/routes");

// Exercise the actual field lists, including optional bodies, AI and notes.
// The DB contracts additionally check ordering relative to business writes.
it("requires a closed field list at every JSON reader call", () => {
  const readers = new Set(["parseJsonBody", "parseOptionalJsonBody", "readBoundedJsonBody"]);
  const checked: string[] = [];
  for (const file of readdirSync(routes).filter(name => name.endsWith(".ts"))) {
    const source = ts.createSourceFile(file, readFileSync(resolve(routes, file), "utf8"),
      ts.ScriptTarget.Latest, true);
    function visit(node: ts.Node) {
      if (ts.isCallExpression(node) && readers.has(node.expression.getText(source))) {
        const location = file + ":" + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
        const list = node.arguments[1];
        if (!list || !ts.isArrayLiteralExpression(list)) throw new Error(location);
        const fields = list.elements.map(element => {
          if (!ts.isStringLiteral(element)) throw new Error(location);
          return element.text;
        });
        expect(new Set(fields).size, location).toBe(fields.length);
        checkInputFields(fields, fields);
        expect(() => checkInputFields([...fields, "unrecognized"], fields), location)
          .toThrow(UnknownInputFields);
        checked.push(location);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  expect(checked.length).toBeGreaterThanOrEqual(133);
});

it("keeps the #145 input review aligned with every HTTP mutation and MCP write tool", () => {
  const inventory = readFileSync(resolve("docs/mutation-inventory.md"), "utf8");
  const review = readFileSync(resolve("docs/issue145-input-review.md"), "utf8");
  const registered = Array.from(inventory.matchAll(/^\| (\w+) \| \[`([^`]+)`\]/gm),
    match => match[1] + " " + match[2]);
  const reviewed = Array.from(review.matchAll(/^\| \[`([^`]+)`\]\(.+?\) \| (共通JSON|本文なし|個別|MCP) \|/gm),
    match => match[1]);
  expect(registered.length).toBeGreaterThan(0);
  expect(reviewed.sort()).toEqual(registered.sort());
});
