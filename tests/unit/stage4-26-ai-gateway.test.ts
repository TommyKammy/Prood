import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import type { OutboxEventRecord } from "@prood/application";
import {
  computeMonthStartUtcIso,
  extractApiKeyLast4,
  isValidAiBudgetMicros,
  isValidAiModelName,
  isValidAiProviderKind,
  isValidAiTimeoutMs,
  isValidAiTokenLimit,
  normalizeAiGatewayBaseUrl,
  sanitizeAiText,
  type EventId,
  type OutboxId,
  type ProjectId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import {
  createAiSecretCipher,
  createAiSecretCipherFromEnv,
  createOpenAiCompatibleLlmClient,
  LlmGatewayError,
  resolveChatCompletionsUrl,
} from "@prood/integration-llm";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";

const servers: Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const srv = servers.pop()!;
    srv.closeAllConnections();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

async function startMockServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<string> {
  const server = createServer(handler);
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    throw new Error("Expected TCP address");
  }
  return `http://127.0.0.1:${addr.port}`;
}

describe("Stage 4 PR 26: AI domain helpers, cipher, HTTP client & Retraced mapping", () => {
  it("validates AI gateway URLs, model names, caps, timeout, and key masks", () => {
    expect(normalizeAiGatewayBaseUrl("http://127.0.0.1:4000/")).toBe(
      "http://127.0.0.1:4000",
    );
    expect(normalizeAiGatewayBaseUrl("https://litellm.internal/v1///")).toBe(
      "https://litellm.internal/v1",
    );
    expect(normalizeAiGatewayBaseUrl("ftp://litellm.internal")).toBeNull();
    expect(
      normalizeAiGatewayBaseUrl("https://user:pass@litellm.internal"),
    ).toBeNull();
    expect(
      normalizeAiGatewayBaseUrl("https://litellm.internal?foo=bar"),
    ).toBeNull();
    expect(
      normalizeAiGatewayBaseUrl("https://litellm.internal#frag"),
    ).toBeNull();

    expect(isValidAiProviderKind("litellm")).toBe(true);
    expect(isValidAiProviderKind("openai_compatible")).toBe(true);
    expect(isValidAiProviderKind("anthropic")).toBe(false);

    expect(isValidAiModelName("gpt-4o-mini")).toBe(true);
    expect(isValidAiModelName("ollama/llama3.2:latest")).toBe(true);
    expect(isValidAiModelName("bad model name")).toBe(false);
    expect(isValidAiModelName("")).toBe(false);

    expect(isValidAiTimeoutMs(20_000)).toBe(true);
    expect(isValidAiTimeoutMs(500)).toBe(false);
    expect(isValidAiTimeoutMs(200_000)).toBe(false);

    expect(isValidAiBudgetMicros(0)).toBe(true);
    expect(isValidAiBudgetMicros(5_000_000)).toBe(true);
    expect(isValidAiBudgetMicros(-1)).toBe(false);
    expect(isValidAiBudgetMicros(1.5)).toBe(false);

    expect(isValidAiTokenLimit(100_000)).toBe(true);
    expect(isValidAiTokenLimit(-10)).toBe(false);

    expect(extractApiKeyLast4("sk-live-secret-9876")).toBe("9876");
    expect(extractApiKeyLast4("short")).toBeNull();
  });

  it("computes timezone-aware month boundaries and redacts credentials from prompt text", () => {
    // 2026-11-30T16:00:00Z is 2026-12-01T01:00:00+09:00 in Asia/Tokyo
    const now = new Date("2026-11-30T16:00:00.000Z");
    expect(computeMonthStartUtcIso(now, "UTC")).toBe(
      "2026-11-01T00:00:00.000Z",
    );
    expect(computeMonthStartUtcIso(now, "Asia/Tokyo")).toBe(
      "2026-11-30T15:00:00.000Z",
    );

    const sanitized = sanitizeAiText(
      "Check Authorization: Bearer topsecret123 and api_key=sk-abc123456\u0000",
      500,
    );
    expect(sanitized).not.toContain("topsecret123");
    expect(sanitized).not.toContain("sk-abc123456");
  });

  it("encrypts and decrypts API keys with AES-256-GCM and fails closed in production", async () => {
    const cipher = createAiSecretCipher(
      "unit-test-master-secret-at-least-32-chars",
    );
    const enc1 = await cipher.encrypt("sk-litellm-super-secret-key");
    const enc2 = await cipher.encrypt("sk-litellm-super-secret-key");
    expect(enc1.startsWith("v1:")).toBe(true);
    expect(enc1).not.toBe(enc2); // random IV every time
    expect(enc1).not.toContain("sk-litellm-super-secret-key");
    expect(await cipher.decrypt(enc1)).toBe("sk-litellm-super-secret-key");
    expect(await cipher.decrypt(enc2)).toBe("sk-litellm-super-secret-key");

    // Tampered ciphertext must fail authentication tag check
    const parts = enc1.split(":");
    const tampered = `${parts[0]}:${parts[1]}:${parts[2]!.slice(0, -2)}AA`;
    await expect(cipher.decrypt(tampered)).rejects.toThrow();

    // Production without PROOD_AI_ENCRYPTION_KEY fails closed (returns undefined)
    expect(
      createAiSecretCipherFromEnv(
        { NODE_ENV: "production" },
        "fallback-secret-32-chars-minimum",
      ),
    ).toBeUndefined();
    // Development falls back to auth secret
    const devCipher = createAiSecretCipherFromEnv(
      { NODE_ENV: "development" },
      "fallback-secret-32-chars-minimum",
    );
    expect(devCipher).toBeDefined();
    expect(await devCipher!.decrypt(await devCipher!.encrypt("k-123"))).toBe(
      "k-123",
    );
  });

  it("resolves /v1/chat/completions URLs and handles LiteLLM / OpenAI-compatible HTTP responses & errors", async () => {
    expect(resolveChatCompletionsUrl("http://127.0.0.1:4000")).toBe(
      "http://127.0.0.1:4000/v1/chat/completions",
    );
    expect(resolveChatCompletionsUrl("http://127.0.0.1:11434/v1")).toBe(
      "http://127.0.0.1:11434/v1/chat/completions",
    );
    expect(
      resolveChatCompletionsUrl("http://127.0.0.1:4000/v1/chat/completions"),
    ).toBe("http://127.0.0.1:4000/v1/chat/completions");

    let mode: "ok" | "401" | "429" | "503" | "slow" | "slow_body" | "empty" = "ok";
    const baseUrl = await startMockServer((req, res) => {
      if (mode === "empty") {
        res.writeHead(200, {
          "content-type": "application/json",
          "x-litellm-response-cost": "0.0042",
        });
        res.end(
          JSON.stringify({
            model: "gpt-4o-mini",
            choices: [{ message: { content: "   " } }],
            usage: { prompt_tokens: 90, completion_tokens: 10, total_tokens: 100 },
          }),
        );
        return;
      }
      if (mode === "slow") {
        setTimeout(() => {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ choices: [{ message: { content: "late" } }] }));
        }, 500);
        return;
      }
      if (mode === "slow_body") {
        res.writeHead(200, { "content-type": "application/json" });
        res.flushHeaders();
        res.write('{"choices":[{"message":{"content":"');
        const bodyTimer = setTimeout(() => {
          if (!res.destroyed) {
            res.end('late"}}]}');
          }
        }, 500);
        req.on("close", () => clearTimeout(bodyTimer));
        return;
      }
      if (mode === "401") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "invalid key" }));
        return;
      }
      if (mode === "429") {
        res.writeHead(429, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "rate limited" }));
        return;
      }
      if (mode === "503") {
        res.writeHead(503, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream down" }));
        return;
      }
      expect(req.url).toBe("/v1/chat/completions");
      expect(req.headers.authorization).toBe("Bearer test-key-1234");
      res.writeHead(200, {
        "content-type": "application/json",
        "x-litellm-response-cost": "0.0025",
      });
      res.end(
        JSON.stringify({
          model: "gpt-4o-mini",
          choices: [{ message: { content: "Hello summary" } }],
          usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
        }),
      );
    });

    const client = createOpenAiCompatibleLlmClient({
      allowedHosts: ["127.0.0.1"],
    });
    const ok = await client.completeChat({
      providerKind: "litellm",
      baseUrl,
      apiKey: "test-key-1234",
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 2_000,
    });
    expect(ok).toEqual({
      content: "Hello summary",
      model: "gpt-4o-mini",
      promptTokens: 120,
      completionTokens: 30,
      totalTokens: 150,
      estimatedCostMicros: 2_500,
    });

    mode = "401";
    await expect(
      client.completeChat({
        providerKind: "litellm",
        baseUrl,
        apiKey: "bad",
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: "auth_failed" });

    mode = "429";
    await expect(
      client.completeChat({
        providerKind: "openai_compatible",
        baseUrl,
        apiKey: null,
        model: "local-llama",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: "rate_limited" });

    mode = "503";
    await expect(
      client.completeChat({
        providerKind: "openai_compatible",
        baseUrl,
        apiKey: null,
        model: "local-llama",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 2_000,
      }),
    ).rejects.toMatchObject({ code: "provider_unavailable" });

    mode = "slow";
    try {
      await client.completeChat({
        providerKind: "openai_compatible",
        baseUrl,
        apiKey: null,
        model: "local-llama",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 100,
      });
      throw new Error("Expected timeout");
    } catch (error) {
      expect(error).toBeInstanceOf(LlmGatewayError);
      expect((error as LlmGatewayError).code).toBe("timeout");
    }

    mode = "slow_body";
    try {
      await client.completeChat({
        providerKind: "openai_compatible",
        baseUrl,
        apiKey: null,
        model: "local-llama",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 100,
      });
      throw new Error("Expected body timeout");
    } catch (error) {
      expect(error).toBeInstanceOf(LlmGatewayError);
      expect((error as LlmGatewayError).code).toBe("timeout");
    }

    mode = "empty";
    try {
      await client.completeChat({
        providerKind: "litellm",
        baseUrl,
        apiKey: "test-key-1234",
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 2_000,
      });
      throw new Error("Expected bad_response for empty completion");
    } catch (error) {
      expect(error).toBeInstanceOf(LlmGatewayError);
      expect((error as LlmGatewayError).code).toBe("bad_response");
      expect((error as LlmGatewayError).usage).toEqual({
        promptTokens: 90,
        completionTokens: 10,
        totalTokens: 100,
        estimatedCostMicros: 4_200,
      });
    }
  });

  it("maps ai.* outbox events into Retraced structured fields without copying raw prompts or keys", () => {
    const outboxEvent: OutboxEventRecord = {
      id: "out_01TEST00000000000000000001" as OutboxId,
      eventId: "evt_01TEST00000000000000000001" as EventId,
      schemaVersion: 1,
      workspaceId: "wks_01TEST00000000000000000001" as WorkspaceId,
      projectId: "prj_01TEST00000000000000000001" as ProjectId,
      eventType: "ai.execution.completed",
      action: "ai.task_summary",
      outcome: "succeeded",
      actorUserId: "usr_01TEST00000000000000000001" as UserId,
      actorType: "user",
      channel: "api",
      targetType: "task",
      targetId: "tsk_01TEST00000000000000000001",
      reasonCode: null,
      payload: {
        workspaceId: "wks_01TEST00000000000000000001",
        projectId: "prj_01TEST00000000000000000001",
        actorUserId: "usr_01TEST00000000000000000001",
        executionId: "air_01TEST00000000000000000001",
        purpose: "task_summary",
        model: "gpt-4o-mini",
        targetType: "task",
        targetId: "tsk_01TEST00000000000000000001",
        totalTokens: 256,
        estimatedCostMicros: 1200,
        resultNoteId: "not_01TEST00000000000000000001",
        proposalId: "aip_01TEST00000000000000000001",
        outcome: "succeeded",
        rawPrompt: "SHOULD_NEVER_APPEAR",
        apiKey: "sk-never-copy",
      },
      occurredAt: "2026-12-06T00:00:00.000Z",
      deliveryStatus: "pending",
      attempts: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: "2026-12-06T00:00:00.000Z",
      lastError: null,
      deliveredAt: null,
      createdAt: "2026-12-06T00:00:00.000Z",
    };

    const mapped = mapOutboxEventToRetraced(outboxEvent);
    expect(mapped.action).toBe("ai.execution.completed");
    expect(mapped.is_failure).toBe(false);
    expect(mapped.fields["ai.purpose"]).toBe("task_summary");
    expect(mapped.fields["ai.model"]).toBe("gpt-4o-mini");
    expect(mapped.fields["ai.targetType"]).toBe("task");
    expect(mapped.fields["ai.targetId"]).toBe("tsk_01TEST00000000000000000001");
    expect(mapped.fields["ai.totalTokens"]).toBe("256");
    expect(mapped.fields["ai.resultNoteId"]).toBe("not_01TEST00000000000000000001");
    expect(mapped.fields["ai.proposalId"]).toBe("aip_01TEST00000000000000000001");
    expect(JSON.stringify(mapped)).not.toContain("SHOULD_NEVER_APPEAR");
    expect(JSON.stringify(mapped)).not.toContain("sk-never-copy");
  });
});

