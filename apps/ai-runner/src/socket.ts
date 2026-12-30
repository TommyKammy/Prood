import { request } from "node:http";
import { Halt } from "./client.js";
import type { Draft, Model } from "./model.js";

export function socketRequest(socketPath: string, signal: AbortSignal, input?: Draft): Promise<string> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new Halt("MODEL_UNAVAILABLE"));
    const req = request({ socketPath, agent: false, signal,
      method: input ? "POST" : "GET", path: input ? "/draft" : "/ready" }, res => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("error", fail);
      res.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > 32768) { fail(); res.destroy(); }
        else chunks.push(chunk);
      });
      res.on("end", () => {
        if (signal.aborted || !res.complete || res.statusCode !== 200) return fail();
        const body = Buffer.concat(chunks).toString();
        if (!input) return body === "ready" ? resolve("") : fail();
        try {
          const value = JSON.parse(body);
          if (Object.keys(value).length !== 1 || typeof value.summary !== "string" ||
              !value.summary.trim() || [...value.summary].length > 2000) return fail();
          resolve(value.summary);
        } catch { fail(); }
      });
    });
    req.on("error", fail);
    if (!input) return req.end();
    const { title, description, dueOn, revisionReason } = input;
    req.end(JSON.stringify({ title, description, dueOn, revisionReason }));
  });
}

export async function isolated(signal: AbortSignal): Promise<Model> {
  const path = "/ipc/model.sock";
  await socketRequest(path, AbortSignal.any([signal, AbortSignal.timeout(5000)]));
  return (input, cancel) => socketRequest(path, cancel, input);
}
