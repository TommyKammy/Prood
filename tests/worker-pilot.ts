import { execFileSync, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

// Shared disposable HTTPS bridge. Worker credentials stay out of the browser.
export async function withPilot(
  projectId: string,
  credential: string,
  request: (path: string, init: RequestInit) => Promise<Response> | Response,
  scenario: (run: (expectedExit?: number) => Promise<string>) => Promise<void>,
  intercept?: (path: string, headers: Record<string, string>, response: Response) => boolean,
  observe?: (log: string) => void,
) {
  const { PILOT_ID: id, PILOT_NODE: node, PILOT_BOX: box } = process.env;
  if (!id || !node || !box || !/^prood-[a-z0-9]{8}$/.test(id)) throw Error("pilot setup");
  const root = process.cwd() + "/apps/ai-runner";
  const api = id + "-api",
    secret = id + "-secret",
    state = id + "-state";
  const safe = ["--read-only", "--cap-drop", "ALL", "--security-opt", "no-new-privileges"];
  const docker = (...args: string[]) => execFileSync("docker", args, { encoding: "utf8" }).trim();
  try {
    execFileSync(
      "docker",
      [
        "run",
        "--rm",
        "-i",
        "--network",
        "none",
        "-v",
        secret + ":/secret",
        "-v",
        state + ":/state",
        node,
        "sh",
        "-ec",
        "umask 077; cat >/secret/file; chmod 700 /state; chown 10002 /secret/file /state",
      ],
      { input: credential },
    );
    const server = spawn("docker", [
      "run",
      "--rm",
      "--log-driver",
      "none",
      "-i",
      "--name",
      api,
      ...safe,
      "--network",
      "none",
      "--user",
      "10003",
      "-v",
      root + "/pilot/endpoint.mjs:/endpoint.mjs:ro",
      node,
      "node",
      "/endpoint.mjs",
    ]);
    server.stdin.write(
      JSON.stringify({ cert: readFileSync(box + "/cert", "utf8"), key: readFileSync(box + "/key", "utf8") }) +
        "\n",
    );
    const lines = createInterface({ input: server.stdout })[Symbol.asyncIterator]();
    if ((await lines.next()).value !== "ready") throw Error("TLS endpoint unavailable");
    const serve = async () => {
      for (;;) {
        const line = await lines.next();
        if (line.done) return;
        const { path, method, headers, body } = JSON.parse(line.value);
        const response = await request(path, { method, headers, body: body || undefined });
        const drop = intercept?.(path, headers, response);
        if (drop) {
          server.stdin.write('{"status":0}\n');
          continue;
        }
        server.stdin.write(JSON.stringify({ status: response.status, body: await response.text() }) + "\n");
      }
    };
    const serving = serve();
    const run = (expectedExit = 1) => {
      const cli = spawn("docker", [
        "run",
        "--rm",
        "--name",
        id + "-cli",
        ...safe,
        "--network",
        "container:" + api,
        "--user",
        "10002:10001",
        "-v",
        id + ":/ipc:ro",
        "-v",
        box + "/dist:/dist:ro",
        "-v",
        secret + ":/secret:ro",
        "-v",
        state + ":/state",
        "-v",
        box + "/cert:/ca.pem:ro",
        "-e",
        "NODE_EXTRA_CA_CERTS=/ca.pem",
        "-e",
        "PROOD_RUNNER_HEARTBEAT_MS=1000",
        node,
        "node",
        "/dist/cli.js",
        "--pilot",
        "https://127.0.0.1:8443",
        projectId,
        "/secret/file",
        "/state",
      ]);
      let log = "";
      for (const stream of [cli.stdout, cli.stderr])
        stream.on("data", (part) => {
          log += part;
          observe?.(log);
        });
      return new Promise<string>((resolve, reject) => {
        cli.once("error", reject);
        cli.once("close", (code) => {
          if (code !== expectedExit) reject(Error("Unexpected CLI exit: " + code));
          else resolve(log);
        });
      });
    };
    await Promise.race([
      scenario(run),
      serving.then(() => {
        throw Error("Endpoint closed");
      }),
    ]);
    docker("rm", "-f", api);
    await serving;
  } finally {
    const remaining = docker("ps", "-aq", "--filter", "name=^/" + id + "-(cli|api)$");
    if (remaining) docker("rm", "-f", ...remaining.split("\n"));
    docker("volume", "rm", "-f", state, secret);
  }
}
