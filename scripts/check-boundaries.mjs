import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const DEFAULT_ROOT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const NODE_BUILTIN_SET = new Set(
  builtinModules.flatMap((mod) =>
    mod.startsWith("node:") ? [mod, mod.slice(5)] : [mod, `node:${mod}`],
  ),
);

const SOURCE_EXTENSIONS = [".ts", ".mts", ".tsx", ".js", ".mjs", ".cjs"];

const INTEGRATION_DB_FORBIDDEN = [
  "pg",
  "better-sqlite3",
  "@prood/persistence-sqlite",
  "@prood/persistence-postgres",
];

// A browser-safe module must not pull in a feature's Node.js server half.
const FEATURE_SERVER_IMPORT_RULES = [
  /(?:^|\/)server(?:\/|$)/,
  /^@prood\/feature-[^/]+-server(?:\/|$)/,
  /^@prood\/feature-[^/]+\/server(?:\/|$)/,
];

// A server module must not pull in @prood/web or a feature's browser half.
const FEATURE_BROWSER_IMPORT_RULES = [
  /(?:^|\/)browser(?:\/|$)/,
  /^@prood\/feature-[^/]+-browser(?:\/|$)/,
  /^@prood\/feature-[^/]+\/browser(?:\/|$)/,
];

const WORKER_FORBIDDEN = [
  "@draflow/host-conformance",
  "@prood/web",
  "@nobita/element",
  "@timelinekit/element",
  /(?:^|\/)apps\/web(?:\/|$)/,
  ...FEATURE_BROWSER_IMPORT_RULES,
];

const RETRACED_EXTRA_FORBIDDEN = [
  "@prood/web",
  "@nobita/element",
  "@timelinekit/element",
  ...FEATURE_BROWSER_IMPORT_RULES,
];

function isNodeBuiltin(spec) {
  if (spec.startsWith("node:")) {
    return true;
  }
  const top = spec.split("/")[0];
  return NODE_BUILTIN_SET.has(spec) || (top ? NODE_BUILTIN_SET.has(top) : false);
}

function matchesRule(spec, rule) {
  if (rule === "NODE_BUILTIN") {
    return isNodeBuiltin(spec);
  }
  if (typeof rule === "string") {
    return spec === rule || spec.startsWith(`${rule}/`);
  }
  return rule.test(spec);
}

function normalizePath(filePath) {
  return filePath.replace(/\\/g, "/");
}

function collectFiles(dir, predicate) {
  const results = [];
  if (!existsSync(dir)) {
    return results;
  }
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") {
      continue;
    }
    const fullPath = join(dir, entry);
    const st = statSync(fullPath);
    if (st.isDirectory()) {
      results.push(...collectFiles(fullPath, predicate));
    } else if (predicate(fullPath)) {
      results.push(fullPath);
    }
  }
  return results;
}

function listDirectories(dir) {
  if (!existsSync(dir)) {
    return [];
  }
  return readdirSync(dir).filter((entry) => statSync(join(dir, entry)).isDirectory());
}

