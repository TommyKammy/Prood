import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-ignore -- scripts/check-boundaries.mjs is plain ESM without a declaration file.
import { checkBoundaries } from "../../scripts/check-boundaries.mjs";

type CheckOptions = { skipWebDist?: boolean };
type BoundaryResult = { ok: boolean; errors: string[] };

const runCheck = checkBoundaries as (
  rootDir: string,
  options?: CheckOptions,
) => BoundaryResult;

const REPO_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const fixtureRoots: string[] = [];

function json(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function writeFixtureFile(
  rootDir: string,
  relativePath: string,
  contents: string,
): void {
  const fullPath = join(rootDir, relativePath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, contents);
}

function createFixture(files: Record<string, string> = {}): string {
  const rootDir = mkdtempSync(join(tmpdir(), "prood-boundaries-"));
  fixtureRoots.push(rootDir);
  const baseFiles: Record<string, string> = {
    "packages/domain/package.json": json({
      name: "@prood/domain",
      version: "0.0.0",
      private: true,
    }),
  };
  for (const [relativePath, contents] of Object.entries({
    ...baseFiles,
    ...files,
  })) {
    writeFixtureFile(rootDir, relativePath, contents);
  }
  return rootDir;
}

function createMetafileFixture(
  metafile: unknown,
  folder: Record<string, string> = {},
): string {
  return createFixture({
    "apps/web/dist/metafile.json": json(metafile),
    "apps/web/dist/shell.js": "",
    ...folder,
  });
}

function errorText(errors: string[]): string {
  return errors.join("\n");
}

afterEach(() => {
  while (fixtureRoots.length > 0) {
    const rootDir = fixtureRoots.pop();
    if (rootDir) {
      rmSync(rootDir, { recursive: true, force: true });
    }
  }
});

describe("checkBoundaries on the real repository", () => {
  it("passes with zero errors", () => {
    const distDir = join(REPO_ROOT, "apps/web/dist");
    const hasWebDist =
      existsSync(join(distDir, "metafile.json")) &&
      existsSync(join(distDir, "shell.js"));
    const result = runCheck(REPO_ROOT, { skipWebDist: !hasWebDist });

    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  }, 15_000);
});

describe("packages/features browser and server halves", () => {
  it("rejects Node builtins and server imports from a browser half", () => {
    const rootDir = createFixture({
      "packages/features/dashboard/browser/index.ts": [
        'import { readFileSync } from "node:fs";',
        'import { serverOnly } from "../server/index.js";',
        'import { packageServerOnly } from "@prood/feature-dashboard-server";',
        "export const browserOnly = [readFileSync, serverOnly, packageServerOnly];",
      ].join("\n"),
      "packages/features/dashboard/browser/package.json": json({
        name: "@prood/feature-dashboard-browser",
        dependencies: {
          "better-sqlite3": "^11.0.0",
        },
      }),
      "packages/features/dashboard/server/index.ts":
        "export const serverOnly = 1;\n",
    });

    const { errors } = runCheck(rootDir, { skipWebDist: true });

    expect(errors).toContain(
      '[feature-dashboard-browser] Forbidden import "node:fs" in packages/features/dashboard/browser/index.ts',
    );
    expect(errors).toContain(
      '[feature-dashboard-browser] Forbidden import "../server/index.js" in packages/features/dashboard/browser/index.ts',
    );
    expect(errors).toContain(
      '[feature-dashboard-browser] Forbidden import "@prood/feature-dashboard-server" in packages/features/dashboard/browser/index.ts',
    );
    expect(errors).toContain(
      '[feature-dashboard-browser-pkg] Forbidden dependency "better-sqlite3" in packages/features/dashboard/browser/package.json (dependencies)',
    );
  });

  it("rejects @prood/web and browser imports from a server half", () => {
    const rootDir = createFixture({
      "packages/features/dashboard/browser/index.ts":
        "export const browserOnly = 1;\n",
      "packages/features/dashboard/server/index.ts": [
        'import { browserOnly } from "../browser/index.js";',
        'import "@prood/web";',
        "export const serverOnly = browserOnly;",
      ].join("\n"),
      "packages/features/dashboard/server/package.json": json({
        name: "@prood/feature-dashboard-server",
        dependencies: {
          "@prood/web": "workspace:*",
          "@prood/feature-dashboard-browser": "workspace:*",
        },
      }),
    });

    const { errors } = runCheck(rootDir, { skipWebDist: true });

    expect(errors).toContain(
      '[feature-dashboard-server] Forbidden import "../browser/index.js" in packages/features/dashboard/server/index.ts',
    );
    expect(errors).toContain(
      '[feature-dashboard-server] Forbidden import "@prood/web" in packages/features/dashboard/server/index.ts',
    );
    expect(errors).toContain(
      '[feature-dashboard-server-pkg] Forbidden dependency "@prood/web" in packages/features/dashboard/server/package.json (dependencies)',
    );
    expect(errors).toContain(
      '[feature-dashboard-server-pkg] Forbidden dependency "@prood/feature-dashboard-browser" in packages/features/dashboard/server/package.json (dependencies)',
    );
  });
});

describe("apps/web/src feature imports", () => {
  it("rejects static browser imports but allows dynamic import()", () => {
    const rootDir = createFixture({
      "packages/features/dashboard/browser/index.ts":
        "export const lazyDashboard = 1;\n",
      "apps/web/src/shell.ts": [
        'import { lazyDashboard } from "../../packages/features/dashboard/browser/index.js";',
        "export const shell = lazyDashboard;",
      ].join("\n"),
    });

    const staticResult = runCheck(rootDir, { skipWebDist: true });
    expect(staticResult.errors).toContain(
      '[web-src] Forbidden static feature browser import "../../packages/features/dashboard/browser/index.js" in apps/web/src/shell.ts; load browser features with dynamic import()',
    );

    writeFixtureFile(
      rootDir,
      "apps/web/src/shell.ts",
      [
        "export async function loadShell() {",
        '  const module = await import("../../packages/features/dashboard/browser/index.js");',
        "  return module.lazyDashboard;",
        "}",
      ].join("\n"),
    );
    const dynamicResult = runCheck(rootDir, { skipWebDist: true });
    expect(dynamicResult.errors).toEqual([]);
    expect(dynamicResult.ok).toBe(true);
  });

  it("rejects static export-from and require() browser imports", () => {
    const rootDir = createFixture({
      "packages/features/dashboard/browser/index.ts":
        "export const lazyDashboard = 1;\n",
      "apps/web/src/shell.ts":
        'export { lazyDashboard } from "../../packages/features/dashboard/browser/index.js";\n',
    });

    const exportResult = runCheck(rootDir, { skipWebDist: true });
    expect(errorText(exportResult.errors)).toContain(
      '[web-src] Forbidden static feature browser import "../../packages/features/dashboard/browser/index.js"',
    );

    writeFixtureFile(
      rootDir,
      "apps/web/src/shell.ts",
      [
        'const module = require("../../packages/features/dashboard/browser/index.js");',
        "export const shell = module.lazyDashboard;",
      ].join("\n"),
    );
    const requireResult = runCheck(rootDir, { skipWebDist: true });
    expect(errorText(requireResult.errors)).toContain(
      '[web-src] Forbidden static feature browser import "../../packages/features/dashboard/browser/index.js"',
    );
  });

  it("rejects feature server imports from both static and dynamic imports", () => {
    const rootDir = createFixture({
      "packages/features/dashboard/server/index.ts":
        "export const serverOnly = 1;\n",
      "apps/web/src/shell.ts":
        'import { serverOnly } from "../../packages/features/dashboard/server/index.js";\nexport const shell = serverOnly;\n',
    });

    const staticResult = runCheck(rootDir, { skipWebDist: true });
    expect(errorText(staticResult.errors)).toContain(
      '[web-src] Forbidden feature server import "../../packages/features/dashboard/server/index.js"',
    );

    writeFixtureFile(
      rootDir,
      "apps/web/src/shell.ts",
      [
        "export async function loadShell() {",
        '  const module = await import("../../packages/features/dashboard/server/index.js");',
        "  return module.serverOnly;",
        "}",
      ].join("\n"),
    );
    const dynamicResult = runCheck(rootDir, { skipWebDist: true });
    expect(errorText(dynamicResult.errors)).toContain(
      '[web-src] Forbidden feature server import "../../packages/features/dashboard/server/index.js"',
    );
  });
});

describe("apps/web/dist/metafile.json feature chunks", () => {
  it("rejects a browser feature that is eager in the shell graph", () => {
    const rootDir = createMetafileFixture({
      inputs: {
        "src/index.ts": { bytes: 1, imports: [] },
        "../../packages/features/dashboard/browser/index.js": {
          bytes: 1,
          imports: [],
        },
      },
      outputs: {
        "dist/shell.js": {
          entryPoint: "src/index.ts",
          imports: [{ path: "dist/chunks/shared.js", kind: "import-statement" }],
          inputs: { "src/index.ts": { bytesInOutput: 1 } },
        },
        "dist/chunks/shared.js": {
          imports: [],
          inputs: {
            "../../packages/features/dashboard/browser/index.js": {
              bytesInOutput: 1,
            },
          },
        },
      },
    });

    const { errors } = runCheck(rootDir);
    expect(errors).toContain(
      '[web-metafile] Feature browser module "../../packages/features/dashboard/browser/index.js" must not be in the shell eager graph; load it via dynamic import()',
    );
  });

  it("allows a browser feature that is only reached through a dynamic-import chunk", () => {
    const rootDir = createMetafileFixture({
      inputs: {
        "src/index.ts": { bytes: 1, imports: [] },
        "../../packages/features/dashboard/browser/index.js": {
          bytes: 1,
          imports: [],
        },
      },
      outputs: {
        "dist/shell.js": {
          entryPoint: "src/index.ts",
          imports: [{ path: "dist/chunks/lazy.js", kind: "dynamic-import" }],
          inputs: { "src/index.ts": { bytesInOutput: 1 } },
        },
        "dist/chunks/lazy.js": {
          imports: [],
          inputs: {
            "../../packages/features/dashboard/browser/index.js": {
              bytesInOutput: 1,
            },
          },
        },
      },
    });

    const result = runCheck(rootDir);
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });

  it("rejects a feature server input anywhere in the bundle", () => {
    const rootDir = createMetafileFixture({
      inputs: {
        "src/index.ts": { bytes: 1, imports: [] },
        "../../packages/features/dashboard/server/index.js": {
          bytes: 1,
          imports: [],
        },
      },
      outputs: {
        "dist/shell.js": {
          entryPoint: "src/index.ts",
          imports: [{ path: "dist/chunks/lazy.js", kind: "dynamic-import" }],
          inputs: { "src/index.ts": { bytesInOutput: 1 } },
        },
        "dist/chunks/lazy.js": {
          imports: [],
          inputs: {
            "../../packages/features/dashboard/server/index.js": {
              bytesInOutput: 1,
            },
          },
        },
      },
    });

    const { errors } = runCheck(rootDir);
    expect(errors).toContain(
      '[web-metafile] Forbidden bundled feature server module "../../packages/features/dashboard/server/index.js"',
    );
  });

  it("detects hashed assets/shell-*.js entries and applies the eager graph check", () => {
    const rootDir = createMetafileFixture(
      {
        inputs: {
          "src/shell-entry.ts": { bytes: 1, imports: [] },
          "../../packages/features/dashboard/browser/index.js": {
            bytes: 1,
            imports: [],
          },
        },
        outputs: {
          "dist/assets/shell-ABC123.js": {
            entryPoint: "src/shell-entry.ts",
            imports: [
              { path: "dist/chunks/shared.js", kind: "import-statement" },
            ],
            inputs: { "src/shell-entry.ts": { bytesInOutput: 1 } },
          },
          "dist/chunks/shared.js": {
            imports: [],
            inputs: {
              "../../packages/features/dashboard/browser/index.js": {
                bytesInOutput: 1,
              },
            },
          },
        },
      },
      {
        "apps/web/dist/assets/shell-ABC123.js": "",
      },
    );

    const { errors } = runCheck(rootDir);
    expect(errorText(errors)).toContain(
      '[web-metafile] Feature browser module "../../packages/features/dashboard/browser/index.js" must not be in the shell eager graph',
    );
    expect(errorText(errors)).not.toContain("Missing built bundle");
  });
});

describe("apps/worker boundaries", () => {
  it("rejects @prood/web and browser feature imports while allowing Node/DB imports", () => {
    const rootDir = createFixture({
      "packages/features/dashboard/browser/index.ts":
        "export const browserOnly = 1;\n",
      "apps/worker/src/index.ts": [
        'import "@prood/web";',
        'import { browserOnly } from "../../packages/features/dashboard/browser/index.js";',
        'import { readFileSync } from "node:fs";',
        'import { sqlite } from "@prood/persistence-sqlite";',
        'import { app } from "@prood/application";',
        'import { integration } from "@prood/integration-mcp-sdk";',
        "export const workerDeps = [browserOnly, readFileSync, sqlite, app, integration];",
      ].join("\n"),
      "apps/worker/package.json": json({
        name: "@prood/worker",
        dependencies: {
          "@prood/web": "workspace:*",
          "@prood/feature-dashboard-browser": "workspace:*",
          "better-sqlite3": "^11.0.0",
          "@prood/persistence-sqlite": "workspace:*",
        },
      }),
    });

    const { errors } = runCheck(rootDir, { skipWebDist: true });
    const text = errorText(errors);

    expect(text).toContain(
      '[worker] Forbidden import "@prood/web" in apps/worker/src/index.ts',
    );
    expect(text).toContain(
      '[worker] Forbidden import "../../packages/features/dashboard/browser/index.js" in apps/worker/src/index.ts',
    );
    expect(text).toContain(
      '[worker-pkg] Forbidden dependency "@prood/web" in apps/worker/package.json (dependencies)',
    );
    expect(text).toContain(
      '[worker-pkg] Forbidden dependency "@prood/feature-dashboard-browser" in apps/worker/package.json (dependencies)',
    );
    expect(text).not.toContain('Forbidden import "node:fs"');
    expect(text).not.toContain('Forbidden import "@prood/persistence-sqlite"');
    expect(text).not.toContain('Forbidden dependency "better-sqlite3"');
    expect(text).not.toContain('Forbidden dependency "@prood/persistence-sqlite"');
  });

  it("allows Node builtins, DB drivers, application and integrations", () => {
    const rootDir = createFixture({
      "apps/worker/src/index.ts": [
        'import { readFileSync } from "node:fs";',
        'import { sqlite } from "@prood/persistence-sqlite";',
        'import { postgres } from "@prood/persistence-postgres";',
        'import { app } from "@prood/application";',
        'import { integration } from "@prood/integration-mcp-sdk";',
        "export const workerDeps = [readFileSync, sqlite, postgres, app, integration];",
      ].join("\n"),
      "apps/worker/package.json": json({
        name: "@prood/worker",
        dependencies: {
          "better-sqlite3": "^11.0.0",
          "@prood/persistence-sqlite": "workspace:*",
          "@prood/application": "workspace:*",
          "@prood/integration-mcp-sdk": "workspace:*",
        },
      }),
    });

    const result = runCheck(rootDir, { skipWebDist: true });
    expect(result.errors).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("packages/integrations/retraced boundaries", () => {
  it("rejects raw DB drivers, @prood/web and browser feature imports", () => {
    const rootDir = createFixture({
      "packages/features/dashboard/browser/index.ts":
        "export const browserOnly = 1;\n",
      "packages/integrations/retraced/src/index.ts": [
        'import Database from "better-sqlite3";',
        'import "@prood/web";',
        'import { browserOnly } from "../../../features/dashboard/browser/index.js";',
        "export const retraced = [Database, browserOnly];",
      ].join("\n"),
      "packages/integrations/retraced/package.json": json({
        name: "@prood/integration-retraced",
        dependencies: {
          "better-sqlite3": "^11.0.0",
          "@prood/web": "workspace:*",
        },
      }),
    });

    const { errors } = runCheck(rootDir, { skipWebDist: true });
    const text = errorText(errors);

    expect(text).toContain(
      '[integrations] Forbidden import "better-sqlite3" in packages/integrations/retraced/src/index.ts',
    );
    expect(text).toContain(
      '[integration-retraced] Forbidden import "@prood/web" in packages/integrations/retraced/src/index.ts',
    );
    expect(text).toContain(
      '[integration-retraced] Forbidden import "../../../features/dashboard/browser/index.js" in packages/integrations/retraced/src/index.ts',
    );
    expect(text).toContain(
      '[integration-retraced-pkg] Forbidden dependency "better-sqlite3" in packages/integrations/retraced/package.json (dependencies)',
    );
    expect(text).toContain(
      '[integration-retraced-pkg] Forbidden dependency "@prood/web" in packages/integrations/retraced/package.json (dependencies)',
    );
  });

  it("is blocked from web, portable server modules and the web metafile", () => {
    const rootDir = createMetafileFixture(
      {
        inputs: {
          "src/index.ts": { bytes: 1, imports: [] },
          "../../packages/integrations/retraced/src/index.ts": {
            bytes: 1,
            imports: [],
          },
        },
        outputs: {
          "dist/shell.js": {
            entryPoint: "src/index.ts",
            inputs: { "src/index.ts": { bytesInOutput: 1 } },
          },
        },
      },
      {
        "apps/web/src/retraced.ts":
          'import "@prood/integration-retraced";\nexport const web = 1;\n',
        "apps/server/src/app.ts":
          'import "@prood/integration-retraced";\nexport const portable = 1;\n',
        "apps/server/src/index.ts":
          'import "@prood/integration-retraced";\nexport const nodeEntry = 1;\n',
      },
    );

    const { errors } = runCheck(rootDir);
    const text = errorText(errors);

    expect(text).toContain(
      '[web-src] Forbidden import "@prood/integration-retraced" in apps/web/src/retraced.ts',
    );
    expect(text).toContain(
      '[server-portable] Forbidden import "@prood/integration-retraced" in apps/server/src/app.ts',
    );
    expect(text).toContain(
      '[web-metafile] Forbidden bundled module "../../packages/integrations/retraced/src/index.ts"',
    );
    expect(text).not.toContain("apps/server/src/index.ts");
  });
});

describe("@prood/integration-mcp-sdk and @modelcontextprotocol/sdk boundaries", () => {
  it("blocks MCP SDK imports in application, portable server, and browser layers while allowing apps/server/src/index.ts", () => {
    const rootDir = createMetafileFixture(
      {
        inputs: {
          "src/index.ts": { bytes: 1, imports: [] },
          "../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js": {
            bytes: 1,
            imports: [],
          },
          "../../packages/integrations/mcp-sdk/src/index.ts": {
            bytes: 1,
            imports: [],
          },
        },
        outputs: {
          "dist/shell.js": {
            entryPoint: "src/index.ts",
            inputs: { "src/index.ts": { bytesInOutput: 1 } },
          },
        },
      },
      {
        "packages/application/src/mcp-leak.ts":
          'import "@modelcontextprotocol/sdk/server/mcp.js";\nexport const leak = 1;\n',
        "apps/web/src/mcp-leak.ts":
          'import "@prood/integration-mcp-sdk";\nexport const webLeak = 1;\n',
        "apps/server/src/app.ts":
          'import "@prood/integration-mcp-sdk";\nexport const portable = 1;\n',
        "apps/server/src/index.ts":
          'import "@prood/integration-mcp-sdk";\nexport const nodeEntry = 1;\n',
      },
    );

    const { errors } = runCheck(rootDir);
    const text = errorText(errors);

    expect(text).toContain(
      '[application] Forbidden import "@modelcontextprotocol/sdk/server/mcp.js" in packages/application/src/mcp-leak.ts',
    );
    expect(text).toContain(
      '[web-src] Forbidden import "@prood/integration-mcp-sdk" in apps/web/src/mcp-leak.ts',
    );
    expect(text).toContain(
      '[server-portable] Forbidden import "@prood/integration-mcp-sdk" in apps/server/src/app.ts',
    );
    expect(text).toContain(
      '[web-metafile] Forbidden bundled module "../../node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js"',
    );
    expect(text).toContain(
      '[web-metafile] Forbidden bundled module "../../packages/integrations/mcp-sdk/src/index.ts"',
    );
    expect(text).not.toContain("apps/server/src/index.ts");
  });
});

describe("@prood/integration-enterprise-oidc boundaries", () => {
  it("blocks enterprise-oidc imports in application, portable server, and browser layers while allowing apps/server/src/index.ts", () => {
    const rootDir = createMetafileFixture(
      {
        inputs: {
          "src/index.ts": { bytes: 1, imports: [] },
          "../../packages/integrations/enterprise-oidc/src/index.ts": {
            bytes: 1,
            imports: [],
          },
        },
        outputs: {
          "dist/shell.js": {
            entryPoint: "src/index.ts",
            inputs: { "src/index.ts": { bytesInOutput: 1 } },
          },
        },
      },
      {
        "packages/application/src/oidc-leak.ts":
          'import "@prood/integration-enterprise-oidc";\nexport const leak = 1;\n',
        "apps/web/src/oidc-leak.ts":
          'import "@prood/integration-enterprise-oidc";\nexport const webLeak = 1;\n',
        "apps/server/src/app.ts":
          'import "@prood/integration-enterprise-oidc";\nexport const portable = 1;\n',
        "apps/server/src/index.ts":
          'import "@prood/integration-enterprise-oidc";\nexport const nodeEntry = 1;\n',
      },
    );

    const { errors } = runCheck(rootDir);
    const text = errorText(errors);

    expect(text).toContain(
      '[application] Forbidden import "@prood/integration-enterprise-oidc" in packages/application/src/oidc-leak.ts',
    );
    expect(text).toContain(
      '[web-src] Forbidden import "@prood/integration-enterprise-oidc" in apps/web/src/oidc-leak.ts',
    );
    expect(text).toContain(
      '[server-portable] Forbidden import "@prood/integration-enterprise-oidc" in apps/server/src/app.ts',
    );
    expect(text).toContain(
      '[web-metafile] Forbidden bundled module "../../packages/integrations/enterprise-oidc/src/index.ts"',
    );
    expect(text).not.toContain("apps/server/src/index.ts");
  });
});
