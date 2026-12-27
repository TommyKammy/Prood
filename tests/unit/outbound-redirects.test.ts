import { createS3AttachmentStorage } from "../../packages/integrations/storage/src/s3.js";
import { createMailpitClient } from "../../packages/integrations/email/src/index.js";
import { resolveAiEgressPolicyFromEnv } from "../../packages/integrations/llm/src/index.js";
import { createEnterpriseOidcAdapter, resolveEnterpriseOidcConfigFromEnv } from "../../packages/integrations/enterprise-oidc/src/index.js";
import { once } from "node:events";
import { createServer } from "node:http";
import { expect, it } from "vitest";
import { createDraflowHttpDispatcher } from "../../apps/worker/src/draflow-client.js";
import { createRetracedClient } from "../../packages/integrations/retraced/src/client.js";
import { postOtlpJson } from "../../packages/integrations/otel/src/otlp-exporter.js";

async function rejectRedirect(run: (baseUrl: string) => Promise<void>) {
  const paths: string[] = [];
  const server = createServer((req, res) => {
    req.resume();
    paths.push(req.url!);
    if (req.url === "/destination") res.writeHead(200);
    else res.writeHead(307, { Location: "/destination" });
    res.end();
  });
  server.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("Missing TCP port");
    await run(`http://127.0.0.1:${address.port}`);
    expect(paths).toHaveLength(1);
    expect(paths).not.toContain("/destination");
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

it("keeps delivery failures retryable without following redirects", () =>
  rejectRedirect(async (baseUrl) => {
    const dispatch = createDraflowHttpDispatcher({ baseUrl, serviceToken: "test" });
    const delivery = { event: "test" } as Parameters<typeof dispatch>[0];
    await expect(dispatch(delivery)).rejects.toMatchObject({ retryable: true });
  }));

it("rejects audit redirects through the shared Retraced transport", () =>
  rejectRedirect(async (baseUrl) => {
    const client = createRetracedClient({ baseUrl, projectId: "project", apiToken: "test" });
    await expect(client.revokeViewerSessions({ groupId: "group", actorId: "actor" }))
      .rejects.toMatchObject({ retryable: true });
  }));

it("reports a failed OTLP export without following redirects", () =>
  rejectRedirect(async (endpoint) => {
    const result = await postOtlpJson({ endpoint, headers: {}, timeoutMs: 5000, payload: {} });
    expect(result.ok).toBe(false);
  }));

it.each(["put", "get", "delete", "list"] as const)("rejects S3 %s redirects", (method) =>
  rejectRedirect(async (endpoint) => {
    const storage = createS3AttachmentStorage({
      endpoint, bucket: "test", region: "us-east-1", accessKeyId: "key", secretAccessKey: "test",
    });
    const request = async () => {
      if (method === "put") return storage.put("file", new Uint8Array([1]));
      if (method === "list") return storage.list("files/")[Symbol.asyncIterator]().next();
      return storage[method]("file");
    };
    await expect(request()).rejects.toThrow();
  }));

it.each(["listMessages", "getMessage", "getHeaders", "deleteAll"] as const)(
  "rejects Mailpit %s redirects", (method) =>
    rejectRedirect(async (url) => {
      await expect(createMailpitClient(url)[method]("id")).rejects.toThrow();
    }),
);

function oidc(issuer: string, fetchImpl?: typeof fetch, jwksUri?: string) {
  const baseURL = "https://prood.example.org";
  const config = resolveEnterpriseOidcConfigFromEnv({
    NODE_ENV: "test", PROOD_OIDC_ISSUER: issuer, PROOD_OIDC_CLIENT_ID: "client",
    ...(jwksUri ? { PROOD_OIDC_JWKS_URI: jwksUri } : {}),
  }, { baseURL, mcpResource: baseURL + "/mcp" });
  return createEnterpriseOidcAdapter({
    config, baseURL, secret: "test", uow: {} as never, idGenerator: {} as never,
    ...(fetchImpl ? { fetchImpl } : {}),
  });
}

it("rejects discovery redirects", () =>
  rejectRedirect(async (issuer) => {
    await expect(oidc(issuer).getAuthorizationServerMetadata()).rejects.toThrow();
  }));

it("requires a configured origin for separate OIDC key services", async () => {
  const issuer = "https://issuer.example.org";
  const jwks = "https://keys.example.org/keys";
  const discovery = async () => Response.json({
    issuer, jwks_uri: jwks, authorization_endpoint: issuer + "/auth", token_endpoint: issuer + "/token",
  });
  await expect(oidc(issuer, discovery).getAuthorizationServerMetadata()).rejects.toThrow(/cross-origin/);
  await expect(oidc(issuer, discovery, jwks).getAuthorizationServerMetadata())
    .resolves.toMatchObject({ jwks_uri: jwks });
});

it("requires operator approval for AI destinations even with legacy settings", () => {
  expect(resolveAiEgressPolicyFromEnv({ PROOD_AI_STRICT_ALLOWLIST: "false" }))
    .toEqual({ allowedHosts: [], strictAllowlist: true });
});
