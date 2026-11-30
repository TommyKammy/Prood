import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  brotliCompressSync,
  constants as zlibConstants,
  gzipSync,
} from "node:zlib";

const rootDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const maxGzipBytes = Number(process.env.PROOD_SHELL_MAX_GZIP_BYTES ?? 16384);
const targetGzipBytes = Number(process.env.PROOD_SHELL_TARGET_GZIP_BYTES ?? 12288);
const stage3TargetNote =
  "Stage 3 target: keep the eager shell critical path at or below 12,288 B gzip; Stage 2 hard gate is 16,384 B.";
const distDir = resolve(rootDir, "apps/web/dist");
const metafilePath = resolve(distDir, "metafile.json");
const manifestPath = resolve(distDir, "asset-manifest.json");

for (const required of [metafilePath, manifestPath]) {
  if (!existsSync(required)) {
    console.error(`Missing web build artifact: ${required}. Run pnpm build first.`);
    process.exit(1);
  }
}

const metafile = JSON.parse(readFileSync(metafilePath, "utf8"));
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const outputs = metafile.outputs ?? {};

const requiredManifestKeys = [
  "shellJs",
  "shellCss",
  "viewsCss",
  "defaultLocale",
  "defaultCatalogAsset",
  "hashedAssets",
];
for (const key of requiredManifestKeys) {
  if (!(key in manifest)) {
    console.error(`asset-manifest.json is missing "${key}".`);
    process.exit(1);
  }
}

const entryKey =
  Object.keys(outputs).find((key) =>
    outputs[key]?.entryPoint?.endsWith("src/shell-entry.ts"),
  ) ?? Object.keys(outputs).find((key) => `/${key.replace(/^dist\//, "")}` === manifest.shellJs);

if (!entryKey) {
  console.error("Missing shell entry output in apps/web/dist/metafile.json.");
  process.exit(1);
}

const entryUrl = `/${entryKey.replace(/^dist\//, "")}`;
if (manifest.shellJs !== entryUrl) {
  console.error(
    `Manifest shellJs (${manifest.shellJs}) does not match the built shell entry (${entryUrl}).`,
  );
  process.exit(1);
}

function eagerOutputKeys(metafileData, entry) {
  const visited = new Set([entry]);
  const queue = [entry];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const imported of metafileData.outputs[current]?.imports ?? []) {
      if (
        imported.kind !== "dynamic-import" &&
        imported.path &&
        !visited.has(imported.path)
      ) {
        visited.add(imported.path);
        queue.push(imported.path);
      }
    }
  }
  return Array.from(visited);
}

const eagerKeys = eagerOutputKeys(metafile, entryKey).filter((key) =>
  key.endsWith(".js"),
);

const distPathFromUrl = (url) =>
  resolve(distDir, String(url).replace(/^\//, ""));

const assets = [
  { name: "index.html", path: resolve(distDir, "index.html") },
  ...eagerKeys.map((key) => ({
    name: key.replace(/^dist\//, ""),
    path: resolve(rootDir, "apps/web", key),
  })),
  { name: manifest.shellCss.replace(/^\//, ""), path: distPathFromUrl(manifest.shellCss) },
];

for (const asset of assets) {
  if (!existsSync(asset.path)) {
    console.error(`Missing web asset: ${asset.path}. Run pnpm build first.`);
    process.exit(1);
  }
}

const catalogInputs = [
  "src/i18n/shell-en.ts",
  "src/i18n/views-en.ts",
  "src/i18n/en.ts",
  "src/i18n/shell-ja.ts",
  "src/i18n/views-ja.ts",
  "src/i18n/ja.ts",
];

const catalogBreakdown = [];
for (const input of catalogInputs) {
  let bytesInOutput = 0;
  const includedIn = [];
  for (const key of eagerKeys) {
    for (const [inputPath, entry] of Object.entries(outputs[key]?.inputs ?? {})) {
      const matches =
        inputPath === input || inputPath.endsWith(`/${input}`);
      if (!matches || !entry || entry.bytesInOutput <= 0) continue;
      bytesInOutput += entry.bytesInOutput;
      includedIn.push(`/${key.replace(/^dist\//, "")}`);
    }
  }
  if (bytesInOutput > 0) {
    catalogBreakdown.push({ input, bytesInOutput, includedIn });
  }
}

const requiredCatalogInput = "src/i18n/shell-en.ts";
const shellCatalog = catalogBreakdown.find(
  (entry) => entry.input === requiredCatalogInput,
);
if (!shellCatalog || shellCatalog.bytesInOutput <= 0) {
  console.error(
    `Default locale catalog ${requiredCatalogInput} is not present in the eager shell critical path.`,
  );
  process.exit(1);
}

const fullCatalogEager = catalogBreakdown.find(
  (entry) => entry.input === "src/i18n/en.ts",
);
if (fullCatalogEager) {
  console.error(
    `Full English catalog (src/i18n/en.ts, ${fullCatalogEager.bytesInOutput} B) leaked into the eager shell critical path.`,
  );
  process.exit(1);
}

const report = assets.map((asset) => {
  const buf = readFileSync(asset.path);
  const gz = gzipSync(buf, { level: 9 });
  const br = brotliCompressSync(buf, {
    params: {
      [zlibConstants.BROTLI_PARAM_QUALITY]: zlibConstants.BROTLI_MAX_QUALITY,
    },
  });
  return {
    asset: asset.name,
    rawBytes: buf.byteLength,
    gzipBytes: gz.byteLength,
    brotliBytes: br.byteLength,
  };
});

const totals = report.reduce(
  (acc, item) => ({
    asset: "TOTAL",
    rawBytes: acc.rawBytes + item.rawBytes,
    gzipBytes: acc.gzipBytes + item.gzipBytes,
    brotliBytes: acc.brotliBytes + item.brotliBytes,
  }),
  { asset: "TOTAL", rawBytes: 0, gzipBytes: 0, brotliBytes: 0 },
);

const withinMax = totals.gzipBytes <= maxGzipBytes;
const withinTarget = totals.gzipBytes <= targetGzipBytes;

console.log(
  JSON.stringify(
    {
      maxGzipBytes,
      targetGzipBytes,
      stage3TargetNote,
      defaultLocale: manifest.defaultLocale,
      defaultLocaleCatalog: {
        locale: manifest.defaultLocale,
        requiredInput: requiredCatalogInput,
        included: true,
        defaultCatalogAsset: manifest.defaultCatalogAsset,
        inputs: catalogBreakdown,
        totalBytesInEagerJs: catalogBreakdown.reduce(
          (sum, entry) => sum + entry.bytesInOutput,
          0,
        ),
      },
      assetManifest: {
        shellJs: manifest.shellJs,
        shellCss: manifest.shellCss,
        viewsCss: manifest.viewsCss,
        hashedAssetCount: manifest.hashedAssets.length,
      },
      shellTransfer: [...report, totals],
      withinTarget,
      withinMax,
    },
    null,
    2,
  ),
);

if (!withinMax) {
  console.error(
    `Shell transfer budget exceeded: ${totals.gzipBytes} gzip bytes > ${maxGzipBytes} max bytes`,
  );
  process.exit(1);
}
