// Run from the built workspace, with an empty destination outside the checkout.
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, dirname, join, relative, resolve, sep } from "node:path";

const source = process.cwd();
if (!process.argv[2]) throw new Error("Provide a new runtime directory");
const output = resolve(process.argv[2]);
if (output === source || output.startsWith(source + sep)) {
  throw new Error("Stage outside the build workspace");
}
mkdirSync(output);
const filter = ["--filter", "@prood/server...", "--filter", "@prood/worker..."];
const workspaces = JSON.parse(execFileSync("pnpm", [
  ...filter, "list", "--depth", "-1", "--json",
], { encoding: "utf8" }));
const copy = (path, filter) => cpSync(path, join(output, path), { recursive: true, filter });

// Use the same frozen integrity pins and local archives as the build. pnpm
// creates relative links in a fresh tree without copying the build's store.
const inputs = ["pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs", "packages/vendor"];
for (const path of ["LICENSE", "package.json", ...inputs]) copy(path);
for (const { path } of workspaces) copy(relative(source, join(path, "package.json")));
execFileSync("pnpm", [...filter, "install", "--prod", "--offline", "--frozen-lockfile"], {
  cwd: output, stdio: "inherit",
});
for (const path of inputs) rmSync(join(output, path), { recursive: true });

for (const dir of [source, ...workspaces.map(pkg => pkg.path)]) {
  const file = join(output, relative(source, dir), "package.json");
  const pkg = JSON.parse(readFileSync(file, "utf8"));
  delete pkg.devDependencies;
  delete pkg.pnpm;
  writeFileSync(file, JSON.stringify(pkg, null, 2) + "\n");
}

for (const { path } of workspaces) {
  const dist = relative(source, join(path, "dist"));
  copy(dist, (file) => basename(file) !== "browser" && !/\.(?:map|ts|tsbuildinfo)$/.test(file));
}
copy("apps/web/dist", (file) =>
  !file.endsWith(".map") && !["types", "metafile.json", "tsconfig.tsbuildinfo"].includes(basename(file)));

// The browser bundles still contain these libraries even though the server
// no longer installs separate copies. Ship their notices alongside the app.
const { inputs: bundled } = JSON.parse(readFileSync("apps/web/dist/metafile.json", "utf8"));
const libraries = new Set();
for (const input of Object.keys(bundled)) {
  const dir = input.match(/^.*\/node_modules\/(?:@[^/]+\/)?[^/]+(?=\/)/)?.[0];
  if (dir) libraries.add(resolve("apps/web", dir));
}
for (const dir of libraries) {
  const { name, version } = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  for (const file of readdirSync(dir)) {
    if (/^(license|notice|copyright)/i.test(file)) {
      cpSync(join(dir, file), join(output, "licenses", name + "@" + version, file), { recursive: true });
    }
  }
}

// Keep the actual SQLite binding selected by this image's Node, including
// the locally compiled fallback when no platform prebuild exists.
const require = createRequire(join(output, "packages/persistence/sqlite/package.json"));
const sqlite = dirname(require.resolve("better-sqlite3/package.json"));
if (!sqlite.startsWith(output + sep)) throw new Error("SQLite resolved outside staging");
const Database = require("better-sqlite3");
new Database(":memory:").close();
const binding = Object.keys(require.cache).find(
  path => path.startsWith(sqlite + sep) && path.endsWith(".node"),
);
if (!binding) throw new Error("SQLite native binding not found");
for (const dir of ["src", "deps", "build", "prebuilds"]) {
  const path = join(sqlite, dir);
  if (!binding.startsWith(path + sep)) rmSync(path, { recursive: true, force: true });
  else for (const entry of readdirSync(path)) {
    const child = join(path, entry);
    if (child !== binding && !binding.startsWith(child + sep)) rmSync(child, { recursive: true });
  }
}
