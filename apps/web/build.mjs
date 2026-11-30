import {
  copyFileSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = dirname(fileURLToPath(import.meta.url));
const distDir = resolve(__dirname, "dist");
const assetsDir = resolve(distDir, "assets");
const cwd = process.cwd();

mkdirSync(distDir, { recursive: true });
mkdirSync(assetsDir, { recursive: true });
rmSync(resolve(distDir, "chunks"), { recursive: true, force: true });
rmSync(resolve(distDir, "shell.js.map"), { force: true });
rmSync(assetsDir, { recursive: true, force: true });
mkdirSync(assetsDir, { recursive: true });

async function buildCss(entryName, relativeEntry) {
  const result = await esbuild.build({
    entryPoints: { [entryName]: resolve(__dirname, relativeEntry) },
    bundle: true,
    minify: true,
    outdir: assetsDir,
    entryNames: `${entryName}-[hash]`,
    metafile: true,
  });
  const outputKey = Object.keys(result.metafile.outputs).find((key) =>
    key.endsWith(".css"),
  );
  if (!outputKey) {
    throw new Error(`Missing CSS output for ${relativeEntry}`);
  }
  return resolve(cwd, outputKey);
}

// CSS is built first so the hashed views stylesheet path can be embedded in
// the shell JS as a build-time constant (no inline script, CSP-safe).
const shellCssPath = await buildCss("shell", "src/styles.css");
const viewsCssPath = await buildCss("views", "src/styles-views.css");
const shellCssName = basename(shellCssPath);
const viewsCssName = basename(viewsCssPath);
const shellCssUrl = `/assets/${shellCssName}`;
const viewsCssUrl = `/assets/${viewsCssName}`;

const jsResult = await esbuild.build({
  entryPoints: { shell: resolve(__dirname, "src/shell-entry.ts") },
  bundle: true,
  splitting: true,
  format: "esm",
  platform: "browser",
  target: ["es2022"],
  minify: true,
  sourcemap: true,
  metafile: true,
  outdir: distDir,
  entryNames: "assets/[name]-[hash]",
  chunkNames: "chunks/[name]-[hash]",
  define: {
    __PROOD_VIEWS_CSS_PATH__: JSON.stringify(viewsCssUrl),
  },
});

const outputs = jsResult.metafile.outputs;
const shellEntryKey = Object.keys(outputs).find((key) =>
  outputs[key]?.entryPoint?.endsWith("src/shell-entry.ts"),
);
if (!shellEntryKey) {
  throw new Error("Missing shell entry output in esbuild metafile.");
}

function urlForMetaKey(key) {
  return `/${key.replace(/^dist\//, "").replace(/\\/g, "/")}`;
}

function eagerOutputKeys(metafile, entryKey) {
  const visited = new Set([entryKey]);
  const queue = [entryKey];
  while (queue.length > 0) {
    const current = queue.shift();
    for (const imported of metafile.outputs[current]?.imports ?? []) {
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

const eagerKeys = eagerOutputKeys(jsResult.metafile, shellEntryKey);
const defaultCatalogOutput = eagerKeys.find((key) =>
  Object.keys(outputs[key]?.inputs ?? {}).some(
    (input) =>
      input === "src/i18n/shell-en.ts" ||
      input.endsWith("/src/i18n/shell-en.ts"),
  ),
);
if (!defaultCatalogOutput) {
  throw new Error(
    "Default locale catalog (src/i18n/shell-en.ts) missing from eager shell outputs.",
  );
}

const shellJsUrl = urlForMetaKey(shellEntryKey);
const hashedAssets = Array.from(
  new Set([
    shellJsUrl,
    shellCssUrl,
    viewsCssUrl,
    ...Object.keys(outputs)
      .filter((key) => key.endsWith(".js"))
      .map(urlForMetaKey)
      .sort(),
  ]),
).sort();

writeFileSync(
  resolve(distDir, "metafile.json"),
  JSON.stringify(jsResult.metafile, null, 2),
);

writeFileSync(
  resolve(distDir, "asset-manifest.json"),
  JSON.stringify(
    {
      shellJs: shellJsUrl,
      shellCss: shellCssUrl,
      viewsCss: viewsCssUrl,
      defaultLocale: "en",
      defaultCatalogAsset: urlForMetaKey(defaultCatalogOutput),
      hashedAssets,
    },
    null,
    2,
  ),
);

// Compatibility copies at stable root paths. The shell bundle lives in
// `assets/`, so its relative `../chunks/...` imports must be rebased when the
// content is copied to `dist/shell.js`.
const shellJsContents = readFileSync(resolve(cwd, shellEntryKey), "utf8");
const shellMapName = `${basename(shellEntryKey)}.map`;
writeFileSync(
  resolve(distDir, "shell.js"),
  shellJsContents
    .replaceAll("../chunks/", "./chunks/")
    .replace(
      `//# sourceMappingURL=${shellMapName}`,
      `//# sourceMappingURL=assets/${shellMapName}`,
    ),
);
copyFileSync(shellCssPath, resolve(distDir, "shell.css"));

const publicHtml = readFileSync(resolve(__dirname, "public/index.html"), "utf8");
const hashedHtml = publicHtml
  .replaceAll('href="/shell.css"', `href="${shellCssUrl}"`)
  .replaceAll('src="/shell.js"', `src="${shellJsUrl}"`);
writeFileSync(resolve(distDir, "index.html"), hashedHtml);

await esbuild.build({
  entryPoints: [resolve(__dirname, "src/automation.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  outfile: resolve(distDir, "automation.js"),
});
copyFileSync(
  resolve(__dirname, "public/automation.html"),
  resolve(distDir, "automation.html"),
);

await esbuild.build({
  entryPoints: [resolve(__dirname, "src/automation-studio.ts")],
  bundle: true,
  format: "esm",
  platform: "browser",
  target: "es2022",
  minify: true,
  outfile: resolve(distDir, "studio.js"),
});
copyFileSync(
  resolve(__dirname, "public/automation-studio.html"),
  resolve(distDir, "studio.html"),
);
