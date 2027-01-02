import { randomBytes } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createPassphraseKeyMaterial,
  decryptBackupBytes,
  encryptBackupBytes,
  inspectBackupEnvelopeHeader,
  isEncryptedBackupBytes,
  parseBackupKeyMaterial,
} from "@prood/persistence-common";
import {
  backupPostgresDatabase,
  buildPgDumpArgs,
  buildPgRestoreArgs,
  buildPostgresConnectionEnv,
  restorePostgresDatabase,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { runBackupCli, runRestoreCli } from "@prood/server";

const tempDirs: string[] = [];

function createTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Backup authenticated encryption (AES-256-GCM + AAD)", () => {
  it("encrypts and decrypts with raw 32-byte / hex / base64 keys and rejects tampering", async () => {
    const rawKey = randomBytes(32);
    const hexKey = parseBackupKeyMaterial(rawKey.toString("hex"));
    const prefixedHexKey = parseBackupKeyMaterial(`hex:${rawKey.toString("hex")}`);
    const base64Key = parseBackupKeyMaterial(`base64:${rawKey.toString("base64")}`);
    const payload = new TextEncoder().encode("Prood Stage 2 encrypted backup payload");

    const archive = await encryptBackupBytes(payload, hexKey);
    expect(isEncryptedBackupBytes(archive)).toBe(true);
    const header = inspectBackupEnvelopeHeader(archive);
    expect(header.version).toBe(1);
    expect(header.mode).toBe("raw-key");
    expect(header.iterations).toBe(0);

    // Identical key in different textual representations decrypts cleanly.
    expect(await decryptBackupBytes(archive, prefixedHexKey)).toEqual(payload);
    expect(await decryptBackupBytes(archive, base64Key)).toEqual(payload);

    // Wrong key fails authentication.
    const wrongKey = parseBackupKeyMaterial(randomBytes(32));
    await expect(decryptBackupBytes(archive, wrongKey)).rejects.toThrow(
      /decryption failed/i,
    );

    // Ciphertext bit flip fails authentication.
    const tamperedCipher = new Uint8Array(archive);
    tamperedCipher[tamperedCipher.length - 1]! ^= 0x01;
    await expect(decryptBackupBytes(tamperedCipher, hexKey)).rejects.toThrow(
      /decryption failed/i,
    );

    // Header (AAD) salt bit flip fails authentication.
    const tamperedHeader = new Uint8Array(archive);
    tamperedHeader[20]! ^= 0x80;
    await expect(decryptBackupBytes(tamperedHeader, hexKey)).rejects.toThrow(
      /decryption failed/i,
    );

    // Truncated archive is rejected before decrypt.
    await expect(
      decryptBackupBytes(archive.subarray(0, 20), hexKey),
    ).rejects.toThrow(/truncated/i);
  });

  it("encrypts and decrypts with PBKDF2-HMAC-SHA256 passphrase and rejects weak or wrong passphrases", async () => {
    expect(() => createPassphraseKeyMaterial("short")).toThrow(/at least 12/i);
    expect(() => parseBackupKeyMaterial("not-a-valid-key")).toThrow(
      /Invalid backup key material/i,
    );

    const key = createPassphraseKeyMaterial("correct-horse-battery-staple", 100_000);
    const payload = new TextEncoder().encode("passphrase-protected-backup");
    const archive = await encryptBackupBytes(payload, key);
    const header = inspectBackupEnvelopeHeader(archive);
    expect(header.mode).toBe("passphrase");
    expect(header.iterations).toBe(100_000);

    expect(await decryptBackupBytes(archive, key)).toEqual(payload);

    // Wrong passphrase fails.
    const wrongPass = createPassphraseKeyMaterial(
      "wrong-horse-battery-staple!!",
      100_000,
    );
    await expect(decryptBackupBytes(archive, wrongPass)).rejects.toThrow(
      /decryption failed/i,
    );

    // Mode mismatch fails clearly.
    const rawKey = parseBackupKeyMaterial(randomBytes(32));
    await expect(decryptBackupBytes(archive, rawKey)).rejects.toThrow(
      /encrypted with passphrase mode/i,
    );
  });
});

