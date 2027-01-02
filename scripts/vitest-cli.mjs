import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

// Use the declared binary: Vitest 4 no longer exports its CLI as a subpath.
const require = createRequire(import.meta.url);
const manifest = require.resolve("vitest/package.json");
export const vitest = resolve(dirname(manifest), require(manifest).bin.vitest);
