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
const featureCss = {};
for (const name of ["schedule", "knowledge", "portfolio", "board", "messages"]) {
  const path = await buildCss(name, `src/styles-${name}-lazy.css`);
  featureCss[name] = `/assets/${basename(path)}`;
}
const shellCssName = basename(shellCssPath);
const viewsCssName = basename(viewsCssPath);
const shellCssUrl = `/assets/${shellCssName}`;
const viewsCssUrl = `/assets/${viewsCssName}`;

/**
 * Loads a TypeScript catalog module in-memory so build-time validation sees
 * exactly the same object the browser bundle will ship.
 */
async function loadCatalogModule(relativeEntry) {
  const result = await esbuild.build({
    entryPoints: [resolve(__dirname, relativeEntry)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    target: ["node22"],
  });
  const output = result.outputFiles?.[0]?.text;
  if (!output) {
    throw new Error(`Could not evaluate catalog module ${relativeEntry}`);
  }
  const dataUrl = `data:text/javascript;base64,${Buffer.from(output).toString(
    "base64",
  )}`;
  return import(dataUrl);
}

function placeholderSet(value) {
  return new Set(
    Array.from(value.matchAll(/\{([a-zA-Z0-9_]+)\}/g), (match) => match[1]),
  );
}

function assertSameCatalogKeys(label, source, translated) {
  const sourceKeys = Object.keys(source);
  const translatedKeys = Object.keys(translated);
  const missing = sourceKeys.filter((key) => !(key in translated));
  const extra = translatedKeys.filter((key) => !(key in source));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `${label}: key mismatch (missing: ${missing.join(", ") || "none"}; extra: ${extra.join(", ") || "none"})`,
    );
  }
  for (const key of sourceKeys) {
    const sourceValue = source[key];
    const translatedValue = translated[key];
    if (typeof sourceValue !== "string" || sourceValue.trim() === "") {
      throw new Error(`${label}: empty source message for "${key}"`);
    }
    if (typeof translatedValue !== "string" || translatedValue.trim() === "") {
      throw new Error(`${label}: empty translation for "${key}"`);
    }
    const sourcePlaceholders = placeholderSet(sourceValue);
    const translatedPlaceholders = placeholderSet(translatedValue);
    const missingPlaceholders = [...sourcePlaceholders].filter(
      (name) => !translatedPlaceholders.has(name),
    );
    const extraPlaceholders = [...translatedPlaceholders].filter(
      (name) => !sourcePlaceholders.has(name),
    );
    if (missingPlaceholders.length > 0 || extraPlaceholders.length > 0) {
      throw new Error(
        `${label}: placeholder mismatch for "${key}" (missing: ${missingPlaceholders.join(", ") || "none"}; extra: ${extraPlaceholders.join(", ") || "none"})`,
      );
    }
  }
}

function assertComposedCatalog(label, composed, parts) {
  const expectedKeys = new Set(parts.flatMap((part) => Object.keys(part)));
  const missing = [...expectedKeys].filter((key) => !(key in composed));
  if (missing.length > 0) {
    throw new Error(
      `${label}: composed catalog is missing keys (${missing.join(", ")})`,
    );
  }
  for (const value of Object.values(composed)) {
    if (typeof value !== "string" || value.trim() === "") {
      throw new Error(`${label}: composed catalog contains an empty message`);
    }
  }
}

const [
  shellEnCatalog,
  shellJaCatalog,
  viewsEnCatalog,
  viewsJaCatalog,
  fullEnCatalog,
  fullJaCatalog,
] = await Promise.all([
  loadCatalogModule("src/i18n/shell-en.ts"),
  loadCatalogModule("src/i18n/shell-ja.ts"),
  loadCatalogModule("src/i18n/views-en.ts"),
  loadCatalogModule("src/i18n/views-ja.ts"),
  loadCatalogModule("src/i18n/en.ts"),
  loadCatalogModule("src/i18n/ja.ts"),
]).then((modules) => [
  modules[0].shellEnMessages,
  modules[1].shellJaMessages,
  modules[2].viewsEnMessages,
  modules[3].viewsJaMessages,
  modules[4].enMessages,
  modules[5].jaMessages,
]);

assertSameCatalogKeys("shell-en ↔ shell-ja", shellEnCatalog, shellJaCatalog);
assertSameCatalogKeys("views-en ↔ views-ja", viewsEnCatalog, viewsJaCatalog);
assertComposedCatalog(
  "en.ts",
  fullEnCatalog,
  [shellEnCatalog, viewsEnCatalog],
);
assertComposedCatalog(
  "ja.ts",
  fullJaCatalog,
  [shellJaCatalog, viewsJaCatalog],
);

async function buildLocaleCatalog(locale, relativeEntry) {
  const result = await esbuild.build({
    charset: "utf8",
    entryPoints: {
      [`locale-${locale}`]: resolve(__dirname, relativeEntry),
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    target: ["es2022"],
    minify: true,
    outdir: assetsDir,
    entryNames: `locale-${locale}-[hash]`,
    metafile: true,
  });
  const outputKey = Object.keys(result.metafile.outputs).find((key) =>
    key.endsWith(".js"),
  );
  if (!outputKey) {
    throw new Error(`Missing locale catalog output for ${locale}`);
  }
  return urlForMetaKey(outputKey);
}

const jsResult = await esbuild.build({
  entryPoints: { shell: resolve(__dirname, "src/shell-entry.ts") },
  bundle: true,
  splitting: true,
  charset: "utf8",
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
    __PROOD_FEATURE_CSS__: JSON.stringify(featureCss),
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
const [enCatalogUrl, jaCatalogUrl] = await Promise.all([
  buildLocaleCatalog("en", "src/i18n/en.ts"),
  buildLocaleCatalog("ja", "src/i18n/ja.ts"),
]);
const hashedAssets = Array.from(
  new Set([
    shellJsUrl,
    shellCssUrl,
    viewsCssUrl,
    ...Object.values(featureCss),
    enCatalogUrl,
    jaCatalogUrl,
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
      featureCss,
      defaultLocale: "en",
      defaultCatalogAsset: urlForMetaKey(defaultCatalogOutput),
      localeCatalogs: {
        en: enCatalogUrl,
        ja: jaCatalogUrl,
      },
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

copyFileSync(resolve(__dirname, "public/favicon.ico"), resolve(distDir, "favicon.ico"));

const publicHtml = readFileSync(resolve(__dirname, "public/index.html"), "utf8");
// connectedCallback imports the workspace immediately. Start its fetch during
// HTML parsing and take one small shared request off the next network wave.
const workspaceKey = Object.keys(outputs).find(
  key => outputs[key].entryPoint === "src/shell-workspace.ts",
);
if (!workspaceKey) throw new Error("Missing workspace entry");
const shared = eagerOutputKeys(jsResult.metafile, workspaceKey)
  .filter(key => key !== workspaceKey && !eagerKeys.includes(key) &&
    outputs[key]?.bytes < 1024 && outputs[key].imports.length === 0)
  .sort((a, b) => outputs[a].bytes - outputs[b].bytes)[0];
const preload = [workspaceKey, shared].filter(Boolean)
  .map(key => `<link rel="modulepreload" href="${urlForMetaKey(key)}" />`)
  .join("\n    ");
const hashedHtml = publicHtml
  .replace("</head>", `  ${preload}\n  </head>`)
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
