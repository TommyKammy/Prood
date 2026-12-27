import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { strict as assert } from "node:assert";
import { runRestoreCli } from "@prood/server";

export async function runJournaledRestoreCli(...[args, deps]: Parameters<typeof runRestoreCli>) {
  const dir = mkdtempSync(join(tmpdir(), "prood-restore-log-"));
  try {
    const actor = "usr_01j00000000000000000000000";
    const code = await runRestoreCli(args, { ...deps, env: {
      ...deps?.env, PROOD_MAINTENANCE_AUDIT_DIR: dir, PROOD_OPERATOR_ID: actor,
    } });
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    const records = readFileSync(join(dir, files[0]!), "utf8").trim().split("\n").map(line => JSON.parse(line));
    assert.deepEqual(records.map(row => row.result), ["started", "progress", "succeeded"]);
    assert.equal(records[2].command, "restore.finalize");
    assert.equal(records[2].actor, actor);
    assert.equal(records[2].suppliedDriver, deps?.db?.driver);
    assert.deepEqual(records[2].paths, []);
    assert.equal(records[2].database, undefined);
    return code;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
