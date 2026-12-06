import { afterEach, describe, expect, it, vi } from "vitest";
import { DraflowPublicationError } from "@prood/application";
import type { WorkspaceId } from "@prood/domain";
import {
  createDraflowOperatorClient,
  MAX_OPERATOR_RESPONSE_BYTES,
} from "@prood/integration-draflow";
import {
  createAiSecretCipher,
  createAiSecretCipherFromEnv,
} from "@prood/integration-llm";
import {
  createRouteRateLimiter,
  type AppContext,
} from "../../apps/server/src/middleware.js";
import { shouldRefreshAutomation } from "../../apps/web/src/realtime.js";

afterEach(() => {
  vi.restoreAllMocks();
});

function createRateLimitContext(authSubject: string): {
  ctx: AppContext;
  headers: Record<string, string>;
} {
  const headers: Record<string, string> = {};
  const ctx = {
    get: (key: string) =>
      key === "session"
        ? {
            authSubject,
            email: `${authSubject}@example.test`,
            emailVerified: true,
            displayName: authSubject,
          }
        : undefined,
    header: (name: string, value: string) => {
      headers[name.toLowerCase()] = value;
    },
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json", ...headers },
      }),
  } as unknown as AppContext;
  return { ctx, headers };
}

describe("Stage 4 Hardening Part 3 — Unit Verification", () => {
  describe("AI secret cipher v2 AAD binding & non-production warning", () => {
    it("binds v2 ciphertexts to AAD while preserving legacy v1 decryption", async () => {
      const cipher = createAiSecretCipher("master-secret-key-for-unit-tests-01");
      const wksA = "wks_01j90000000000000000000001";
      const wksB = "wks_01j90000000000000000000002";

      // v2 envelope with workspaceId AAD
      const v2 = await cipher.encrypt("sk-secret-alpha", wksA);
      expect(v2.startsWith("v2:")).toBe(true);
      expect(await cipher.decrypt(v2, wksA)).toBe("sk-secret-alpha");

      // Missing or mismatched AAD MUST fail decryption
      await expect(cipher.decrypt(v2)).rejects.toThrow(/Missing AAD/);
      await expect(cipher.decrypt(v2, wksB)).rejects.toThrow();

      // Legacy v1 envelope (no AAD) MUST remain decryptable both with and without AAD
      const v1 = await cipher.encrypt("sk-legacy-beta");
      expect(v1.startsWith("v1:")).toBe(true);
      expect(await cipher.decrypt(v1)).toBe("sk-legacy-beta");
      expect(await cipher.decrypt(v1, wksA)).toBe("sk-legacy-beta");
    });

    it("warns when falling back to dev secret outside production/test", () => {
      const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

      const stagingCipher = createAiSecretCipherFromEnv(
        { NODE_ENV: "staging" },
        "fallback-dev-secret-123456",
      );
      expect(stagingCipher).toBeDefined();
      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toContain("PROOD_AI_ENCRYPTION_KEY");

      warnSpy.mockClear();
      const testCipher = createAiSecretCipherFromEnv(
        { NODE_ENV: "test" },
        "fallback-dev-secret-123456",
      );
      expect(testCipher).toBeDefined();
      expect(warnSpy).not.toHaveBeenCalled();

      expect(
        createAiSecretCipherFromEnv(
          { NODE_ENV: "production" },
          "fallback-dev-secret-123456",
        ),
      ).toBeUndefined();
    });
  });

  describe("Draflow operator client egress hardening", () => {
    const workspaceId = "wks_01j90000000000000000000001" as WorkspaceId;
    const token = "draflow_service_token_0123456789abcdef";

    const sampleWorkflow = {
      schema: "draflow/v1" as const,
      id: "wf_1",
      name: "wf_1",
      settings: {},
      nodes: [],
      connections: [],
    };

    it("sends redirect: 'error' on operator requests", async () => {
      let capturedInit: RequestInit | undefined;
      const client = createDraflowOperatorClient({
        baseUrl: "https://draflow.example.test",
        serviceToken: token,
        fetch: async (_url, init) => {
          capturedInit = init;
          return new Response(
            JSON.stringify({
              workflowId: "wf_1",
              workflowName: "wf_1",
              activeRevision: null,
              review: "a".repeat(64),
              changes: [],
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        },
      });

      await client.previewPublication({
        workspaceId,
        workflow: sampleWorkflow,
      });
      expect(capturedInit?.redirect).toBe("error");
    });

    it("rejects oversized operator responses via content-length and streaming cap", async () => {
      const headerClient = createDraflowOperatorClient({
        baseUrl: "https://draflow.example.test",
        serviceToken: token,
        fetch: async () =>
          new Response("{}", {
            status: 200,
            headers: {
              "content-type": "application/json",
              "content-length": String(MAX_OPERATOR_RESPONSE_BYTES + 1),
            },
          }),
      });
      await expect(
        headerClient.previewPublication({
          workspaceId,
          workflow: sampleWorkflow,
        }),
      ).rejects.toMatchObject({
        name: DraflowPublicationError.name,
        kind: "unavailable",
      });

      const chunk = new Uint8Array(64 * 1024).fill(65);
      const streamClient = createDraflowOperatorClient({
        baseUrl: "https://draflow.example.test",
        serviceToken: token,
        fetch: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                for (let i = 0; i < 10; i += 1) {
                  controller.enqueue(chunk);
                }
                controller.close();
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          ),
      });
      await expect(
        streamClient.previewPublication({
          workspaceId,
          workflow: sampleWorkflow,
        }),
      ).rejects.toMatchObject({
        name: DraflowPublicationError.name,
        kind: "unavailable",
      });
    });
  });

  describe("Automation Studio SSE refresh filter", () => {
    it("refreshes only for automation, task lifecycle, project, and membership events", () => {
      expect(shouldRefreshAutomation("automation.applied")).toBe(true);
      expect(shouldRefreshAutomation("automation.rule.publish")).toBe(true);
      expect(shouldRefreshAutomation("task.created")).toBe(true);
      expect(shouldRefreshAutomation("task.updated")).toBe(true);
      expect(shouldRefreshAutomation("task.started")).toBe(true);
      expect(shouldRefreshAutomation("task.manual")).toBe(true);
      expect(shouldRefreshAutomation("project.updated")).toBe(true);
      expect(shouldRefreshAutomation("workspace.member.updated")).toBe(true);

      expect(shouldRefreshAutomation("note.updated")).toBe(false);
      expect(shouldRefreshAutomation("note.created")).toBe(false);
      expect(shouldRefreshAutomation("task.comment.created")).toBe(false);
      expect(shouldRefreshAutomation("inbox.notification.created")).toBe(false);
      expect(shouldRefreshAutomation("user.preferences.updated")).toBe(false);
    });
  });

  describe("createRouteRateLimiter", () => {
    it("enforces fixed-window limits, emits Retry-After, isolates principals, and resets after windowMs", async () => {
      let nowMs = 1_700_000_000_000;
      const limiter = createRouteRateLimiter("test-scope", {
        maxRequests: 2,
        windowMs: 10_000,
        maxEntries: 2,
        now: () => nowMs,
      });

      const invoke = async (sub: string) => {
        let passed = false;
        const { ctx, headers } = createRateLimitContext(sub);
        const res = await limiter(ctx, async () => {
          passed = true;
        });
        return { passed, res, headers };
      };

      // User A: 2 allowed, 3rd rejected with 429 + Retry-After
      expect((await invoke("user-a")).passed).toBe(true);
      expect((await invoke("user-a")).passed).toBe(true);
      const limited = await invoke("user-a");
      expect(limited.passed).toBe(false);
      expect(limited.res).toBeInstanceOf(Response);
      expect((limited.res as Response).status).toBe(429);
      expect(limited.headers["retry-after"]).toBe("10");
      expect(await (limited.res as Response).json()).toMatchObject({
        error: { code: "RATE_LIMITED", messageKey: "error.rateLimited" },
      });

      // User B has an independent bucket
      expect((await invoke("user-b")).passed).toBe(true);

      // User C triggers maxEntries pruning without throwing
      expect((await invoke("user-c")).passed).toBe(true);

      // After window elapses, User A is allowed again
      nowMs += 10_001;
      expect((await invoke("user-a")).passed).toBe(true);
    });
  });
});