describe("PostgreSQL pg_dump / pg_restore wrapper helpers", () => {
  it("extracts PG* env vars cleanly and keeps credentials off CLI argv", () => {
    const env = buildPostgresConnectionEnv(
      "postgres://alice:s3cr3t%21@db.internal:5433/prood_prod?sslmode=verify-full&sslrootcert=/certs/ca.pem&sslcert=/certs/client.crt&sslkey=/certs/client.key",
      {
        PATH: "/usr/bin",
        PGHOST: "stale-host",
        PGPASSWORD: "stale",
        PGSSLROOTCERT: "/stale/ca.pem",
      },
    );
    expect(env.PGHOST).toBe("db.internal");
    expect(env.PGPORT).toBe("5433");
    expect(env.PGUSER).toBe("alice");
    expect(env.PGPASSWORD).toBe("s3cr3t!");
    expect(env.PGDATABASE).toBe("prood_prod");
    expect(env.PGSSLMODE).toBe("verify-full");
    expect(env.PGSSLROOTCERT).toBe("/certs/ca.pem");
    expect(env.PGSSLCERT).toBe("/certs/client.crt");
    expect(env.PGSSLKEY).toBe("/certs/client.key");

    // IPv6 host literals must strip URI brackets for libpq PGHOST.
    const ipv6Env = buildPostgresConnectionEnv(
      "postgres://prood:pw@[::1]:5432/prood_v6",
      {},
    );
    expect(ipv6Env.PGHOST).toBe("::1");
    expect(ipv6Env.PGPORT).toBe("5432");
    expect(ipv6Env.PGDATABASE).toBe("prood_v6");

    const dumpArgs = buildPgDumpArgs({
      outputFile: "/tmp/out.dump",
      schema: "tenant_a",
    });
    expect(dumpArgs).toEqual([
      "--format=custom",
      "--no-owner",
      "--no-privileges",
      "--schema",
      "tenant_a",
      "--exclude-table-data=*.recovery_permit",
      "--file",
      "/tmp/out.dump",
    ]);
    expect(dumpArgs.join(" ")).not.toContain("s3cr3t");

    const restoreArgs = buildPgRestoreArgs({
      inputFile: "/tmp/out.dump",
      database: "prood_prod",
      schema: "tenant_a",
    });
    expect(restoreArgs).toEqual([
      "--clean",
      "--if-exists",
      "--dbname",
      "prood_prod",
      "--no-owner",
      "--no-privileges",
      "--single-transaction",
      "--exit-on-error",
      "--schema",
      "tenant_a",
      "/tmp/out.dump",
    ]);
    expect(restoreArgs.join(" ")).not.toContain("s3cr3t");

    expect(() =>
      buildPgRestoreArgs({ inputFile: "/tmp/out.dump", database: "" }),
    ).toThrow(/database name is required/i);

    expect(() =>
      buildPgDumpArgs({ outputFile: "/tmp/out.dump", schema: "bad;DROP TABLE" }),
    ).toThrow(/Invalid PostgreSQL schema/i);
  });

  it("encrypts pg_dump output and decrypts into pg_restore without passing password in argv", async () => {
    const dir = createTempDir("prood-pg-shim-");
    const dumpShim = join(dir, "fake-pg-dump.mjs");
    const restoreShim = join(dir, "fake-pg-restore.mjs");
    const restoredCapture = join(dir, "restored.bin");
    const archivePath = join(dir, "backup.prood.bak");

    writeFileSync(
      dumpShim,
      `#!/usr/bin/env node
import { statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const args = process.argv.slice(2);
if (args.some((a) => a.includes("pgpass"))) process.exit(99);
if (process.env.PGPASSWORD !== "pgpass-secret" || process.env.PGDATABASE !== "prood_db") process.exit(98);
const outIdx = args.indexOf("--file");
if ((statSync(dirname(args[outIdx + 1])).mode & 0o777) !== 0o700) process.exit(92);
writeFileSync(args[outIdx + 1], Buffer.from("PGDMP-FAKE-CUSTOM-ARCHIVE-BODY"));
`,
      { mode: 0o755 },
    );
    chmodSync(dumpShim, 0o755);

    writeFileSync(
      restoreShim,
      `#!/usr/bin/env node
import { readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
const args = process.argv.slice(2);
if (args.some((a) => a.includes("pgpass"))) process.exit(97);
if (args.includes("--list")) {
  writeFileSync(args[args.indexOf("--file") + 1], "12; 1259 123 TABLE public recovery_permit owner");
  process.exit(0);
}
const dbIdx = args.indexOf("--dbname");
if (dbIdx === -1 || args[dbIdx + 1] !== "prood_db") process.exit(95);
if (process.env.PGPASSWORD !== "pgpass-secret" || process.env.PGDATABASE !== "prood_db") process.exit(96);
const inputFile = args[args.length - 1];
if ((statSync(dirname(inputFile)).mode & 0o777) !== 0o700) process.exit(94);
if ((statSync(inputFile).mode & 0o777) !== 0o600) process.exit(93);
writeFileSync(${JSON.stringify(restoredCapture)}, readFileSync(inputFile));
`,
      { mode: 0o755 },
    );
    chmodSync(restoreShim, 0o755);

    const key = parseBackupKeyMaterial(randomBytes(32));
    const url = "postgres://prood:pgpass-secret@127.0.0.1:5432/prood_db";

    const backupRes = await backupPostgresDatabase({
      connectionString: url,
      outputPath: archivePath,
      encryptionKey: key,
      pgDumpBin: dumpShim,
    });
    expect(backupRes.encrypted).toBe(true);
    expect(isEncryptedBackupBytes(readFileSync(archivePath))).toBe(true);

    // Wrong key fails restore before invoking pg_restore.
    await expect(
      restorePostgresDatabase({
        connectionString: url,
        inputPath: archivePath,
        decryptionKey: parseBackupKeyMaterial(randomBytes(32)),
        pgRestoreBin: restoreShim,
      }),
    ).rejects.toThrow(/decryption failed/i);
    expect(existsSync(restoredCapture)).toBe(false);

    // Correct key decrypts and feeds pg_restore cleanly.
    const restoreRes = await restorePostgresDatabase({
      connectionString: url,
      inputPath: archivePath,
      decryptionKey: key,
      pgRestoreBin: restoreShim,
    });
    expect(restoreRes.encrypted).toBe(true);
    expect(readFileSync(restoredCapture, "utf8")).toBe(
      "PGDMP-FAKE-CUSTOM-ARCHIVE-BODY",
    );

    // Exercise the actual CLI parsers with the same isolated pg_dump/pg_restore doubles.
    const env = {
      PATH: process.env.PATH, DATABASE_URL: url, PROOD_OPERATOR_ID: "usr_01j00000000000000000000000",
      PROOD_MAINTENANCE_AUDIT_DIR: createTempDir("prood-pg-journal-"),
    };
    const output: string[] = [];
    const deps = { env, writeLine: (line: string) => output.push(line) };
    const path = join(dir, "cli.bak");
    const keyFile = join(dir, "cli.key");
    const rotate = () => writeFileSync(keyFile, randomBytes(32).toString("hex"), { mode: 0o600 });
    rotate();
    const backup = ["backup", "postgres", "--output", path, "--pg-dump-bin", dumpShim];
    expect(await runBackupCli(backup, deps)).toBe(1);
    expect(output.at(-1)).toMatch(/encryption is required by default/i);
    expect(existsSync(path)).toBe(false);
    expect(await runBackupCli([...backup, "--key-file", keyFile], deps)).toBe(0);
    expect(isEncryptedBackupBytes(readFileSync(path))).toBe(true);

    rmSync(restoredCapture);
    const restore = ["restore", "postgres", "--input", path, "--pg-restore-bin", restoreShim,
      "--key-file", keyFile, "--no-finalize"];
    const original = readFileSync(keyFile);
    rotate();
    expect(await runRestoreCli(restore, deps)).toBe(1);
    expect(existsSync(restoredCapture)).toBe(false);
    writeFileSync(keyFile, original);
    expect(await runRestoreCli(restore, deps)).toBe(0);
    expect(JSON.parse(output.at(-1)!)).toMatchObject({ restored: true, finalized: false });
    expect(readFileSync(restoredCapture, "utf8")).toBe("PGDMP-FAKE-CUSTOM-ARCHIVE-BODY");
  });
});

