import { createServer } from "node:http";
import { describe, expect, it, vi } from "vitest";
import {
  buildProodDraflowWorkflowId,
  compileRuleToDraflowWorkflow,
  inspectDraflowWorkflowConstraints,
  isDraflowPublicationError,
  parseRule,
  type DraflowWorkflowDocument,
  type OutboxEventRecord,
} from "@prood/application";
import type { ProjectId, WorkspaceId } from "@prood/domain";
import {
  buildDraflowOperatorConsoleUrl,
  createDraflowOperatorClient,
  resolveDraflowOperatorConsoleUrlFromEnv,
  resolveDraflowOperatorEnvConfig,
} from "@prood/integration-draflow";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";

const WORKSPACE_ID = "wks_01j9f6k7g8h9j0k1m2n3p4q5r6" as WorkspaceId;
const PROJECT_ID = "prj_01j9f6k7g8h9j0k1m2n3p4q5r6" as ProjectId;
const VALID_TOKEN = "draflow-operator-service-token-24chars-min";
const VALID_REVIEW = "a".repeat(64);

describe("Stage 4 PR 23a — Prood rule <-> Draflow workflow compiler & constraints", () => {
  it("parses valid closed-vocabulary rules with optional declarative httpRequest and rejects unsafe inputs", () => {
    const valid = parseRule({
      when: "status.changed",
      from: null,
      to: "sts_01j9f6k7g8h9j0k1m2n3p4q5r6",
      apply: true,
      reversible: true,
      action: { field: "assigneeId", value: null },
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.test/notify",
        credentialRef: "hooks_prod_v1",
      },
    });
    expect(valid).not.toBeNull();
    expect(valid?.httpRequest).toEqual({
      method: "POST",
      url: "https://hooks.example.test/notify",
      credentialRef: "hooks_prod_v1",
    });

    // Reject expression injection in URL, non-http(s) protocols, embedded userinfo, unknown keys
    expect(
      parseRule({
        when: "manual",
        action: { field: "assigneeId", value: null },
        httpRequest: { method: "POST", url: "={{ $json.destination }}" },
      }),
    ).toBeNull();
    expect(
      parseRule({
        when: "manual",
        action: { field: "assigneeId", value: null },
        httpRequest: { method: "POST", url: "file:///etc/passwd" },
      }),
    ).toBeNull();
    expect(
      parseRule({
        when: "manual",
        action: { field: "assigneeId", value: null },
        httpRequest: {
          method: "POST",
          url: "https://user:secret@hooks.example.test/notify",
        },
      }),
    ).toBeNull();
    expect(
      parseRule({
        when: "manual",
        action: { field: "assigneeId", value: null },
        httpRequest: {
          method: "POST",
          url: "https://hooks.example.test/notify",
          credentialRef: "bad ref with spaces",
        },
      }),
    ).toBeNull();
  });

  it("compiles a Prood rule deterministically into a valid Draflow draflow/v1 workflow graph", () => {
    const workflowId = buildProodDraflowWorkflowId(PROJECT_ID, "sync_hook");
    expect(workflowId).toBe(`prood:${PROJECT_ID}:sync_hook`);

    const wf = compileRuleToDraflowWorkflow({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      ruleId: "sync_hook",
      definition: {
        when: "task.created",
        apply: true,
        action: { field: "assigneeId", value: null },
        httpRequest: {
          method: "POST",
          url: "https://hooks.example.test/tasks",
          credentialRef: "hooks-auth",
        },
      },
    });

    expect(wf.schema).toBe("draflow/v1");
    expect(wf.id).toBe(workflowId);
    expect(wf.nodes.map((n) => n.type)).toEqual([
      "draflow.manualTrigger",
      "draflow.noOp",
      "draflow.httpRequest",
    ]);
    const httpNode = wf.nodes[2]!;
    expect(httpNode.typeVersion).toBe(2);
    expect(httpNode.parameters).toEqual({
      method: "POST",
      url: "https://hooks.example.test/tasks",
      authentication: "credential",
    });
    expect(httpNode.credentials).toEqual({ httpAuth: "hooks-auth" });
    expect(wf.connections).toEqual([
      {
        id: "conn_trigger_business_action",
        from: { node: "trigger", port: "main", index: 0 },
        to: { node: "business_action", port: "main", index: 0 },
      },
      {
        id: "conn_business_action_http_effect",
        from: { node: "business_action", port: "main", index: 0 },
        to: { node: "http_effect", port: "main", index: 0 },
      },
    ]);

    const check = inspectDraflowWorkflowConstraints(wf);
    expect(check.valid).toBe(true);
    expect(check.issues).toEqual([]);
    expect(check.httpEffectNodeIds).toEqual(["http_effect"]);
    expect(wf.settings.determinism).toBe("strict");
    expect(wf.nodes.every((node) => node.implementationId === "draflow/v1")).toBe(true);
  });

  it("requires strict publication and catches unstable settings, changed implementations and HTTP feedback", () => {
    const wf = compileRuleToDraflowWorkflow({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      ruleId: "strict",
      definition: {
        when: "task.created",
        action: { field: "assigneeId", value: null },
        httpRequest: { method: "POST", url: "https://hooks.example.test/tasks" },
      },
    });
    const check = (patch: Partial<DraflowWorkflowDocument>) =>
      inspectDraflowWorkflowConstraints({ ...wf, ...patch }).issues;
    expect(check({ settings: {} })[0]?.code).toBe("STRICT_REQUIRED");
    expect(check({ settings: { ...wf.settings, joinOrder: "canvas-v1" } }))
      .toContainEqual(expect.objectContaining({ draflowCode: "UNSTABLE_ORDER" }));
    expect(check({ nodes: wf.nodes.map(node => ({ ...node, implementationId: "changed" })) }))
      .toContainEqual(expect.objectContaining({ draflowCode: "IMPLEMENTATION_CHANGED" }));
    const last = wf.connections[1]!;
    expect(check({
      connections: [...wf.connections, { id: "feedback", from: last.to, to: last.from }],
    })).toContainEqual(expect.objectContaining({
      draflowCode: "EXTERNAL_RESULT", connectionId: "feedback",
    }));
  });

  it("rejects disallowed node types, expression parameters, broken connections, and invalid HTTP v2 bindings", () => {
    const badWorkflow: DraflowWorkflowDocument = {
      schema: "draflow/v1",
      id: "prood:bad:rule",
      name: "Bad",
      nodes: [
        {
          id: "t1",
          type: "draflow.codeExec",
          typeVersion: 1,
          name: "Disallowed",
          position: { x: 0, y: 0 },
          parameters: { script: "={{ $env.SECRET }}" },
        },
        {
          id: "h1",
          type: "draflow.httpRequest",
          typeVersion: 1,
          name: "Bad HTTP",
          position: { x: 100, y: 0 },
          parameters: {
            method: "POST",
            url: "https://hooks.example.test/x",
            authentication: "none",
          },
          credentials: { httpAuth: "should-not-bind-when-none" },
        },
      ],
      connections: [
        {
          id: "c1",
          from: { node: "t1", port: "main", index: 0 },
          to: { node: "missing_node", port: "main", index: 0 },
        },
      ],
      settings: {},
    };

    const result = inspectDraflowWorkflowConstraints(badWorkflow);
    expect(result.valid).toBe(false);
    const codes = new Set(result.issues.map((i) => i.code));
    expect(codes.has("DISALLOWED_NODE_TYPE")).toBe(true);
    expect(codes.has("EXPRESSION_INJECTION")).toBe(true);
    expect(codes.has("INVALID_HTTP_NODE")).toBe(true);
    expect(codes.has("INVALID_CONNECTION")).toBe(true);
  });
});

