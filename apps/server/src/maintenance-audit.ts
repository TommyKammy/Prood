import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, openSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import { isValidEntityId } from "@prood/domain";

export function operatorId(options: ReadonlyMap<string, string>, env: NodeJS.ProcessEnv) {
  const value = options.get("actor-id") ?? env.PROOD_OPERATOR_ID;
  return value && isValidEntityId("usr", value) ? value : null;
}

type Command = "backup.sqlite" | "backup.postgres" | "restore.sqlite" | "restore.postgres" | "restore.finalize";
type Step = "validation" | "backup" | "restore" | "finalize";
type Options = {
  env: NodeJS.ProcessEnv;
  command: Command;
  actor: string | null;
  paths: string[];
  database?: string | undefined;
  schema?: string | undefined;
  force?: boolean;
  skipFinalize?: boolean;
  writeLine: (line: string) => void;
};

function digest(value: string) {
  return createHash("sha256").update(value).digest("hex");
}

function databaseFingerprint(connection: string | undefined, schema: string | undefined) {
  if (!connection) return undefined;
  try {
    const { host, pathname } = new URL(connection);
    return digest(JSON.stringify([host, pathname, schema]));
  } catch { return undefined; }
}

// Audit storage must survive an offline replacement of the application DB.
// One exclusive journal per run prevents interleaving concurrent writers.
export async function auditedCommand(options: Options,
  execute: (step: (next: Step) => void, output: (line: string) => void) => Promise<number>,
): Promise<number> {
  const { env, command, actor, writeLine } = options;
  const runId = randomUUID();
  let fd: number | undefined;
  let step: Step = "validation";
  let output: string | undefined;
  let started = false;
  try {
    const dir = env.PROOD_MAINTENANCE_AUDIT_DIR;
    if (!dir || !isAbsolute(dir)) throw new Error("Audit directory required");
    const root = realpathSync(dir);
    fd = openSync(join(root, runId + ".jsonl"), "wx", 0o600);
    const file = fd;
    const record = (result: "started" | "succeeded" | "failed" | "denied" | "progress", reason?: string) => {
      writeFileSync(file, JSON.stringify({
        version: 1, runId, command, actor, uid: process.getuid?.(), at: new Date().toISOString(),
        step, result, reason, force: options.force, skipFinalize: options.skipFinalize,
        paths: options.paths.map(path => digest(resolve(path))),
        database: databaseFingerprint(options.database, options.schema),
      }) + "\n");
      fsyncSync(file);
    };
    const directory = openSync(root, "r");
    try { fsyncSync(directory); } finally { closeSync(directory); }
    if (!actor) {
      record("denied", "INVALID_OPERATOR");
      writeLine(JSON.stringify({ error: "Specify --actor-id or PROOD_OPERATOR_ID." }));
      return 1;
    }
    for (const path of options.paths) {
      let parent = dirname(resolve(path));
      try { parent = realpathSync(parent); } catch { /* the destination may be new */ }
      if (parent === root || parent.startsWith(root + sep)) {
        record("denied", "AUDIT_PATH_CONFLICT");
        writeLine(JSON.stringify({ error: "Keep maintenance data outside the audit directory." }));
        return 1;
      }
    }
    record("started");
    started = true;
    const code = await execute(next => { step = next; record("progress"); }, line => { output = line; });
    if (code === 0) record("succeeded");
    else record("failed", step.toUpperCase() + "_FAILED");
    if (output !== undefined) writeLine(output);
    return code;
  } catch {
    writeLine(JSON.stringify({ runId, error: started
      ? "Maintenance outcome uncertain. Check audit and target before retrying."
      : "Cannot persist maintenance audit. Check PROOD_MAINTENANCE_AUDIT_DIR." }));
    return 1;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