describe("Backup & Restore CLI fail-closed enforcement", () => {
  it("refuses unencrypted backup by default and completes encrypted SQLite backup -> restore + finalize", async () => {
    const dir = createTempDir("prood-cli-backup-");
    const sourcePath = join(dir, "live.sqlite");
    const backupPath = join(dir, "live.sqlite.bak");
    const restoredPath = join(dir, "restored.sqlite");
    const keyPath = join(dir, "backup.key");
    writeFileSync(keyPath, randomBytes(32).toString("hex"), { mode: 0o600 });

    const db = createSqliteDatabase({ filePath: sourcePath });
    try {
      await db.migrate();
    } finally {
      await db.close();
    }

    // Fail-closed without key material unless --allow-unencrypted is passed.
    const deniedLines: string[] = [];
    const journal = { PROOD_OPERATOR_ID: "usr_01j00000000000000000000000",
      PROOD_RECOVERY_DIR: join(dir, "recovery"),
      PROOD_MAINTENANCE_AUDIT_DIR: createTempDir("prood-audit-") };
    const deniedCode = await runBackupCli(
      ["backup", "sqlite", "--source", sourcePath, "--output", backupPath],
      { env: journal, writeLine: (line) => deniedLines.push(line) },
    );
    expect(deniedCode).toBe(1);
    expect(deniedLines[0]).toMatch(/encryption is required by default/i);

    // Encrypted SQLite backup succeeds and pre-rotates backup epoch.
    const backupLines: string[] = [];
    const backupCode = await runBackupCli(
      [
        "backup",
        "sqlite",
        "--source",
        sourcePath,
        "--output",
        backupPath,
        "--key-file",
        keyPath,
      ],
      { env: journal, writeLine: (line) => backupLines.push(line) },
    );
    expect(backupCode).toBe(0);
    const backupJson = JSON.parse(backupLines[0]!);
    expect(backupJson.backedUp).toBe(true);
    expect(backupJson.encrypted).toBe(true);
    expect(backupJson.rotatedEpoch).toBeTruthy();
    expect(backupJson.rotatedEpoch).not.toBe(backupJson.previousEpoch);
    expect(statSync(backupPath).mode & 0o777).toBe(0o600);

    const restoreArgs = ["restore", "sqlite", "--input", backupPath, "--target", restoredPath, "--key-file", keyPath];
    expect(await runRestoreCli(restoreArgs, { env: { PROOD_OPERATOR_ID: journal.PROOD_OPERATOR_ID },
      writeLine: () => {} })).toBe(1);
    expect(existsSync(restoredPath)).toBe(false);
    expect(await runRestoreCli(restoreArgs, { env: { PROOD_MAINTENANCE_AUDIT_DIR: journal.PROOD_MAINTENANCE_AUDIT_DIR },
      writeLine: () => {} })).toBe(1);
    expect(existsSync(restoredPath)).toBe(false);

    const live = createSqliteDatabase({ filePath: sourcePath });
    try {
      await (await import("@prood/worker")).exportRecovery(live, journal);
    } finally {
      await live.close();
    }
    // Encrypted restore runs finalizeRestore() automatically by default.
    const restoreLines: string[] = [];
    const restoreCode = await runRestoreCli(
      [
        "restore",
        "sqlite",
        "--input",
        backupPath,
        "--target",
        restoredPath,
        "--key-file",
        keyPath,
      ],
      { env: journal, writeLine: (line) => restoreLines.push(line) },
    );
    expect(restoreCode).toBe(0);
    const restoreJson = JSON.parse(restoreLines[0]!);
    expect(restoreJson.restored).toBe(true);
    expect(restoreJson.encrypted).toBe(true);
    expect(restoreJson.finalized).toBe(true);
    expect(restoreJson.finalize.epoch).toBeTruthy();
    expect(restoreJson.finalize.epoch).not.toBe(backupJson.rotatedEpoch);

    const staged = join(dir, "staged.sqlite");
    expect(await runRestoreCli(["restore", "sqlite", "--input", backupPath, "--target", staged,
      "--key-file", keyPath, "--no-finalize"], { env: journal, writeLine: () => {} })).toBe(0);
    expect(await runRestoreCli(["restore", "finalize", "--actor-id", journal.PROOD_OPERATOR_ID], {
      env: { PROOD_RECOVERY_DIR: journal.PROOD_RECOVERY_DIR, PROOD_SQLITE_PATH: staged, PROOD_MAINTENANCE_AUDIT_DIR: journal.PROOD_MAINTENANCE_AUDIT_DIR },
      writeLine: () => {},
    })).toBe(0);
    const records = readdirSync(journal.PROOD_MAINTENANCE_AUDIT_DIR).map(name => {
      const text = readFileSync(join(journal.PROOD_MAINTENANCE_AUDIT_DIR, name), "utf8");
      expect(text).not.toContain(dir);
      return text.trim().split("\n").map(line => JSON.parse(line));
    });
    const outcomes = records.map(lines => lines.at(-1));
    expect(outcomes).toEqual(expect.arrayContaining([
      expect.objectContaining({ command: "backup.sqlite", result: "failed", reason: "VALIDATION_FAILED" }),
      expect.objectContaining({ command: "backup.sqlite", result: "succeeded" }),
      expect.objectContaining({ command: "restore.sqlite", result: "denied", reason: "INVALID_OPERATOR" }),
      expect.objectContaining({ command: "restore.sqlite", step: "finalize", result: "succeeded" }),
      expect.objectContaining({ command: "restore.sqlite", step: "restore", skipFinalize: true, result: "succeeded" }),
      expect.objectContaining({ command: "restore.finalize", step: "finalize", result: "succeeded" }),
    ]));

    // Explicit --passphrase-env must override deployment PROOD_BACKUP_KEY_FILE default.
    const passBackupPath = join(dir, "passphrase.sqlite.bak");
    const passRestoredPath = join(dir, "passphrase-restored.sqlite");
    const passEnv = {
      ...journal,
      PROOD_BACKUP_KEY_FILE: keyPath,
      OLD_BACKUP_PASSPHRASE: "override-passphrase-for-recovery",
    };
    const passBackupLines: string[] = [];
    const passBackupCode = await runBackupCli(
      [
        "backup",
        "sqlite",
        "--source",
        sourcePath,
        "--output",
        passBackupPath,
        "--passphrase-env",
        "OLD_BACKUP_PASSPHRASE",
      ],
      { env: passEnv, writeLine: (line) => passBackupLines.push(line) },
    );
    expect(passBackupCode).toBe(0);
    expect(inspectBackupEnvelopeHeader(readFileSync(passBackupPath)).mode).toBe(
      "passphrase",
    );

    const passSource = createSqliteDatabase({ filePath: sourcePath });
    try {
      await (await import("@prood/worker")).exportRecovery(passSource, passEnv);
    } finally {
      await passSource.close();
    }
    const passRestoreLines: string[] = [];
    const passRestoreCode = await runRestoreCli(
      [
        "restore",
        "sqlite",
        "--input",
        passBackupPath,
        "--target",
        passRestoredPath,
        "--passphrase-env",
        "OLD_BACKUP_PASSPHRASE",
      ],
      { env: passEnv, writeLine: (line) => passRestoreLines.push(line) },
    );
    expect(passRestoreCode).toBe(0);
    expect(JSON.parse(passRestoreLines[0]!).finalized).toBe(true);
  });
});
