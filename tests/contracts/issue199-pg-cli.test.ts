import { randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { isEncryptedBackupBytes } from "@prood/persistence-common";
import { runBackupCli, runRestoreCli } from "@prood/server";
import { exportRecovery } from "@prood/worker";
import { driver, isolated, seed } from "./phase32-db.js";

// Requires matching PostgreSQL clients. Only the new fixture schema is restored.
it.runIf(driver === "postgres" && process.env.PROOD_TEST_PG_TOOLS === "1")(
  "round-trips the PostgreSQL CLI archive and requires finalize to reopen the fixture",
  () => isolated(async (db, config) => {
    const dir = mkdtempSync(join(tmpdir(), "prood-cli-roundtrip-"));
    try {
      await db.migrate();
      const { task, admin } = await seed(db);
      const id = await task({});
      const title = async () => (await db.kysely.selectFrom("tasks").select("title")
        .where("id", "=", id).executeTakeFirstOrThrow()).title;
      const permit = () => db.kysely.selectFrom("recovery_permit").selectAll().execute();
      const env = { ...config, PATH: process.env.PATH, PROOD_OPERATOR_ID: admin,
        PROOD_RECOVERY_DIR: join(dir, "recovery"), PROOD_MAINTENANCE_AUDIT_DIR: join(dir, "journal") };
      mkdirSync(env.PROOD_MAINTENANCE_AUDIT_DIR, { mode: 0o700 });
      const lines: string[] = [];
      const deps = { env, writeLine: (line: string) => lines.push(line) };
      const archive = join(dir, "snapshot");
      const key = join(dir, "key");
      const wrong = join(dir, "wrong");
      for (const path of [key, wrong]) writeFileSync(path, randomBytes(32).toString("hex"), { mode: 0o600 });
      const stale = { ...env, PROOD_RECOVERY_DIR: join(dir, "stale") };
      await exportRecovery(db, stale);
      expect(await permit()).toHaveLength(1);
      const original = await title();
      const backup = await runBackupCli(["backup", "postgres", "--output", archive, "--key-file", key], deps);
      expect(backup, lines.at(-1)).toBe(0);
      expect(isEncryptedBackupBytes(readFileSync(archive))).toBe(true);
      await db.kysely.updateTable("tasks").set({ title: "after backup" }).where("id", "=", id).execute();
      await exportRecovery(db, env);
      const restore = (file: string) => runRestoreCli(["restore", "postgres", "--input", archive,
        "--key-file", file, "--no-finalize"], deps);
      expect(await restore(wrong)).toBe(1);
      expect(await title()).toBe("after backup");
      expect(await permit()).toHaveLength(1);
      const restored = await restore(key);
      expect(restored, lines.at(-1)).toBe(0);
      expect(await title()).toBe(original);
      expect(await permit()).toHaveLength(0);
      expect(await runRestoreCli(["restore", "finalize"], { ...deps, env: stale, db })).toBe(1);
      expect(lines.at(-1)).toContain("Recovery export must follow this backup");
      expect(await permit()).toHaveLength(0);
      const finalized = await runRestoreCli(["restore", "finalize"], { ...deps, db });
      expect(finalized, lines.at(-1)).toBe(0);
      expect(await permit()).toHaveLength(1);
      expect(await title()).toBe(original);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }), 60000,
);
