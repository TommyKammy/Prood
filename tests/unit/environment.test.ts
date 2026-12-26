import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { resolveServerConfig, runAdminCli } from "@prood/server";
import { resolveEnterpriseOidcConfigFromEnv } from "@prood/integration-enterprise-oidc";
import { createAiSecretCipherFromEnv } from "@prood/integration-llm";

const server = { baseURL: "https://example.org", mcpResource: "https://example.org/mcp" };
const localIdp = { PROOD_OIDC_ISSUER: "http://127.0.0.1:8080", PROOD_OIDC_CLIENT_ID: "test" };
const secret = "x".repeat(32);

it.each([undefined, "", " ", "production", "staging", "dev", "TEST", "development "])(
  "applies production checks consistently for NODE_ENV=%j",
  (mode) => {
    const env: NodeJS.ProcessEnv = mode === undefined ? {} : { NODE_ENV: mode };
    expect(() => resolveServerConfig(env)).toThrow(/PROOD_AUTH_SECRET/);
    expect(resolveServerConfig({ ...env, PROOD_AUTH_SECRET: secret }).secret).toBe(secret);
    expect(() => resolveEnterpriseOidcConfigFromEnv({ ...env, ...localIdp }, server)).toThrow(/https/);
    expect(createAiSecretCipherFromEnv(env, secret)).toBeUndefined();
    expect(createAiSecretCipherFromEnv({ ...env, PROOD_AI_ENCRYPTION_KEY: secret })).toBeDefined();
  },
);

it.each(["development", "test"])("preserves explicit %s startup defaults", (NODE_ENV) => {
  const env = { NODE_ENV };
  const { secret } = resolveServerConfig(env);
  expect(secret.length).toBeGreaterThanOrEqual(32);
  expect(resolveEnterpriseOidcConfigFromEnv({ ...env, ...localIdp }, server).issuer)
    .toBe(localIdp.PROOD_OIDC_ISSUER);
  expect(createAiSecretCipherFromEnv(env, secret)).toBeDefined();
});

it("checks admin authentication settings before creating a database", async () => {
  const dir = mkdtempSync(join(tmpdir(), "prood-env-"));
  const path = join(dir, "admin.sqlite");
  try {
    const output: string[] = [];
    const result = await runAdminCli(["admin", "bootstrap-token"], {
      env: { PROOD_DB_DRIVER: "sqlite", PROOD_SQLITE_PATH: path },
      writeLine: line => output.push(line),
    });
    expect(result).toBe(1);
    expect(output.join("")).toContain("PROOD_AUTH_SECRET");
    expect(existsSync(path)).toBe(false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