describe("Stage 4 PR 23a — @prood/integration-draflow operator client & env validation", () => {
  it("validates operator console URLs and environment configuration strictly", () => {
    expect(
      buildDraflowOperatorConsoleUrl("https://draflow.example.test:8443/ignored", {
        workspaceId: WORKSPACE_ID,
        workflowId: "prood:prj:r1",
        runId: "run_1",
      }),
    ).toBe(
      `https://draflow.example.test:8443/operator/?organization=${WORKSPACE_ID}&workflow=prood%3Aprj%3Ar1&run=run_1`,
    );

    expect(() =>
      resolveDraflowOperatorConsoleUrlFromEnv({
        PROOD_DRAFLOW_OPERATOR_URL: "https://user:pass@draflow.example.test",
      }),
    ).toThrow(/Invalid Draflow operator URL/);

    expect(
      resolveDraflowOperatorEnvConfig({
        PROOD_DRAFLOW_OPERATOR_URL: "https://draflow.example.test",
      }),
    ).toBeUndefined();

    expect(() =>
      resolveDraflowOperatorEnvConfig({
        PROOD_DRAFLOW_OPERATOR_URL: "https://draflow.example.test",
        PROOD_DRAFLOW_SERVICE_TOKEN: "too-short",
      }),
    ).toThrow(/24\.\.512/);

    expect(
      resolveDraflowOperatorEnvConfig({
        PROOD_DRAFLOW_OPERATOR_URL: "https://draflow.example.test",
        PROOD_DRAFLOW_SERVICE_TOKEN: VALID_TOKEN,
        PROOD_DRAFLOW_TIMEOUT_MS: "5000",
      }),
    ).toEqual({
      operatorBaseUrl: "https://draflow.example.test",
      operatorConsoleUrl: "https://draflow.example.test/operator/",
      serviceToken: VALID_TOKEN,
      timeoutMs: 5000,
    });
  });

  it("distinguishes 422 HTTP credential grant drift (with best-effort issues) from 409 revision conflicts", async () => {
    const workflow = compileRuleToDraflowWorkflow({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      ruleId: "notify",
      definition: {
        when: "manual",
        apply: true,
        action: { field: "assigneeId", value: null },
        httpRequest: {
          method: "POST",
          url: "https://hooks.example.test/events",
          credentialRef: "hooks-cred",
        },
      },
    });

    const seenOps: string[] = [];
    const client422 = createDraflowOperatorClient({
      baseUrl: "http://127.0.0.1:8788",
      serviceToken: VALID_TOKEN,
      fetch: async (_url, init) => {
        const body = JSON.parse(String(init.body)) as { op: string };
        seenOps.push(body.op);
        if (body.op === "releaseWithHttpGrants") {
          return new Response(JSON.stringify({ error: 422 }), { status: 422 });
        }
        if (body.op === "checkHttpGrants") {
          return new Response(
            JSON.stringify({
              triggers: [
                {
                  effects: [
                    {
                      workflowId: workflow.id,
                      revision: null,
                      nodeId: "http_effect",
                      nodeName: "Prood HTTP (POST)",
                      phase: "execution",
                      kind: "write",
                      method: "POST",
                      destination: "https://hooks.example.test/events",
                      credentialRefs: ["hooks-cred"],
                      grantStatus: "disabled",
                    },
                  ],
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response("{}", { status: 200 });
      },
    });

    let err422: unknown;
    try {
      await client422.releaseWorkflow({
        workspaceId: WORKSPACE_ID,
        workflow,
        review: VALID_REVIEW,
        idempotencyKey: "prood_req_1234567890",
        requireHttpGrants: true,
      });
    } catch (error) {
      err422 = error;
    }
    expect(isDraflowPublicationError(err422)).toBe(true);
    if (isDraflowPublicationError(err422)) {
      expect(err422.kind).toBe("http_grant_drift");
      expect(err422.status).toBe(422);
      expect(err422.issues).toHaveLength(1);
      expect(err422.issues[0]?.grantStatus).toBe("disabled");
    }
    expect(seenOps).toEqual(["releaseWithHttpGrants", "checkHttpGrants"]);

    const client409 = createDraflowOperatorClient({
      baseUrl: "http://127.0.0.1:8788",
      serviceToken: VALID_TOKEN,
      fetch: async () => new Response(JSON.stringify({ error: 409 }), { status: 409 }),
    });

    let err409: unknown;
    try {
      await client409.releaseWorkflow({
        workspaceId: WORKSPACE_ID,
        workflow,
        review: VALID_REVIEW,
        idempotencyKey: "prood_req_1234567891",
        requireHttpGrants: true,
      });
    } catch (error) {
      err409 = error;
    }
    expect(isDraflowPublicationError(err409)).toBe(true);
    if (isDraflowPublicationError(err409)) {
      expect(err409.kind).toBe("revision_conflict");
      expect(err409.status).toBe(409);
    }
  });

  it("keeps the request timeout active while streaming the response body", async () => {
    const workflow = compileRuleToDraflowWorkflow({
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      ruleId: "slow_body",
      definition: {
        when: "manual",
        apply: true,
        action: { field: "assigneeId", value: null },
      },
    });

    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      res.write('{"workflowId":"'); // Keep the body open until the client aborts.
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("Failed to bind test server");

      let received!: () => void;
      const firstChunk = new Promise<void>(resolve => { received = resolve; });
      let signal: AbortSignal | undefined;
      const client = createDraflowOperatorClient({
        baseUrl: `http://127.0.0.1:${addr.port}`,
        serviceToken: VALID_TOKEN,
        timeoutMs: 75,
        fetch: async (url, init) => {
          signal = init.signal ?? undefined;
          const response = await fetch(url, init);
          const body = response.body!.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
            transform(chunk, controller) {
              controller.enqueue(chunk);
              received();
            },
          }));
          return new Response(body, { status: response.status, headers: response.headers });
        },
      });

      // Socket scheduling and teardown must not count against the request timer.
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const outcome = client.previewPublication({ workspaceId: WORKSPACE_ID, workflow })
        .then(() => null, (error: unknown) => error);
      await Promise.race([firstChunk, outcome.then(() => { throw new Error("Request ended before body streaming"); })]);
      await vi.advanceTimersByTimeAsync(74);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      const caught = await outcome;
      expect(isDraflowPublicationError(caught)).toBe(true);
      if (isDraflowPublicationError(caught)) expect(caught.kind).toBe("unavailable");
    } finally {
      vi.useRealTimers();
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});

describe("Stage 4 PR 23a — Retraced structured audit mapping for Draflow publish & denial events", () => {
  it("projects workflowId, draflowRevision, reviewDigest, grantStatus, and driftKind into Retraced fields", () => {
    const deniedEvent: OutboxEventRecord = {
      id: "out_01j9f6k7g8h9j0k1m2n3p4q5r6" as never,
      eventId: "evt_01j9f6k7g8h9j0k1m2n3p4q5r6" as never,
      schemaVersion: 1,
      workspaceId: WORKSPACE_ID,
      projectId: PROJECT_ID,
      eventType: "automation.rule.publish.denied",
      action: "automation.publish",
      outcome: "denied",
      actorUserId: "usr_01j9f6k7g8h9j0k1m2n3p4q5r6" as never,
      actorType: "user",
      channel: "web",
      targetType: "rule",
      targetId: "notify",
      reasonCode: "http_grant_drift",
      payload: {
        workspaceId: WORKSPACE_ID,
        projectId: PROJECT_ID,
        rule: "notify",
        revision: 1,
        workflowId: `prood:${PROJECT_ID}:notify`,
        reviewDigest: VALID_REVIEW,
        grantStatus: "disabled",
        driftKind: "http_grant_drift",
      },
      occurredAt: "2026-12-05T09:00:00.000Z",
      createdAt: "2026-12-05T09:00:00.000Z",
      deliveryStatus: "pending",
      attempts: 0,
      nextAttemptAt: "2026-12-05T09:00:00.000Z",
      leaseOwner: null,
      leaseExpiresAt: null,
      deliveredAt: null,
      lastError: null,
    };

    const mapped = mapOutboxEventToRetraced(deniedEvent);
    expect(mapped.action).toBe("automation.rule.publish.denied");
    expect(mapped.fields?.["automation.rule"]).toBe("notify");
    expect(mapped.fields?.["automation.workflowId"]).toBe(
      `prood:${PROJECT_ID}:notify`,
    );
    expect(mapped.fields?.["automation.reviewDigest"]).toBe(VALID_REVIEW);
    expect(mapped.fields?.["automation.grantStatus"]).toBe("disabled");
    expect(mapped.fields?.["automation.driftKind"]).toBe("http_grant_drift");
    expect(mapped.fields?.prood_outcome).toBe("denied");
    expect(mapped.fields?.prood_reason_code).toBe("http_grant_drift");
  });
});
