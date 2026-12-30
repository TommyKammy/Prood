import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it, expect } from "vitest";
import { socketRequest } from "../../apps/ai-runner/src/socket.js";

it("38-C sends only draft fields and rejects invalid or excessive model output", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ipc-"));
  const path = join(dir, "m.sock");
  const input = {title: "fiction", description: null, dueOn: null, revisionReason: null};
  const extra = {...input, token: "excluded"};
  let body = "";
  let output = '{"summary":"draft"}';
  const server = createServer((req, res) => {
    req.on("data", chunk => { body += chunk; });
    req.on("end", () => res.end(req.url === "/ready" ? "ready" : output));
  });
  const signal = AbortSignal.timeout(5000);
  try {
    await expect(socketRequest(path, signal)).rejects.toThrow("MODEL_UNAVAILABLE");
    await new Promise<void>(resolve => server.listen(path, resolve));
    await socketRequest(path, signal);
    expect(await socketRequest(path, signal, extra)).toBe("draft");
    expect(JSON.parse(body)).toEqual(input);
    for (output of ['{"summary":"x","tool":true}', '{"summary":" "}', "x".repeat(33000), "invalid"]) {
      await expect(socketRequest(path, signal, input)).rejects.toThrow("MODEL_UNAVAILABLE");
    }
  } finally {
    server.close();
    rmSync(dir, {recursive:true, force:true});
  }
});
