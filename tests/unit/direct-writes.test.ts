import { expect, it } from "vitest";
// @ts-ignore -- the CI scanner is a standalone Node ESM script.
import { writeSites } from "../../scripts/check-direct-writes.mjs";

it("identifies direct writes even in CLI code, including repeated writes and aliased file APIs", () => {
  const sites = writeSites("apps/server/src/index.ts", [
    'import { writeFile as save } from "node:fs/promises";',
    'db.updateTable("tasks").set(values);',
    'tx["updateTable"]("tasks").set(other);',
    'db.exec("DELETE FROM notes WHERE id = ?");',
    'await save(path, data);',
    'await deps.storage.put(key, data);',
    'await db.selectFrom("tasks").selectAll().execute();',
    'await deps.storage.get(key);',
  ].join("\n"));
  expect(sites).toEqual([
    { operation: "updateTable:tasks", line: 2 },
    { operation: "updateTable:tasks", line: 3 },
    { operation: "sql:DELETE FROM:notes", line: 4 },
    { operation: "fs:writeFile", line: 5 },
    { operation: "object:put", line: 6 },
  ]);
});
