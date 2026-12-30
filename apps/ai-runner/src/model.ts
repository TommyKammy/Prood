import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { Halt } from "./client.js";

export type Draft = { title: string; description: string | null; dueOn: string | null; revisionReason: string | null };
export type Model = (input: Draft, signal: AbortSignal) => Promise<string>;

export function mock(delayMs = 0, fail = false): Model {
  return async (data, signal) => {
    signal.throwIfAborted();
    const cwd = mkdtempSync(join(tmpdir(), "prood-mock-"));
    try {
      return await new Promise<string>((resolve, reject) => {
        const child = spawn(process.execPath, [fileURLToPath(new URL("./mock.mjs", import.meta.url)),
          fail ? "fail" : "ok", String(delayMs)], { cwd, env: {}, stdio: ["pipe", "pipe", "ignore"] });
        const kill = () => { child.kill("SIGKILL"); };
        signal.addEventListener("abort", kill, { once: true });
        let output = "";
        child.stdout.setEncoding("utf8").on("data", (chunk: string) => {
          output += chunk;
          if (Buffer.byteLength(output) > 32768) kill();
        });
        const failed = () => reject(new Halt("MODEL_FAILED"));
        child.once("error", failed);
        child.stdin.on("error", kill);
        child.once("close", code => {
          signal.removeEventListener("abort", kill);
          if (code !== 0 || signal.aborted || Buffer.byteLength(output) > 32768) return failed();
          try {
            const parsed = JSON.parse(output);
            if (Object.keys(parsed).length !== 1 || typeof parsed.summary !== "string") return failed();
            resolve(parsed.summary);
          } catch { failed(); }
        });
        child.stdin.end(JSON.stringify({ instruction: "依頼の下書きだけを作成する", data }));
      });
    } finally { rmSync(cwd, {recursive: true, force: true}); }
  };
}
