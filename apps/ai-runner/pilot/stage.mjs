import { createReadStream, mkdirSync, linkSync, readFileSync, copyFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

const src = join(homedir(), ".ollama/models");
const dest = process.argv[2];
const dir = "manifests/registry.ollama.ai/library/deepseek-r1";
mkdirSync(join(dest, dir), { recursive: true });
mkdirSync(join(dest, "blobs"));
copyFileSync(join(src, dir, "8b"), join(dest, dir, "8b"));
const manifest = JSON.parse(readFileSync(join(dest, dir, "8b")));
for (const { digest } of [manifest.config, ...manifest.layers]) {
  if (!/^sha256:[a-f0-9]{64}$/.test(digest)) throw Error("Invalid manifest");
  const file = join("blobs", digest.replace(":", "-"));
  linkSync(join(src, file), join(dest, file));
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(join(dest, file))) hash.update(chunk);
  if ("sha256:" + hash.digest("hex") !== digest) throw Error("Invalid weights");
}
