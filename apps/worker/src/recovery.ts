import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import {
  applyRecovery,
  captureRecovery,
  recoveryPending,
  type RecoveryState,
  type KyselyBackedDatabaseClient as Client,
} from "@prood/persistence-common";

// v1 could publish a PostgreSQL generation newer than its actual snapshot.
const EXPORT_VERSION = 2;

function directory(env: NodeJS.ProcessEnv, id: string) {
  if (!/^[a-f0-9]{32}$/.test(id)) throw new Error("Invalid recovery origin");
  return resolve(env.PROOD_RECOVERY_DIR?.trim() || join(homedir(), ".prood", "recovery"), id);
}
function checksum(payload: string) {
  return createHash("sha256").update(payload).digest("hex");
}

export async function exportRecovery(db: Client, env: NodeJS.ProcessEnv = process.env) {
  const capturedAt = new Date().toISOString();
  const state = await captureRecovery(db);
  const dir = directory(env, state.origin);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const data = JSON.stringify({ version: EXPORT_VERSION, capturedAt, state });
  const temp = join(dir, randomUUID() + ".tmp");
  try {
    const file = await open(temp, "wx", 0o600);
    try {
      await file.writeFile(checksum(data) + "\n" + data);
      await file.sync();
    } finally {
      await file.close();
    }
    // Distinct generations prevent slower exporters overwriting a newer one.
    await rename(temp, join(dir, state.generation + ".json"));
    const handle = await open(dir, "r");
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
    for (const name of await readdir(dir)) {
      if (/^\d+\.json$/.test(name) && parseInt(name, 10) < state.generation - 1) {
        await rm(join(dir, name), { force: true });
      }
    }
    return capturedAt;
  } finally {
    await rm(temp, { force: true });
  }
}

export async function reconcileRestore(db: Client, env: NodeJS.ProcessEnv) {
  if (!(await recoveryPending(db.kysely))) return;
  const origin = await db.kysely.selectFrom("recovery_origin").selectAll().executeTakeFirstOrThrow();
  const dir = directory(env, origin.origin);
  const latest = (await readdir(dir))
    .filter((f) => /^\d+\.json$/.test(f))
    .sort((a, b) => parseInt(b, 10) - parseInt(a, 10))[0];
  if (!latest) throw new Error("Recovery export missing");
  const raw = await readFile(join(dir, latest), "utf8");
  const data = raw.slice(65);
  if (raw[64] !== "\n" || checksum(data) !== raw.slice(0, 64)) throw new Error("Recovery export damaged");
  const record = JSON.parse(data) as { version: number; capturedAt: string; state: RecoveryState };
  if (
    record.version !== EXPORT_VERSION ||
    record.state.generation + ".json" !== latest ||
    !(Date.parse(record.capturedAt) <= Date.now())
  )
    throw new Error("Invalid recovery export");
  // A slow disaster recovery may start hours after the last source write.
  // Bound the gap against the independently established stop time in that case.
  const stoppedAt = env.PROOD_RECOVERY_STOPPED_AT ? Date.parse(env.PROOD_RECOVERY_STOPPED_AT) : Date.now();
  if (
    !Number.isFinite(stoppedAt) ||
    stoppedAt > Date.now() ||
    stoppedAt - Date.parse(record.capturedAt) > 900_000
  ) {
    throw new Error("Stale recovery export or invalid source stop time");
  }
  await applyRecovery(db, record.state, new Date().toISOString());
}
