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