function extractImports(source, filePath) {
  const imports = [];
  const sourceFile = ts.createSourceFile(
    filePath,
    source,
    ts.ScriptTarget.Latest,
    true,
  );

  function push(spec, kind) {
    imports.push({ spec, kind });
  }

  function visit(node) {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      push(node.moduleSpecifier.text, "static");
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      push(node.moduleSpecifier.text, "static");
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      push(node.moduleReference.expression.text, "static");
    } else if (ts.isCallExpression(node)) {
      const expr = node.expression;
      const firstArg = node.arguments[0];
      const isDynamicImport = expr.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(expr) && expr.text === "require";
      if (
        (isDynamicImport || isRequire) &&
        firstArg &&
        ts.isStringLiteralLike(firstArg)
      ) {
        push(firstArg.text, isDynamicImport ? "dynamic" : "static");
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return imports;
}

function isSourceFile(filePath) {
  return SOURCE_EXTENSIONS.some((ext) => filePath.endsWith(ext));
}

function classifyFeatureImport(spec) {
  const normalized = normalizePath(spec);

  const packagesMatch = normalized.match(
    /(?:^|\/)packages\/features\/[^/]+\/(browser|server)(?:\/|$)/,
  );
  if (packagesMatch) {
    return packagesMatch[1];
  }

  const packageMatch = normalized.match(
    /^@prood\/feature-[^/]+-(browser|server)(?:\/|$)/,
  );
  if (packageMatch) {
    return packageMatch[1];
  }

  const subpathMatch = normalized.match(
    /^@prood\/feature-[^/]+\/(browser|server)(?:\/|$)/,
  );
  if (subpathMatch) {
    return subpathMatch[1];
  }

  return null;
}

function classifyBundledFeaturePath(inputPath) {
  const normalized = normalizePath(inputPath);

  const packagesMatch = normalized.match(
    /(?:^|\/)packages\/features\/[^/]+\/(browser|server)(?:\/|$)/,
  );
  if (packagesMatch) {
    return packagesMatch[1];
  }

  const packageMatch = normalized.match(
    /(?:^|\/)@prood\/feature-[^/]+-(browser|server)(?:\/|$)/,
  );
  if (packageMatch) {
    return packageMatch[1];
  }

  return null;
}

function isShellOutput(key, output) {
  const normalizedKey = normalizePath(key);
  if (/(?:^|\/)shell\.js$/.test(normalizedKey)) {
    return true;
  }
  if (/(?:^|\/)(?:assets\/)?shell-[^/]+\.js$/.test(normalizedKey)) {
    return true;
  }

  const entryPoint = normalizePath(output?.entryPoint ?? "");
  return /(?:^|\/)src\/(?:index|shell-entry)\.ts$/.test(entryPoint);
}

/**
 * Run all repository boundary checks.
 *
 * @param {string} [rootDir]
 * @param {{ skipWebDist?: boolean }} [options]
 * @returns {{ ok: boolean, errors: string[] }}
 */
export function checkBoundaries(rootDir = DEFAULT_ROOT_DIR, options = {}) {
  const resolvedRoot = resolve(rootDir);
  const skipWebDist = options.skipWebDist === true;
  const errors = [];

  function collectImportRecords(targetPath, excludeRelativePaths = new Set()) {
    const records = [];
    if (!existsSync(targetPath)) {
      return records;
    }
    const files = statSync(targetPath).isDirectory()
      ? collectFiles(targetPath, isSourceFile)
      : [targetPath];

    for (const file of files) {
      const rel = relative(resolvedRoot, file).replace(/\\/g, "/");
      if (excludeRelativePaths.has(rel)) {
        continue;
      }
      const source = readFileSync(file, "utf8");
      for (const imported of extractImports(source, file)) {
        records.push({ ...imported, rel });
      }
    }
    return records;
  }

  function assertNoForbiddenImports(
    targetPath,
    forbiddenList,
    label,
    excludeRelativePaths = new Set(),
  ) {
    for (const record of collectImportRecords(targetPath, excludeRelativePaths)) {
      for (const rule of forbiddenList) {
        if (matchesRule(record.spec, rule)) {
          errors.push(
            `[${label}] Forbidden import "${record.spec}" in ${record.rel}`,
          );
        }
      }
    }
  }

  function assertPackageJsonDepsClean(pkgJsonRel, forbiddenList, label) {
    const pkgPath = resolve(resolvedRoot, pkgJsonRel);
    if (!existsSync(pkgPath)) {
      return;
    }
    const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
    for (const field of [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = pkg[field];
      if (!deps) {
        continue;
      }
      for (const name of Object.keys(deps)) {
        for (const rule of forbiddenList) {
          if (matchesRule(name, rule)) {
            errors.push(
              `[${label}] Forbidden dependency "${name}" in ${pkgJsonRel} (${field})`,
            );
          }
        }
      }
    }
  }

  // 1. packages/domain must have zero runtime external dependencies
  const domainPkgPath = resolve(resolvedRoot, "packages/domain/package.json");
  if (existsSync(domainPkgPath)) {
    const domainPkg = JSON.parse(readFileSync(domainPkgPath, "utf8"));
    for (const field of [
      "dependencies",
      "optionalDependencies",
      "peerDependencies",
    ]) {
      const deps = domainPkg[field];
      if (deps && Object.keys(deps).length > 0) {
        errors.push(
          `[domain] package.json must not declare ${field}: ${JSON.stringify(deps)}`,
        );
      }
    }
  }

  // 2. packages/domain/src/** may only import relative modules
  for (const file of collectFiles(
    resolve(resolvedRoot, "packages/domain/src"),
    isSourceFile,
  )) {
    const rel = relative(resolvedRoot, file).replace(/\\/g, "/");
    const imports = extractImports(readFileSync(file, "utf8"), file);
    for (const { spec } of imports) {
      if (!spec.startsWith("./") && !spec.startsWith("../")) {
        errors.push(`[domain] Non-relative import "${spec}" in ${rel}`);
      }
    }
  }

  // 3. contracts & application must remain pure / Cloudflare-portable
  const portableForbiddenBase = [
    "@draflow/host-conformance",
    "NODE_BUILTIN",
    "pg",
    "better-sqlite3",
    "kysely",
    "better-auth",
    "@better-auth/oauth-provider",
    "fastmcp",
    "@modelcontextprotocol/sdk",
    "nodemailer",
    "@prood/integration-better-auth",
    "@prood/integration-email",
    "@prood/integration-fastmcp",
    "@prood/integration-mcp-sdk",
    "@prood/integration-llm",
    /^@prood\/integration-/,
    /^@prood\/persistence-/,
    "@prood/server",
    "@prood/web",
    "@nobita/element",
    "@timelinekit/element",
    "hono",
    "@hono/node-server",
  ];
  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/contracts/src"),
    [...portableForbiddenBase, "@prood/application"],
    "contracts",
  );
  assertPackageJsonDepsClean(
    "packages/contracts/package.json",
    [...portableForbiddenBase, "@prood/application"],
    "contracts-pkg",
  );

  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/application/src"),
    portableForbiddenBase,
    "application",
  );
  assertPackageJsonDepsClean(
    "packages/application/package.json",
    portableForbiddenBase,
    "application-pkg",
  );

  // 4. persistence/common must remain driver- and Node-free (Cloudflare D1 portability)
  const persistenceCommonForbidden = [
    "NODE_BUILTIN",
    "pg",
    "better-sqlite3",
    "@prood/persistence-sqlite",
    "@prood/persistence-postgres",
    "better-auth",
    "@better-auth/oauth-provider",
    "fastmcp",
    "@modelcontextprotocol/sdk",
    "nodemailer",
    "@prood/integration-better-auth",
    "@prood/integration-email",
    "@prood/integration-fastmcp",
    "@prood/integration-mcp-sdk",
    "@prood/integration-llm",
    /^@prood\/integration-/,
    "@prood/server",
    "@prood/web",
    "@nobita/element",
    "@timelinekit/element",
  ];
  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/persistence/common/src"),
    persistenceCommonForbidden,
    "persistence-common",
  );
  assertPackageJsonDepsClean(
    "packages/persistence/common/package.json",
    persistenceCommonForbidden,
    "persistence-common-pkg",
  );

  // 5. Integrations must not import raw DB drivers directly
  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/integrations"),
    INTEGRATION_DB_FORBIDDEN,
    "integrations",
  );

  // 6. apps/server/src/** (excluding explicit Node entrypoint apps/server/src/index.ts) must remain Cloudflare Workers portable
  const serverPortableForbidden = [
    "NODE_BUILTIN",
    "pg",
    "better-sqlite3",
    "kysely",
    "better-auth",
    "@better-auth/oauth-provider",
    "fastmcp",
    "@modelcontextprotocol/sdk",
    "nodemailer",
    "@prood/integration-better-auth",
    "@prood/integration-email",
    "@prood/integration-fastmcp",
    "@prood/integration-mcp-sdk",
    "@prood/integration-llm",
    /^@prood\/persistence-/,
    /^@prood\/integration-/,
    "@hono/node-server",
    "@prood/web",
    "@nobita/element",
    "@timelinekit/element",
  ];
  assertNoForbiddenImports(
    resolve(resolvedRoot, "apps/server/src"),
    serverPortableForbidden,
    "server-portable",
    new Set(["apps/server/src/index.ts"]),
  );

  // 7. apps/web/src/** must stay strictly browser-safe
  const webSrcForbidden = [
    "NODE_BUILTIN",
    "pg",
    "better-sqlite3",
    "kysely",
    "better-auth",
    "@better-auth/oauth-provider",
    "fastmcp",
    "@modelcontextprotocol/sdk",
    "nodemailer",
    "jose",
    "hono",
    "@hono/node-server",
    "@prood/application",
    /^@prood\/integration-/,
    /^@prood\/persistence-/,
    "@prood/server",
  ];
  assertNoForbiddenImports(
    resolve(resolvedRoot, "apps/web/src"),
    webSrcForbidden,
    "web-src",
  );
  assertPackageJsonDepsClean(
    "apps/web/package.json",
    webSrcForbidden,
    "web-pkg",
  );

  // 7b. apps/web/src/** may only load feature browser halves via dynamic import().
  // Feature server halves are forbidden both statically and dynamically.
  for (const record of collectImportRecords(resolve(resolvedRoot, "apps/web/src"))) {
    const featurePart = classifyFeatureImport(record.spec);
    if (featurePart === "server") {
      errors.push(
        `[web-src] Forbidden feature server import "${record.spec}" in ${record.rel} (static and dynamic imports are forbidden)`,
      );
    } else if (featurePart === "browser" && record.kind !== "dynamic") {
      errors.push(
        `[web-src] Forbidden static feature browser import "${record.spec}" in ${record.rel}; load browser features with dynamic import()`,
      );
    }
  }

  // 8. packages/features/<feature>/browser must stay browser-safe and
  // must never reach into the feature's server half.
  const browserFeatureForbidden = [
    "NODE_BUILTIN",
    "pg",
    "better-sqlite3",
    "kysely",
    "better-auth",
    "@better-auth/oauth-provider",
    "fastmcp",
    "@modelcontextprotocol/sdk",
    "nodemailer",
    "jose",
    "hono",
    "@hono/node-server",
    "@prood/application",
    /^@prood\/integration-/,
    /^@prood\/persistence-/,
    // FEATURE_SERVER_IMPORT_RULES also covers both "@prood/server" and
    // relative imports such as "../server/index.js".
    ...FEATURE_SERVER_IMPORT_RULES,
  ];
  const featureNames = listDirectories(
    resolve(resolvedRoot, "packages/features"),
  );
  for (const feature of featureNames) {
    assertNoForbiddenImports(
      resolve(resolvedRoot, "packages/features", feature, "browser"),
      browserFeatureForbidden,
      `feature-${feature}-browser`,
    );
    assertPackageJsonDepsClean(
      `packages/features/${feature}/browser/package.json`,
      browserFeatureForbidden,
      `feature-${feature}-browser-pkg`,
    );

    // 9. packages/features/<feature>/server must never depend on @prood/web
    // or the feature's browser half.
    const serverFeatureForbidden = [
      "@prood/web",
      "@nobita/element",
      "@timelinekit/element",
      ...FEATURE_BROWSER_IMPORT_RULES,
    ];
    assertNoForbiddenImports(
      resolve(resolvedRoot, "packages/features", feature, "server"),
      serverFeatureForbidden,
      `feature-${feature}-server`,
    );
    assertPackageJsonDepsClean(
      `packages/features/${feature}/server/package.json`,
      serverFeatureForbidden,
      `feature-${feature}-server-pkg`,
    );
  }

  // 10. apps/worker is a Node.js >= 22 runtime (ADR-0001): Node builtins, DB
  // drivers, application and integration packages are allowed, but browser
  // bundles and feature browser halves are not.
  assertNoForbiddenImports(
    resolve(resolvedRoot, "apps/worker/src"),
    WORKER_FORBIDDEN,
    "worker",
  );
  assertPackageJsonDepsClean(
    "apps/worker/package.json",
    WORKER_FORBIDDEN,
    "worker-pkg",
  );

  // 11. packages/integrations/retraced must not reach into browser/server
  // layers. Its raw DB-driver restriction is covered by the integrations check.
  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/integrations/retraced"),
    RETRACED_EXTRA_FORBIDDEN,
    "integration-retraced",
  );
  assertPackageJsonDepsClean(
    "packages/integrations/retraced/package.json",
    [...INTEGRATION_DB_FORBIDDEN, ...RETRACED_EXTRA_FORBIDDEN],
    "integration-retraced-pkg",
  );

  // 11b. packages/integrations/storage must not reach into browser layers or raw DB drivers.
  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/integrations/storage"),
    RETRACED_EXTRA_FORBIDDEN,
    "integration-storage",
  );
  assertPackageJsonDepsClean(
    "packages/integrations/storage/package.json",
    [...INTEGRATION_DB_FORBIDDEN, ...RETRACED_EXTRA_FORBIDDEN],
    "integration-storage-pkg",
  );

  // 11c. packages/integrations/draflow must not reach into browser layers or raw DB drivers.
  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/integrations/draflow"),
    RETRACED_EXTRA_FORBIDDEN,
    "integration-draflow",
  );
  assertPackageJsonDepsClean(
    "packages/integrations/draflow/package.json",
    [...INTEGRATION_DB_FORBIDDEN, ...RETRACED_EXTRA_FORBIDDEN],
    "integration-draflow-pkg",
  );

  // 11d. packages/integrations/email must not reach into browser layers or raw DB drivers.
  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/integrations/email"),
    RETRACED_EXTRA_FORBIDDEN,
    "integration-email",
  );
  assertPackageJsonDepsClean(
    "packages/integrations/email/package.json",
    [...INTEGRATION_DB_FORBIDDEN, ...RETRACED_EXTRA_FORBIDDEN],
    "integration-email-pkg",
  );

  // 11e. packages/integrations/llm must not reach into browser layers or raw DB drivers.
  assertNoForbiddenImports(
    resolve(resolvedRoot, "packages/integrations/llm"),
    RETRACED_EXTRA_FORBIDDEN,
    "integration-llm",
  );
  assertPackageJsonDepsClean(
    "packages/integrations/llm/package.json",
    [...INTEGRATION_DB_FORBIDDEN, ...RETRACED_EXTRA_FORBIDDEN],
    "integration-llm-pkg",
  );

  if (skipWebDist) {
    return { ok: errors.length === 0, errors };
  }

  // 12. Built browser artifacts & esbuild metafile must exist and contain no server/secret dependencies
  const distDir = resolve(resolvedRoot, "apps/web/dist");
  const shellJsPath = resolve(distDir, "shell.js");
  const metafilePath = resolve(distDir, "metafile.json");
  const webTypesLeakFiles = existsSync(resolve(distDir, "types"))
    ? collectFiles(resolve(distDir, "types"), (f) => f.endsWith(".js"))
    : [];
  if (webTypesLeakFiles.length > 0) {
    errors.push(
      `[web-types] Expected emitDeclarationOnly in apps/web/tsconfig.json, found JS files in apps/web/dist/types`,
    );
  }

  let metafile = null;
  if (existsSync(metafilePath)) {
    try {
      metafile = JSON.parse(readFileSync(metafilePath, "utf8"));
    } catch (error) {
      errors.push(
        `[web-metafile] Invalid build metafile apps/web/dist/metafile.json: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  } else {
    errors.push(
      "[web-dist] Missing build metafile apps/web/dist/metafile.json; run pnpm build first",
    );
  }

  const outputs = metafile?.outputs ?? {};
  const outputKeyByNormalized = new Map(
    Object.keys(outputs).map((key) => [normalizePath(key), key]),
  );
  const shellOutputKeys = new Set();
  for (const [key, output] of Object.entries(outputs)) {
    if (isShellOutput(key, output)) {
      shellOutputKeys.add(key);
    }
  }

  function resolveOutputPath(outputKey) {
    const normalized = normalizePath(outputKey);
    const candidates = [
      resolve(resolvedRoot, "apps/web", normalized),
      resolve(distDir, normalized),
    ];
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0];
  }

  const shellBundlePaths = new Set();
  if (existsSync(shellJsPath)) {
    shellBundlePaths.add(shellJsPath);
  }
  for (const key of shellOutputKeys) {
    shellBundlePaths.add(resolveOutputPath(key));
  }
  if (shellBundlePaths.size === 0) {
    errors.push(
      "[web-dist] Missing built bundle apps/web/dist/shell.js; run pnpm build first",
    );
  }
  for (const bundlePath of shellBundlePaths) {
    if (!existsSync(bundlePath)) {
      const rel = relative(resolvedRoot, bundlePath).replace(/\\/g, "/");
      errors.push(
        `[web-dist] Missing built bundle ${rel}; run pnpm build first`,
      );
    }
  }

  const eagerOutputKeys = new Set();
  for (const shellKey of shellOutputKeys) {
    const visited = new Set([shellKey]);
    const queue = [shellKey];
    while (queue.length > 0) {
      const current = queue.shift();
      for (const imported of outputs[current]?.imports ?? []) {
        if (imported.kind === "dynamic-import" || !imported.path) {
          continue;
        }
        const dep =
          outputKeyByNormalized.get(normalizePath(imported.path)) ??
          normalizePath(imported.path);
        if (!visited.has(dep)) {
          visited.add(dep);
          queue.push(dep);
        }
      }
    }
    for (const key of visited) {
      eagerOutputKeys.add(key);
    }
  }

  if (metafile) {
    const forbiddenInputPatterns = [
      /(?:^|\/)node_modules\/(?:pg|better-sqlite3|kysely|better-auth|@better-auth\/oauth-provider|fastmcp|@modelcontextprotocol\/sdk|nodemailer|@hono\/node-server|jose)(?:\/|$)/,
      /(?:^|\/)packages\/(?:persistence|integrations)\//,
      /(?:^|\/)apps\/server\//,
    ];

    const bundledInputs = new Set(Object.keys(metafile.inputs ?? {}));
    for (const output of Object.values(outputs)) {
      for (const inputPath of Object.keys(output?.inputs ?? {})) {
        bundledInputs.add(inputPath);
      }
    }

    for (const inputPath of bundledInputs) {
      const normalized = normalizePath(inputPath);
      for (const pattern of forbiddenInputPatterns) {
        if (pattern.test(normalized)) {
          errors.push(`[web-metafile] Forbidden bundled module "${normalized}"`);
        }
      }

      const featurePart = classifyBundledFeaturePath(normalized);
      if (featurePart === "server") {
        errors.push(
          `[web-metafile] Forbidden bundled feature server module "${normalized}"`,
        );
      }
    }

    const eagerInputs = new Set();
    for (const outputKey of eagerOutputKeys) {
      const output =
        outputs[outputKey] ??
        outputs[outputKeyByNormalized.get(normalizePath(outputKey))];
      for (const inputPath of Object.keys(output?.inputs ?? {})) {
        eagerInputs.add(normalizePath(inputPath));
      }
    }

    for (const inputPath of bundledInputs) {
      const normalized = normalizePath(inputPath);
      if (
        classifyBundledFeaturePath(normalized) === "browser" &&
        eagerInputs.has(normalized)
      ) {
        errors.push(
          `[web-metafile] Feature browser module "${normalized}" must not be in the shell eager graph; load it via dynamic import()`,
        );
      }
      if (
        /(?:^|\/)(?:packages\/vendor\/nobita-(?:core|element)|node_modules\/@nobita\/(?:core|element))(?:\/|$)/.test(
          normalized,
        ) &&
        eagerInputs.has(normalized)
      ) {
        errors.push(
          `[web-metafile] Nobita module "${normalized}" must not be in the shell eager graph; load it lazily from @prood/feature-knowledge/browser`,
        );
      }
      if (
        /(?:^|\/)node_modules\/@timelinekit\/(?:core|element)(?:\/|$)/.test(
          normalized,
        ) &&
        eagerInputs.has(normalized)
      ) {
        errors.push(
          `[web-metafile] TimelineKit module "${normalized}" must not be in the shell eager graph; load it lazily from @prood/feature-task-timeline/browser`,
        );
      }
    }
  }

  const forbiddenBundleMarkers = [
    "better-sqlite3",
    "better-auth",
    "fastmcp",
    "@modelcontextprotocol/sdk",
    "@prood/integration-fastmcp",
    "@prood/integration-mcp-sdk",
    "pg-protocol",
    "kysely",
    "node:fs",
    "node:net",
    "DATABASE_URL",
    "PROOD_DB_URL",
    "PROOD_AUTH_SECRET",
    "PROOD_S3_SECRET_ACCESS_KEY",
    "PROOD_S3_ACCESS_KEY_ID",
    "PROOD_S3_ENDPOINT",
    "PROOD_SMTP_PASS",
    "PROOD_SMTP_HOST",
    "PROOD_AI_ENCRYPTION_KEY",
    "PROOD_LLM_API_KEY",
    "nodemailer",
    "@prood/integration-email",
    "@prood/integration-enterprise-oidc",
    "@prood/integration-llm",
    "@prood/integration-storage",
    "PROOD_OIDC_CLIENT_SECRET",
    "PROOD_ENTERPRISE_BREAK_GLASS",
  ];
  const allWebDistJsPaths = new Set([
    ...shellBundlePaths,
    ...collectFiles(distDir, (file) => file.endsWith(".js")),
  ]);
  for (const bundlePath of allWebDistJsPaths) {
    if (!existsSync(bundlePath)) {
      continue;
    }
    const contents = readFileSync(bundlePath, "utf8");
    const rel = relative(resolvedRoot, bundlePath).replace(/\\/g, "/");
    for (const marker of forbiddenBundleMarkers) {
      if (contents.includes(marker)) {
        errors.push(
          `[web-dist] Forbidden bundle marker "${marker}" found in ${rel}`,
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function isDirectExecution() {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  const { errors } = checkBoundaries(DEFAULT_ROOT_DIR);
  if (errors.length > 0) {
    console.error(
      "Boundary check failed:\n" + errors.map((e) => `  - ${e}`).join("\n"),
    );
    process.exit(1);
  }

  console.log(
    "Boundary check passed (AST imports, domain zero-dep, Cloudflare-portable layers, feature browser/server split, worker portability, clean web bundle & metafile).",
  );
}
