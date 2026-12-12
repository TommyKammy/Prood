// Inspect the actual pnpm installation, including optional peers that are
// absent from the application's declared dependency list.
import { readFileSync, readdirSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const root = realpathSync(resolve(process.argv[2] ?? "."));
const inventory = process.argv[3] === "--inventory";
const forbidden = /^(?:@(?:vitest|playwright|esbuild|rollup|vitejs)\/|(?:vitest|vite|happy-dom|esbuild|rollup|typescript|playwright|playwright-core|echarts|gridstack|@nobita\/element|@timelinekit\/element)$)/;
const packages = new Set();
let bytes = 0;
let moduleBytes = 0;
let brokenLinks = 0;
function inspect(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isSymbolicLink()) {
      let target;
      try {
        target = realpathSync(path);
      } catch (error) {
        if (!inventory || error.code !== "ENOENT") throw error;
        brokenLinks++;
        continue;
      }
      if (!target.startsWith(root + sep)) throw new Error("External link: " + path);
      continue;
    }
    if (entry.isDirectory()) {
      inspect(path);
      continue;
    }
    const size = statSync(path).size;
    bytes += size;
    const name = relative(root, path).split(sep).join("/");
    if (name.includes("node_modules/")) moduleBytes += size;
    else if (!inventory && /\.(ts|tsbuildinfo|map|tgz)$/.test(name)) {
      throw new Error("Unexpected build file: " + name);
    }
    if (entry.name !== "package.json") continue;
    if (!/\/node_modules\/(?:@[^/]+\/)?[^/]+\/package.json$/.test("/" + name)) continue;
    const pkg = JSON.parse(readFileSync(path, "utf8"));
    if (!inventory && forbidden.test(pkg.name)) throw new Error("Unexpected runtime dependency: " + pkg.name);
    packages.add(pkg.name + "@" + pkg.version);
  }
}
inspect(root);
if (!inventory) {
  for (const app of ["server", "worker"]) {
    await import(pathToFileURL(join(root, "apps", app, "dist/index.js")));
  }
}
console.log(JSON.stringify({
  runtimeBytes: bytes,
  moduleBytes,
  brokenLinks,
  externalPackageVersions: packages.size,
  ...(inventory ? { packages: [...packages].sort() } : {}),
}));
