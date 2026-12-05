import type {
  AiSecretCipherPort,
  LlmChatCompletionRequest,
  LlmChatCompletionResult,
  LlmGatewayPort,
} from "@prood/application";
import {
  MAX_AI_RESPONSE_CHARS,
  normalizeAiGatewayBaseUrl,
} from "@prood/domain";

export type LlmGatewayErrorCode =
  | "timeout"
  | "rate_limited"
  | "auth_failed"
  | "provider_unavailable"
  | "bad_response";

export interface LlmGatewayErrorUsage {
  readonly promptTokens: number;
  readonly completionTokens: number;
  readonly totalTokens: number;
  readonly estimatedCostMicros: number;
}

export class LlmGatewayError extends Error {
  readonly code: LlmGatewayErrorCode;
  readonly httpStatus?: number;
  readonly usage?: LlmGatewayErrorUsage;

  constructor(
    code: LlmGatewayErrorCode,
    message: string,
    options?: {
      httpStatus?: number;
      cause?: unknown;
      usage?: LlmGatewayErrorUsage;
    },
  ) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = "LlmGatewayError";
    this.code = code;
    if (options?.httpStatus !== undefined) {
      this.httpStatus = options.httpStatus;
    }
    if (options?.usage !== undefined) {
      this.usage = options.usage;
    }
  }
}

export function resolveChatCompletionsUrl(baseUrl: string): string {
  const normalized = normalizeAiGatewayBaseUrl(baseUrl);
  if (!normalized) {
    throw new LlmGatewayError("bad_response", "Invalid AI gateway base URL");
  }
  if (normalized.endsWith("/chat/completions")) {
    return normalized;
  }
  if (normalized.endsWith("/v1")) {
    return `${normalized}/chat/completions`;
  }
  return `${normalized}/v1/chat/completions`;
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.trunc(value);
}

function parseCostMicrosHeader(raw: string | null): number {
  if (!raw) {
    return 0;
  }
  const usd = Number(raw.trim());
  if (!Number.isFinite(usd) || usd < 0) {
    return 0;
  }
  return Math.round(usd * 1_000_000);
}

export interface OpenAiCompatibleClientOptions {
  readonly fetch?: typeof fetch;
}

/**
 * Single OpenAI-compatible HTTP client supporting both LiteLLM Gateway and
 * local OpenAI-compatible servers (vLLM / Ollama / llama.cpp).
 * Always executes outside DB transactions.
 */
