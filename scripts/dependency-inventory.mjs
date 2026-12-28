// Run at workspace root after build and package-runtime. See docs/phase33-g4-dependency-inventory.md.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";

const runtime = process.argv[2];
if (!runtime) throw new Error("Usage: node scripts/dependency-inventory.mjs <staged runtime>");
const read = path => JSON.parse(readFileSync(path, "utf8"));
const pnpm = (...args) => JSON.parse(execFileSync("pnpm", [...args, "--json"], { maxBuffer: 16 * 1024 ** 2 }));
const key = pkg => pkg.name + "@" + pkg.version;
const inventory = new Map();
function record(id) {
  if (!inventory.has(id)) inventory.set(id, { id, all: false, prod: false, runtime: false, web: false });
  return inventory.get(id);
}
for (const scope of ["all", "prod"]) {
  const groups = pnpm("licenses", "list", ...(scope === "prod" ? ["--prod"] : []));
  for (const [license, entries] of Object.entries(groups)) {
    for (const { name, versions } of entries) {
      for (const version of versions) {
        const row = record(key({ name, version }));
        if (row.license && row.license !== license) throw new Error("Conflicting licenses for " + row.id);
        row[scope] = true;
        row.license = license;
      }
    }
  }
}

function inspect(dir) {
  for (const file of readdirSync(dir, { withFileTypes: true })) {
    if (file.isDirectory()) inspect(join(dir, file.name));
    if (!file.isFile() || file.name !== "package.json") continue;
    const path = join(dir, file.name);
    const name = "/" + relative(runtime, path).split(sep).join("/");
    if (/\/node_modules\/(?:@[^/]+\/)?[^/]+\/package.json$/.test(name)) record(key(read(path))).runtime = true;
  }
}
inspect(runtime);
const meta = read("apps/web/dist/metafile.json");
const roots = new Set();
for (const output of Object.values(meta.outputs)) {
  for (const [input, { bytesInOutput }] of Object.entries(output.inputs)) {
    if (!bytesInOutput || !input.includes("node_modules/")) continue;
    const root = input.match(/^(?:.*\/)?node_modules\/(?:@[^/]+\/)?[^/]+\//)?.[0];
    if (!root) throw new Error("Unrecognized bundle input: " + input);
    roots.add(root);
  }
}
for (const root of roots) record(key(read(join("apps/web", root, "package.json")))).web = true;

const workspaces = pnpm("-r", "list", "--depth", "-1").map(({ path }) => {
  const { name, dependencies = {}, devDependencies = {}, optionalDependencies = {}, peerDependencies = {} } = read(join(path, "package.json"));
  return { name, path: relative(".", path) || ".", dependencies, devDependencies, optionalDependencies, peerDependencies };
});
const vendor = "packages/vendor";
const lock = readFileSync("pnpm-lock.yaml", "utf8");
const locked = new Map();
for (const line of lock.split("\n")) {
  if (!line.includes("tarball: file:packages/vendor/")) continue;
  const file = line.match(/tarball: file:packages\/vendor\/([^, }]+\.tgz)/)?.[1];
  const digest = line.match(/integrity: sha512-([^, }]+)/)?.[1];
  if (!file || !digest || locked.has(file)) throw new Error("Check vendor lock format: " + line);
  locked.set(file, digest);
}
const upstream = new Map();
for (const file of readdirSync(vendor).filter(f => f.endsWith("-UPSTREAM.json"))) {
  const { packages, commit, repository } = read(join(vendor, file));
  for (const pkg of packages) {
    if (upstream.has(pkg.tarball)) throw new Error("Duplicate upstream record: " + pkg.tarball);
    upstream.set(pkg.tarball, { ...pkg, commit, repository });
  }
}
const archives = [...new Set([...locked.keys(), ...upstream.keys()])].sort().map(file => {
  const bytes = readFileSync(join(vendor, file));
  const pkg = upstream.get(file);
  return {
    file, id: pkg && key(pkg), commit: pkg?.commit, repository: pkg?.repository,
    upstreamMatch: !!pkg && createHash("sha256").update(bytes).digest("hex") === pkg.sha256,
    lockMatch: locked.has(file) && createHash("sha512").update(bytes).digest("base64") === locked.get(file),
  };
});
const packages = [...inventory.values()].sort((a, b) => a.id.localeCompare(b.id, "en"));
const counts = {};
for (const field of ["all", "prod", "runtime", "web"]) {
  counts[field] = packages.filter(p => p[field]).length;
  if (!counts[field]) throw new Error("Empty inventory: " + field);
}
const shipped = packages.filter(p => p.runtime || p.web);
counts.shipped = shipped.length;
counts.onlyInAll = packages.filter(p => p.all && !p.prod && !p.runtime && !p.web).length;
const differences = {
  shippedOutsideProd: shipped.filter(p => !p.prod).map(p => p.id),
  prodOutsideShipment: packages.filter(p => p.prod && !p.runtime && !p.web).map(p => p.id),
  missingFromAll: packages.filter(p => !p.all).map(p => p.id),
};
console.log(JSON.stringify({ counts, differences, workspaces, archives, packages }, null, 2));