it.each(["openai", "opencode"] as const)(
  "uses the fixed %s wire format and bills measured tokens",
  async (cloudProvider) => {
    const openai = cloudProvider === "openai";
    const model = openai ? "gpt-6-luna" : "deepseek-v4.1-flash";
    const baseUrl = openai
      ? "https://api.openai.com/v1/responses"
      : "https://opencode.ai/inference/openai/v1/chat/completions";
    let bad = false;
    const client = createOpenAiCompatibleLlmClient({
      lookup: async () => [{ address: "1.1.1.1", family: 4 }],
      fetch: async (url, init) => {
        expect(String(url)).toBe(baseUrl);
        const payload = JSON.parse(String(init?.body));
        expect(payload.user).toBeUndefined();
        if (openai)
          expect(payload).toMatchObject({ store: false, service_tier: "default", max_output_tokens: 128 });
        else expect(payload).toMatchObject({ thinking: { type: "disabled" }, max_tokens: 128 });
        const total_tokens = bad ? 0 : 110;
        return Response.json(
          openai
            ? {
                model,
                status: "completed",
                output: [{ type: "message", content: [{ type: "output_text", text: "OK" }] }],
                usage: { input_tokens: 100, output_tokens: 10, total_tokens },
              }
            : {
                model,
                choices: [{ message: { content: "OK" } }],
                usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens },
              },
        );
      },
    });
    const req = {
      cloudProvider,
      baseUrl,
      model,
      apiKey: "test-value",
      providerKind: "openai_compatible" as const,
      messages: [{ role: "user" as const, content: "Hello" }],
      timeoutMs: 2000,
      maxTokens: 128,
      userTag: "internal",
    };
    expect(await client.completeChat(req)).toMatchObject({
      content: "OK",
      estimatedCostMicros: openai ? 15 : 42,
    });
    bad = true;
    await expect(client.completeChat(req)).rejects.toThrow("Inconsistent");
  },
);