export function createOpenAiCompatibleLlmClient(
  options: OpenAiCompatibleClientOptions = {},
): LlmGatewayPort {
  const fetchImpl = options.fetch ?? fetch;

  return {
    async completeChat(
      request: LlmChatCompletionRequest,
    ): Promise<LlmChatCompletionResult> {
      const endpoint = resolveChatCompletionsUrl(request.baseUrl);
      const controller = new AbortController();
      const timeoutHandle = setTimeout(() => {
        controller.abort(new Error("AI gateway request timed out"));
      }, request.timeoutMs);

      const headers: Record<string, string> = {
        "content-type": "application/json",
        accept: "application/json",
      };
      if (request.apiKey) {
        headers.authorization = `Bearer ${request.apiKey}`;
      }

      const payload: Record<string, unknown> = {
        model: request.model,
        messages: request.messages.map((m) => ({
          role: m.role,
          content: m.content,
        })),
        temperature: request.temperature ?? 0.2,
        ...(request.maxTokens !== undefined
          ? { max_tokens: request.maxTokens }
          : {}),
        ...(request.responseFormatJson
          ? { response_format: { type: "json_object" } }
          : {}),
        ...(request.userTag ? { user: request.userTag } : {}),
      };

      let response: Response;
      let body: unknown;
      try {
        try {
          response = await fetchImpl(endpoint, {
            method: "POST",
            headers,
            body: JSON.stringify(payload),
            signal: controller.signal,
          });
        } catch (error) {
          if (controller.signal.aborted) {
            throw new LlmGatewayError(
              "timeout",
              "AI gateway request timed out",
              {
                cause: error,
              },
            );
          }
          throw new LlmGatewayError(
            "provider_unavailable",
            "AI gateway network request failed",
            { cause: error },
          );
        }

        if (!response.ok) {
          void response.body?.cancel().catch(() => undefined);
          const status = response.status;
          if (status === 401 || status === 403) {
            throw new LlmGatewayError(
              "auth_failed",
              `AI gateway authentication failed (HTTP ${status})`,
              { httpStatus: status },
            );
          }
          if (status === 429) {
            throw new LlmGatewayError(
              "rate_limited",
              "AI gateway rate limit or provider budget exceeded (HTTP 429)",
              { httpStatus: status },
            );
          }
          throw new LlmGatewayError(
            "provider_unavailable",
            `AI gateway returned HTTP ${status}`,
            { httpStatus: status },
          );
        }

        try {
          body = await response.json();
        } catch (error) {
          if (controller.signal.aborted) {
            throw new LlmGatewayError(
              "timeout",
              "AI gateway response body timed out",
              { cause: error },
            );
          }
          throw new LlmGatewayError(
            "bad_response",
            "AI gateway returned invalid JSON",
            { cause: error },
          );
        }
      } finally {
        clearTimeout(timeoutHandle);
      }

      if (!body || typeof body !== "object") {
        throw new LlmGatewayError(
          "bad_response",
          "AI gateway returned non-object response",
        );
      }

      const rec = body as {
        model?: unknown;
        choices?: Array<{
          message?: { content?: unknown };
          text?: unknown;
        }>;
        usage?: {
          prompt_tokens?: unknown;
          completion_tokens?: unknown;
          total_tokens?: unknown;
        };
      };

      const promptTokens = toNonNegativeInt(rec.usage?.prompt_tokens);
      const completionTokens = toNonNegativeInt(rec.usage?.completion_tokens);
      const totalTokens = Math.max(
        toNonNegativeInt(rec.usage?.total_tokens),
        promptTokens + completionTokens,
      );
      const estimatedCostMicros = parseCostMicrosHeader(
        response.headers.get("x-litellm-response-cost"),
      );

      const firstChoice = Array.isArray(rec.choices) ? rec.choices[0] : undefined;
      const rawContent =
        typeof firstChoice?.message?.content === "string"
          ? firstChoice.message.content
          : typeof firstChoice?.text === "string"
            ? firstChoice.text
            : null;

      if (rawContent === null || rawContent.trim().length === 0) {
        throw new LlmGatewayError(
          "bad_response",
          "AI gateway returned empty completion content",
          {
            usage: {
              promptTokens,
              completionTokens,
              totalTokens,
              estimatedCostMicros,
            },
          },
        );
      }

      return {
        content: rawContent.trim().slice(0, MAX_AI_RESPONSE_CHARS),
        model:
          typeof rec.model === "string" && rec.model.trim()
            ? rec.model.trim()
            : request.model,
        promptTokens,
        completionTokens,
        totalTokens,
        estimatedCostMicros,
      };
    },
  };
}

// ── Server-side AES-256-GCM encryption for workspace AI API keys ──

const SECRET_ENVELOPE_PREFIX = "v1:";
const AES_GCM_IV_BYTES = 12;
const HKDF_SALT = new TextEncoder().encode("prood-ai-secret-salt-v1");
const HKDF_INFO = new TextEncoder().encode("prood-ai-api-key-aes-256-gcm-v1");

function getSubtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) {
    throw new Error("Web Crypto API (crypto.subtle) is unavailable");
  }
  return globalThis.crypto.subtle;
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return globalThis.btoa(binary);
}

