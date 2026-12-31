import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Halt } from "./client.js";

export interface Job {
  origin: string;
  projectId: string;
  runId: string;
  assignmentId: string;
  taskId: string;
  claimKey: string;
  // Older jobs derive the wire key from draftRetryKey or claimKey plus changes.
  draftRetryKey?: string;
  draftKey?: string;
  started: number;
  claimId?: string;
  deadline?: number;
  baseVersion?: number;
  hash?: string;
  changes: number;
  pending?: { kind: "renew" | "result"; key: string; confirmedVersion?: number; confirmedInputHash?: string };
}

const id = (v: unknown) => typeof v === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
const replayKey = (v: unknown) => id(v) || (typeof v === "string" &&
  /^p1\.[a-f0-9]{32}\.[1-9][0-9]{12}\.[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(v));
const hash = (v: unknown) => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);

function validate(job: Job) {
  const pending = job?.pending;
  if (!job || !id(job.assignmentId) || !id(job.taskId) || !replayKey(job.claimKey) ||
      typeof job.runId !== "string" || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(job.runId) ||
      !Number.isSafeInteger(job.started) || job.started > Date.now() ||
      !Number.isSafeInteger(job.changes) || job.changes < 0 || job.changes > 1 ||
      (job.draftRetryKey !== undefined && !id(job.draftRetryKey)) ||
      (job.draftKey !== undefined && (job.draftRetryKey !== undefined ||
        !replayKey(job.draftKey) || !job.draftKey.startsWith("p1."))) ||
      (job.claimId !== undefined && !id(job.claimId)) ||
      (job.deadline !== undefined && !Number.isSafeInteger(job.deadline)) ||
      (job.hash !== undefined && !hash(job.hash)) ||
      (pending !== undefined && (!pending || !job.claimId || !replayKey(pending.key) ||
        !["renew", "result"].includes(pending.kind) ||
        (pending.confirmedVersion === undefined ? pending.confirmedInputHash !== undefined :
          !Number.isSafeInteger(pending.confirmedVersion) || pending.confirmedVersion < 1 || !hash(pending.confirmedInputHash)))))
    throw new Halt("CHECK_JOURNAL");
}

export function privatePath(path: string, directory = false) {
  const stat = lstatSync(path);
  if ((stat.mode & 0o077) || stat.uid !== process.getuid?.() || !(directory ? stat.isDirectory() : stat.isFile()))
    throw new Halt("PRIVATE_PATH_REQUIRED");
}

export async function exclusive<T>(dir: string, run: (current: Job | undefined, save: (job?: Job) => void) => Promise<T>) {
  privatePath(dir, true);
  const path = join(dir, "job.json");
  const lock = join(dir, "running");
  try { mkdirSync(lock, {mode: 0o700}); } catch { throw new Halt("CHECK_RUNNER_LOCK"); }
  try {
    let current: Job | undefined;
    try {
      privatePath(path);
      const record: Job = JSON.parse(readFileSync(path, "utf8"));
      validate(record);
      current = record;
    }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Halt("CHECK_JOURNAL"); }
    return await run(current, (job) => {
      if (job) {
        const tmp = path + "." + randomUUID();
        const fd = openSync(tmp, "wx", 0o600);
        try {
          writeFileSync(fd, JSON.stringify(job));
          fsyncSync(fd);
        } finally { closeSync(fd); }
        renameSync(tmp, path);
      } else rmSync(path, {force: true});
      const parent = openSync(dir, "r");
      try { fsyncSync(parent); } finally { closeSync(parent); }
    });
  } finally { rmSync(lock, {recursive: true}); }
}