it("checks only the selected catalog via the configured egress policy", async () => {
  const calls: string[] = [];
  const gateway = createOpenAiCompatibleLlmClient({
    allowedHosts: ["opencode.ai"],
    strictAllowlist: true,
    lookup: async () => [{ address: "1.1.1.1", family: 4 }],
    fetch: async (url, init) => {
      calls.push(String(url));
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      expect(init?.body).toBeUndefined();
      return Response.json({ data: [{ id: "deepseek-v4.1-flash" }, { id: "deepseek-v4.1-flash" }, null] });
    },
  });
  expect(gateway.allowsCloudHost!("openai")).toBe(false);
  await expect(gateway.listCloudModels!("openai", "test-key")).rejects.toMatchObject({
    code: "egress_blocked",
  });
  expect(await gateway.listCloudModels!("opencode", "test-key")).toEqual(["deepseek-v4.1-flash"]);
  expect(calls).toEqual(["https://opencode.ai/inference/v1/models"]);
});

it("isolates Go discovery and inference and prices the selected model", async () => {
  const urls: string[] = [];
  const client = createOpenAiCompatibleLlmClient({
    lookup: async () => [{ address: "1.1.1.1", family: 4 }],
    fetch: async (url, init) => {
      urls.push(String(url));
      if (init?.method === "GET") return Response.json({ data: [{ id: "glm-5.3" }] });
      const payload = JSON.parse(String(init?.body));
      expect(new Headers(init?.headers).get("x-opencode-session")).toMatch(/^ses_[0-9a-f]{32}$/);
      expect(payload.user).toBeUndefined();
      expect(payload.model).toBe("glm-5.3");
      return Response.json({
        model: payload.model,
        choices: [{ message: { content: "OK" } }],
        usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 },
      });
    },
  });
  await client.listCloudModels!("opencode_go", "test-key");
  const output = await client.completeChat({
    providerKind: "openai_compatible",
    baseUrl: "https://opencode.ai",
    cloudProvider: "opencode_go",
    userTag: "internal-only",
    model: "glm-5.3",
    apiKey: "test-key",
    timeoutMs: 2000,
    messages: [{ role: "user", content: "OK" }],
  });
  expect(output.estimatedCostMicros).toBe(184);
  expect(urls).toEqual([
    "https://opencode.ai/inference/go/v1/models",
    "https://opencode.ai/inference/go/openai/v1/chat/completions",
  ]);
});