function base64ToBytes(encoded: string): Uint8Array {
  const binary = globalThis.atob(encoded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

async function deriveAesKey(rawSecret: string): Promise<CryptoKey> {
  const subtle = getSubtle();
  const keyBytes = new TextEncoder().encode(rawSecret);
  const baseKey = await subtle.importKey(
    "raw",
    toArrayBuffer(keyBytes),
    "HKDF",
    false,
    ["deriveKey"],
  );
  return subtle.deriveKey(
    {
      name: "HKDF",
      hash: "SHA-256",
      salt: toArrayBuffer(HKDF_SALT),
      info: toArrayBuffer(HKDF_INFO),
    },
    baseKey,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"],
  );
}

/**
 * Creates a server-side AES-256-GCM cipher for encrypting workspace AI API
 * keys at rest in SQLite / PostgreSQL. Keys are never stored in plaintext and
 * never returned to browser clients.
 */
export function createAiSecretCipher(masterSecret: string): AiSecretCipherPort {
  if (!masterSecret || masterSecret.trim().length < 16) {
    throw new Error(
      "AI encryption key material must be at least 16 characters",
    );
  }
  let cachedKeyPromise: Promise<CryptoKey> | null = null;
  const getKey = () => {
    if (!cachedKeyPromise) {
      cachedKeyPromise = deriveAesKey(masterSecret);
    }
    return cachedKeyPromise;
  };

  return {
    async encrypt(plaintext: string): Promise<string> {
      const key = await getKey();
      const iv = new Uint8Array(AES_GCM_IV_BYTES);
      globalThis.crypto.getRandomValues(iv);
      const encoded = new TextEncoder().encode(plaintext);
      const cipherBuf = await getSubtle().encrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv) },
        key,
        toArrayBuffer(encoded),
      );
      return `${SECRET_ENVELOPE_PREFIX}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(cipherBuf))}`;
    },

    async decrypt(envelope: string): Promise<string> {
      if (!envelope.startsWith(SECRET_ENVELOPE_PREFIX)) {
        throw new Error("Unsupported encrypted AI secret format");
      }
      const rest = envelope.slice(SECRET_ENVELOPE_PREFIX.length);
      const sepIdx = rest.indexOf(":");
      if (sepIdx <= 0) {
        throw new Error("Malformed encrypted AI secret envelope");
      }
      const iv = base64ToBytes(rest.slice(0, sepIdx));
      const ciphertext = base64ToBytes(rest.slice(sepIdx + 1));
      if (iv.byteLength !== AES_GCM_IV_BYTES || ciphertext.byteLength < 16) {
        throw new Error("Malformed encrypted AI secret payload");
      }
      const key = await getKey();
      const plainBuf = await getSubtle().decrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv) },
        key,
        toArrayBuffer(ciphertext),
      );
      return new TextDecoder().decode(plainBuf);
    },
  };
}

/**
 * Resolves the AI secret cipher from `PROOD_AI_ENCRYPTION_KEY`.
 * In `NODE_ENV=production`, saving/decrypting API keys requires an explicit
 * `PROOD_AI_ENCRYPTION_KEY` (>= 32 chars). Outside production, falls back to
 * `fallbackSecret` (e.g. dev `PROOD_AUTH_SECRET`) with a dedicated HKDF domain.
 */
export function createAiSecretCipherFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fallbackSecret?: string,
): AiSecretCipherPort | undefined {
  const configured = env.PROOD_AI_ENCRYPTION_KEY?.trim();
  if (configured) {
    if (configured.length < 32) {
      throw new Error(
        "PROOD_AI_ENCRYPTION_KEY must be at least 32 characters when configured",
      );
    }
    return createAiSecretCipher(configured);
  }
  if (env.NODE_ENV === "production") {
    return undefined;
  }
  if (fallbackSecret && fallbackSecret.trim().length >= 16) {
    return createAiSecretCipher(`dev-ai-key:${fallbackSecret}`);
  }
  return undefined;
}
