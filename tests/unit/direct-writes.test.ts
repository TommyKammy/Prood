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
    { owner: "<module>", operation: "import:node:fs/promises:writeFile", line: 1 },
    { owner: "<module>", operation: "updateTable:tasks", line: 2 },
    { owner: "<module>", operation: "updateTable:tasks", line: 3 },
    { owner: "<module>", operation: "sql:DELETE FROM:notes", line: 4 },
    { owner: "<module>", operation: "fs:writeFile", line: 5 },
    { owner: "<module>", operation: "object:put", line: 6 },
  ]);
});

it("distinguishes direct writes moved between maintenance commands", () => {
  const operation = 'db.updateTable("tasks").set(patch)';
  const [original] = writeSites("cli.ts", "function repair() { " + operation + " }");
  const [moved] = writeSites("cli.ts", "const reset = () => " + operation);
  expect(original.operation).toEqual(moved.operation);
  expect(original.owner).toBe("repair");
  expect(moved.owner).toBe("reset");
});

it.each(["apps/server/src/routes/tasks.ts", "apps/worker/src/worker.ts",
  "packages/features/knowledge/server/routes.ts", "packages/integrations/mcp-sdk/src/tool-registry.ts"])(
  "tracks storage imports independently of writes in %s", path => {
    const sites = writeSites(path, [
      'import type { Database } from "@prood/persistence-common";',
      'import { type Port, createSqliteDatabase as connect } from "@prood/persistence-sqlite";',
      'export { store } from "../../integrations/storage/src/index.js";',
      'const storage = await import("@prood/integration-storage");',
      'const db = require("kysely");',
      'import adapter = require("@prood/persistence-postgres");',
      'import type dbTypes = require("@prood/persistence-common");',
      'deps.db.updateTable("tasks");',
    ].join("\n"));
    expect(sites.map((site: { operation: string }) => site.operation)).toEqual([
      "import:@prood/persistence-sqlite:createSqliteDatabase",
      "import:../../integrations/storage/src/index.js:store",
      "import:@prood/integration-storage:*",
      "import:kysely:*",
      "import:@prood/persistence-postgres:*",
      "updateTable:tasks",
    ]);
  },
);
