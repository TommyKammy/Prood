import { readFileSync } from "node:fs";
import { Halt } from "./client.js";
import { privatePath } from "./journal.js";
import { isolated } from "./socket.js";
import { mock } from "./model.js";
import { runOnce } from "./runner.js";

const controller = new AbortController();
for (const event of ["SIGINT", "SIGTERM"] as const) process.once(event, () => controller.abort());
try {
  const [mode, origin, projectId, file, dir, extra] = process.argv.slice(2);
  if ((mode !== "--gateway" && mode !== "--once" && mode !== "--pilot") || !origin || !projectId || !file || !dir || extra !== undefined)
    throw new Halt("USAGE: --once|--pilot|--gateway https://host projectId credentialFile privateDirectory");
  if (mode === "--pilot" && origin !== "https://127.0.0.1:8443") throw new Halt("PILOT_ONLY");
  privatePath(file);
  const env = process.env;
  const number = (name: string, fallback: number) => Number(env["PROOD_RUNNER_" + name] ?? fallback);
  const result = await runOnce(dir, {
    gateway:mode==="--gateway", origin, projectId, credential: readFileSync(file, "utf8").trim(), signal: controller.signal,
    heartbeatMs: number("HEARTBEAT_MS", 30000), timeoutMs: number("TIMEOUT_MS", 5000),
    generationMs: number("GENERATION_MS", 120000), marginMs: number("MARGIN_MS", 15000),
    retries: number("RETRIES", 2), summaryLimit: number("SUMMARY_LIMIT", 2000),
  }, mode === "--pilot" ? await isolated(controller.signal) : mock(number("MOCK_DELAY_MS", 0), env.PROOD_RUNNER_MOCK_FAIL === "1"));
  console.log(JSON.stringify(result));
} catch (error) {
  console.error(error instanceof Halt ? error.message : "RUNNER_STOPPED");
  process.exitCode = 1;
}
