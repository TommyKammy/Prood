import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { compileRuleToDraflowWorkflow, createSystemIdGenerator } from "@prood/application";
import { createDraflowOperatorClient } from "@prood/integration-draflow";

const { DRAFLOW_CHECKOUT, PROOD_TEST_DB, DRAFLOW_TEST_POSTGRES } = process.env;
const load = path => import(pathToFileURL(resolve(DRAFLOW_CHECKOUT, path)).href);

test("Prood publishes a strict workflow through the real Draflow operator", async (t) => {
  const { NodeHost } = await load("apps/server/dist/host.js");
  const { createOperatorServer } = await load("apps/server/dist/operator-http.js");
  const { NodeRegistry } = await load("packages/core/dist/index.js");
  const { standardNodes } = await load("packages/nodes/dist/index.js");
  const ids = createSystemIdGenerator();
  const workspaceId = ids.next("wks");
  const projectId = ids.next("prj");
  const dir = mkdtempSync(join(tmpdir(), "prood-publish-"));
  const host = new NodeHost(join(dir, "ledger.db"), {
    organization: workspaceId,
    registry: new NodeRegistry().registerAll(standardNodes),
    ...(PROOD_TEST_DB === "postgres" && {
      shared: { organization: workspaceId, connectionString: DRAFLOW_TEST_POSTGRES },
    }),
  });
  const serviceToken = randomUUID();
  const api = createOperatorServer([host], () => [{
    organization: workspaceId, actor: "prood", role: "publisher",
    sha256: createHash("sha256").update(serviceToken).digest("hex"),
  }]);
  t.after(async () => {
    await new Promise(resolve => api.close(resolve));
    await host.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise(resolve => api.listen(0, "127.0.0.1", resolve));
  const client = createDraflowOperatorClient({
    baseUrl: "http://127.0.0.1:" + api.address().port, serviceToken,
  });
  const workflow = compileRuleToDraflowWorkflow({
    workspaceId, projectId, ruleId: "notify",
    definition: {
      when: "task.created", action: { field: "assigneeId", value: null },
      httpRequest: { method: "POST", url: "https://notify.example.test/task" },
    },
  });
  const input = { workspaceId, workflow };
  const { review, activeRevision } = await client.previewPublication(input);
  assert.equal(activeRevision, null);
  assert.equal((await client.checkHttpGrants(input)).blocked, false);
  const command = { ...input, review, requireHttpGrants: true, idempotencyKey: randomUUID() };
  const release = await client.releaseWorkflow(command);
  assert.equal(release.draflowRevision, 1);
  assert.deepEqual(await client.releaseWorkflow(command), release);
  assert.equal((await client.previewPublication(input)).activeRevision, 1);
  await assert.rejects(client.releaseWorkflow({ ...command, idempotencyKey: randomUUID() }),
    error => error.status === 409);
  const protectedWorkflow = structuredClone(workflow);
  const effect = protectedWorkflow.nodes.find(node => node.id === "http_effect");
  effect.parameters.authentication = "credential";
  effect.credentials = { httpAuth: "missing-grant" };
  const protectedInput = { workspaceId, workflow: protectedWorkflow };
  assert.equal((await client.checkHttpGrants(protectedInput)).blocked, true);
  const preview = await client.previewPublication(protectedInput);
  await assert.rejects(client.releaseWorkflow({
    ...protectedInput, review: preview.review, idempotencyKey: randomUUID(), requireHttpGrants: true,
  }), error => error.status === 422);
  assert.equal((await client.previewPublication(input)).activeRevision, 1);
});
