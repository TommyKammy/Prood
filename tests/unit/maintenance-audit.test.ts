import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { auditedCommand, operatorId } from "@prood/server";

it("requires a durable external journal and keeps paths and credentials out of it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prood-journal-"));
  try {
    const env = { PROOD_MAINTENANCE_AUDIT_DIR: dir, PROOD_OPERATOR_ID: "usr_01j00000000000000000000000" };
    const actor = operatorId(new Map(), env);
    expect(actor).toBe(env.PROOD_OPERATOR_ID);
    expect(operatorId(new Map([["actor-id", "invalid"]]), env)).toBeNull();
    const options = { env, actor, command: "backup.postgres" as const,
      paths: [join(tmpdir(), "secret-path")], database: "postgres://me:secret@localhost/db", writeLine: vi.fn() };
    const execute = vi.fn(async () => 0);
    expect(await auditedCommand({ ...options, env: {} }, execute)).toBe(1);
    expect(await auditedCommand({ ...options, actor: null }, execute)).toBe(1);
    expect(await auditedCommand({ ...options, paths: [join(dir, "snapshot")] }, execute)).toBe(1);
    expect(await auditedCommand({ ...options, paths: [join(dir, "new", "snapshot")] }, execute)).toBe(1);
    expect(execute).not.toHaveBeenCalled();
    expect(await auditedCommand(options, async step => {
      step("backup");
      throw new Error("secret");
    })).toBe(1);
    expect(await auditedCommand(options, async (step, output) => {
      step("backup");
      output("secret");
      return 0;
    })).toBe(0);
    const logs = readdirSync(dir).map(name => readFileSync(join(dir, name), "utf8"));
    expect(logs).toHaveLength(5);
    expect(logs.join("")).toContain("BACKUP_FAILED");
    expect(logs.join("")).not.toContain("secret");
    const rows = logs.find(log => log.includes("succeeded"))!.trim().split("\n").map(line => JSON.parse(line));
    expect(rows.map(row => row.result)).toEqual(["started", "progress", "succeeded"]);
    expect(new Set(rows.map(row => row.runId)).size).toBe(1);
    expect(rows[2]).toMatchObject({ actor, step: "backup" });
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
