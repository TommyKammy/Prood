import { createHash, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import { isDevelopmentOrTest } from "@prood/application";
import type {
  AiSecretCipherPort,
  LlmChatCompletionRequest,
  LlmChatCompletionResult,
  LlmGatewayPort,
} from "@prood/application";
import {
  MAX_AI_RESPONSE_CHARS, cloudCostMicros, cloudRoot, cloudEndpoint,
  normalizeAiGatewayBaseUrl,
} from "@prood/domain";

export type LlmGatewayErrorCode =
  | "timeout"
  | "rate_limited"
  | "auth_failed"
  | "provider_unavailable"
  | "bad_response"
  | "egress_blocked";

export const DEFAULT_MAX_AI_RESPONSE_BYTES = 512 * 1024;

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

// ── Egress SSRF / DNS-rebinding policy ──

export interface AiEgressPolicy {
  /**
   * Operator-controlled allowlist of hosts (`host` or `host:port`, e.g.
   * `127.0.0.1:4000`, `litellm:4000`, `ollama.internal`). Entries here are
   * permitted to resolve to loopback or RFC1918/ULA private IP ranges.
   * Link-local / cloud metadata addresses (169.254.0.0/16, fe80::/10,
   * fd00:ec2::/32) are ALWAYS blocked even when allowlisted.
   */
  readonly allowedHosts?: readonly string[];
  /**
   * When true, ONLY hosts matching `allowedHosts` are permitted (supports
   * confidential-local-only / closed-network deployments where external cloud
   * fallback must be mechanically prevented).
   */
  readonly strictAllowlist?: boolean;
  /** Maximum response body size in bytes before JSON parsing (default 512 KiB). */
  readonly maxResponseBytes?: number;
}

interface ParsedAllowedHost {
  readonly host: string;
  readonly port: string | null;
}

export type DnsLookupAddress = {
  readonly address: string;
  readonly family: number;
};

export type DnsLookupFn = (
  hostname: string,
) => Promise<readonly DnsLookupAddress[]>;

function normalizeHostToken(raw: string): string {
  let host = raw.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function parseAllowedHostEntry(raw: string): ParsedAllowedHost | null {
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) {
    return null;
  }
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) {
      return null;
    }
    const host = normalizeHostToken(trimmed.slice(1, closeIdx));
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest) {
      return { host, port: null };
    }
    if (!rest.startsWith(":")) {
      return null;
    }
    const port = rest.slice(1);
    return /^\d+$/.test(port) ? { host, port } : null;
  }
  // Bare IPv6 address (contains multiple colons)
  const firstColon = trimmed.indexOf(":");
  const lastColon = trimmed.lastIndexOf(":");
  if (firstColon !== -1 && firstColon !== lastColon) {
    return { host: normalizeHostToken(trimmed), port: null };
  }
  if (firstColon !== -1) {
    const host = normalizeHostToken(trimmed.slice(0, firstColon));
    const port = trimmed.slice(firstColon + 1);
    if (!host || !/^\d+$/.test(port)) {
      return null;
    }
    return { host, port };
  }
  const host = normalizeHostToken(trimmed);
  return host ? { host, port: null } : null;
}

export function resolveAiEgressPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): AiEgressPolicy {
  const rawHosts = env.PROOD_AI_ALLOWED_HOSTS?.trim() ?? "";
  const allowedHosts = rawHosts
    ? rawHosts
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0)
    : [];
  // Workspace settings cannot grant network access.
  return { allowedHosts, strictAllowlist: true };
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function classifyIpv4Octets(
  octets: [number, number, number, number],
): "public" | "private_or_loopback" | "link_local" {
  const [a, b, c] = octets;
  // 169.254.0.0/16 (link-local / cloud instance metadata)
  if (a === 169 && b === 254) {
    return "link_local";
  }
  // 0.0.0.0/8, 10.0.0.0/8, 127.0.0.0/8
  if (a === 0 || a === 10 || a === 127) {
    return "private_or_loopback";
  }
  // 100.64.0.0/10 (CGNAT)
  if (a === 100 && b >= 64 && b <= 127) {
    return "private_or_loopback";
  }
  // 172.16.0.0/12
  if (a === 172 && b >= 16 && b <= 31) {
    return "private_or_loopback";
  }
  // 192.168.0.0/16
  if (a === 192 && b === 168) {
    return "private_or_loopback";
  }
  // 192.0.0.0/24, 192.0.2.0/24, 198.18.0.0/15, 198.51.100.0/24, 203.0.113.0/24
  if (
    (a === 192 && b === 0 && (c === 0 || c === 2)) ||
    (a === 198 && (b === 18 || b === 19)) ||
    (a === 198 && b === 51 && c === 100) ||
    (a === 203 && b === 0 && c === 113)
  ) {
    return "private_or_loopback";
  }
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved/broadcast)
  if (a >= 224) {
    return "private_or_loopback";
  }
  return "public";
}

function parseIpv6Groups(rawIp: string): number[] | null {
  // Strip zone index if present (e.g. fe80::1%eth0)
  const ip = rawIp.split("%")[0]!.toLowerCase();
  const doubleColonParts = ip.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (token.includes(".")) {
        // Dotted-quad IPv4 suffix allowed only as the final token
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Octets(token);
        if (!v4) return null;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
        groups.push(Number.parseInt(token, 16));
      }
    }
    return groups;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0]!);
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0]!);
  const right = parseSide(doubleColonParts[1]!);
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

export function classifyIpAddress(
  ip: string,
): "public" | "private_or_loopback" | "link_local" {
  const bare = ip.split("%")[0]!;
  const family = isIP(bare);
  if (family === 4) {
    const octets = parseIpv4Octets(bare);
    return octets ? classifyIpv4Octets(octets) : "link_local";
  }
  if (family === 6) {
    const groups = parseIpv6Groups(bare);
    if (!groups) return "link_local";

    const isZeroPrefix5 =
      groups[0] === 0 &&
      groups[1] === 0 &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0;

    // ::ffff:0:0/96 (IPv4-mapped IPv6)
    if (isZeroPrefix5 && groups[5] === 0xffff) {
      return classifyIpv4Octets([
        groups[6]! >> 8,
        groups[6]! & 0xff,
        groups[7]! >> 8,
        groups[7]! & 0xff,
      ]);
    }
    // 64:ff9b::/96 (NAT64)
    if (
      groups[0] === 0x0064 &&
      groups[1] === 0xff9b &&
      groups[2] === 0 &&
      groups[3] === 0 &&
      groups[4] === 0 &&
      groups[5] === 0
    ) {
      return classifyIpv4Octets([
        groups[6]! >> 8,
        groups[6]! & 0xff,
        groups[7]! >> 8,
        groups[7]! & 0xff,
      ]);
    }
    // 2002::/16 (6to4 embeds IPv4 in groups[1..2])
    if (groups[0] === 0x2002) {
      return classifyIpv4Octets([
        groups[1]! >> 8,
        groups[1]! & 0xff,
        groups[2]! >> 8,
        groups[2]! & 0xff,
      ]);
    }
    // fe80::/10 (link-local) and fd00:ec2::/32 (AWS IPv6 IMDS)
    if (
      (groups[0]! & 0xffc0) === 0xfe80 ||
      (groups[0] === 0xfd00 && groups[1] === 0x0ec2)
    ) {
      return "link_local";
    }
    // ::/128, ::1/128, IPv4-compatible ::a.b.c.d
    if (isZeroPrefix5 && groups[5] === 0) {
      return "private_or_loopback";
    }
    // fc00::/7 (ULA), fec0::/10 (deprecated site-local), ff00::/8 (multicast), 2001:db8::/32 (doc)
    if (
      (groups[0]! & 0xfe00) === 0xfc00 ||
      (groups[0]! & 0xffc0) === 0xfec0 ||
      (groups[0]! & 0xff00) === 0xff00 ||
      (groups[0] === 0x2001 && groups[1] === 0x0db8)
    ) {
      return "private_or_loopback";
    }
    return "public";
  }
  return "link_local";
}

function matchesAllowedHosts(
  url: URL,
  allowed: readonly ParsedAllowedHost[],
): boolean {
  if (allowed.length === 0) return false;
  const host = normalizeHostToken(url.hostname);
  const port = url.port || (url.protocol === "https:" ? "443" : "80");
  return allowed.some(
    (entry) =>
      entry.host === host && (entry.port === null || entry.port === port),
  );
}

interface PinnedAddress {
  readonly address: string;
  readonly family: 4 | 6;
}

async function resolveAndValidateEndpoint(
  endpointUrl: string,
  allowed: readonly ParsedAllowedHost[],
  strictAllowlist: boolean,
  lookupFn: DnsLookupFn,
): Promise<{
  readonly url: URL;
  readonly pinnedAddresses: readonly PinnedAddress[];
}> {
  let parsed: URL;
  try {
    parsed = new URL(endpointUrl);
  } catch {
    throw new LlmGatewayError("bad_response", "Invalid AI gateway URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new LlmGatewayError(
      "egress_blocked",
      "AI gateway URL scheme is not allowed",
    );
  }
  if (parsed.username || parsed.password) {
    throw new LlmGatewayError(
      "egress_blocked",
      "AI gateway URL must not embed credentials",
    );
  }

  const isAllowlisted = matchesAllowedHosts(parsed, allowed);
  if (strictAllowlist && !isAllowlisted) {
    throw new LlmGatewayError(
      "egress_blocked",
      "AI gateway host is not in PROOD_AI_ALLOWED_HOSTS",
    );
  }

  const bareHost = normalizeHostToken(parsed.hostname);
  const literalFamily = isIP(bareHost);
  if (literalFamily === 4 || literalFamily === 6) {
    const classification = classifyIpAddress(bareHost);
    if (classification === "link_local") {
      throw new LlmGatewayError(
        "egress_blocked",
        "AI gateway target is a blocked link-local or metadata address",
      );
    }
    if (classification === "private_or_loopback" && !isAllowlisted) {
      throw new LlmGatewayError(
        "egress_blocked",
        "AI gateway target is a blocked loopback or private IP address",
      );
    }
    return {
      url: parsed,
      pinnedAddresses: [{ address: bareHost, family: literalFamily }],
    };
  }

  if (
    (bareHost === "localhost" || bareHost.endsWith(".localhost")) &&
    !isAllowlisted
  ) {
    throw new LlmGatewayError(
      "egress_blocked",
      "AI gateway localhost target is blocked unless allowlisted",
    );
  }

  let resolved: readonly DnsLookupAddress[];
  try {
    resolved = await lookupFn(bareHost);
  } catch (error) {
    throw new LlmGatewayError(
      "egress_blocked",
      "AI gateway hostname could not be resolved safely",
      { cause: error },
    );
  }
  if (!resolved || resolved.length === 0) {
    throw new LlmGatewayError(
      "egress_blocked",
      "AI gateway hostname resolved to no IP addresses",
    );
  }

  // Every resolved address MUST pass policy so dual-stack / round-robin DNS
  // cannot smuggle a private or metadata IP alongside a public one.
  const pinnedAddresses: PinnedAddress[] = [];
  const seen = new Set<string>();
  for (const entry of resolved) {
    const classification = classifyIpAddress(entry.address);
    if (classification === "link_local") {
      throw new LlmGatewayError(
        "egress_blocked",
        "AI gateway hostname resolved to a blocked link-local or metadata IP",
      );
    }
    if (classification === "private_or_loopback" && !isAllowlisted) {
      throw new LlmGatewayError(
        "egress_blocked",
        "AI gateway hostname resolved to a blocked loopback or private IP",
      );
    }
    if (!seen.has(entry.address)) {
      seen.add(entry.address);
      const family: 4 | 6 =
        entry.family === 6 || isIP(entry.address) === 6 ? 6 : 4;
      pinnedAddresses.push({ address: entry.address, family });
    }
  }

  return {
    url: parsed,
    pinnedAddresses,
  };
}

function awaitWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  if (signal.aborted) {
    return Promise.reject(
      new LlmGatewayError("timeout", "AI gateway request timed out", {
        cause: signal.reason,
      }),
    );
  }
  return new Promise<T>((resolvePromise, rejectPromise) => {
    const onAbort = () => {
      rejectPromise(
        new LlmGatewayError("timeout", "AI gateway request timed out", {
          cause: signal.reason,
        }),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolvePromise(value);
      },
      (err) => {
        signal.removeEventListener("abort", onAbort);
        rejectPromise(err);
      },
    );
  });
}

async function readResponseTextBounded(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new LlmGatewayError(
        "bad_response",
        `AI gateway response exceeded ${maxBytes} byte limit`,
      );
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new LlmGatewayError(
            "bad_response",
            `AI gateway response exceeded ${maxBytes} byte limit`,
          );
        }
        chunks.push(value);
      }
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

interface RawHttpResult {
  readonly status: number;
  readonly headers: Map<string, string>;
  readonly bodyText: string;
}

function sendPinnedJson(input: {
  readonly url: URL;
  readonly pinnedAddresses: readonly PinnedAddress[];
  readonly headers: Record<string, string>;
  readonly method?: "GET";
  readonly body: string;
  readonly signal: AbortSignal;
  readonly maxResponseBytes: number;
}): Promise<RawHttpResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const isHttps = input.url.protocol === "https:";
    const mod = isHttps ? https : http;
    const bodyBuf = Buffer.from(input.body, "utf8");
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      input.signal.removeEventListener("abort", onAbort);
      fn();
    };

    const requestOptions: http.RequestOptions & { autoSelectFamily?: boolean } =
      {
        protocol: input.url.protocol,
        hostname: input.url.hostname,
        port: input.url.port
          ? Number(input.url.port)
          : isHttps
            ? 443
            : 80,
        path: `${input.url.pathname}${input.url.search}`,
        method: input.method ?? "POST",
        headers: {
          ...input.headers,
          "content-length": String(bodyBuf.byteLength),
        },
        // Enable Happy Eyeballs fallback across all pre-validated DNS addresses
        // without re-querying DNS.
        autoSelectFamily: true,
        // Pin DNS resolution strictly to the pre-validated IP set to prevent DNS rebinding.
        lookup: ((_hostname: string, optsOrCb: unknown, maybeCb?: unknown) => {
          const cb = (
            typeof optsOrCb === "function" ? optsOrCb : maybeCb
          ) as (
            err: NodeJS.ErrnoException | null,
            address: string | ReadonlyArray<{ address: string; family: number }>,
            family?: number,
          ) => void;
          const opts =
            typeof optsOrCb === "object" && optsOrCb !== null
              ? (optsOrCb as { all?: boolean; family?: number })
              : undefined;
          if (opts?.all) {
            const list =
              opts.family === 4 || opts.family === 6
                ? input.pinnedAddresses.filter((a) => a.family === opts.family)
                : input.pinnedAddresses;
            cb(
              null,
              (list.length > 0 ? list : input.pinnedAddresses).map((a) => ({
                address: a.address,
                family: a.family,
              })),
            );
          } else {
            const matched =
              opts?.family === 4 || opts?.family === 6
                ? (input.pinnedAddresses.find((a) => a.family === opts.family) ??
                  input.pinnedAddresses[0]!)
                : input.pinnedAddresses[0]!;
            cb(null, matched.address, matched.family);
          }
        }) as http.RequestOptions["lookup"],
      };
    const req = mod.request(requestOptions, (res) => {
        const status = res.statusCode ?? 0;
        const headerMap = new Map<string, string>();
        for (const [k, v] of Object.entries(res.headers)) {
          if (typeof v === "string") {
            headerMap.set(k.toLowerCase(), v);
          } else if (Array.isArray(v) && v.length > 0) {
            headerMap.set(k.toLowerCase(), v.join(", "));
          }
        }
        // Immediately destroy non-2xx responses so hostile gateways cannot keep
        // sockets open or stream unbounded error bodies past the request timeout.
        if (status < 200 || status >= 300) {
          res.destroy();
          req.destroy();
          finish(() =>
            resolvePromise({ status, headers: headerMap, bodyText: "" }),
          );
          return;
        }
        const chunks: Buffer[] = [];
        let totalBytes = 0;
        res.on("data", (chunk: Buffer) => {
          totalBytes += chunk.byteLength;
          if (totalBytes > input.maxResponseBytes) {
            req.destroy();
            res.destroy();
            finish(() =>
              rejectPromise(
                new LlmGatewayError(
                  "bad_response",
                  `AI gateway response exceeded ${input.maxResponseBytes} byte limit`,
                ),
              ),
            );
            return;
          }
          chunks.push(chunk);
        });
        res.on("end", () => {
          finish(() =>
            resolvePromise({
              status,
              headers: headerMap,
              bodyText: Buffer.concat(chunks, totalBytes).toString("utf8"),
            }),
          );
        });
        res.on("error", (err) => {
          finish(() => rejectPromise(err));
        });
      },
    );

    const onAbort = () => {
      req.destroy(new Error("AI gateway request timed out"));
    };
    if (input.signal.aborted) {
      onAbort();
      return;
    }
    input.signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      finish(() => rejectPromise(err));
    });
    req.end(bodyBuf);
  });
}

function toNonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return 0;
  }
  return Math.trunc(value);
}

function parseCostMicrosHeader(raw: string | null | undefined): number {
  if (!raw) {
    return 0;
  }
  const usd = Number(raw.trim());
  if (!Number.isFinite(usd) || usd < 0) {
    return 0;
  }
  return Math.round(usd * 1_000_000);
}

export interface OpenAiCompatibleClientOptions extends AiEgressPolicy {
  readonly fetch?: typeof fetch;
  /** Optional DNS lookup override (for unit testing DNS rebinding & egress rules). */
  readonly lookup?: DnsLookupFn;
}

const defaultLookup: DnsLookupFn = async (hostname) =>
  dnsLookup(hostname, { all: true, verbatim: true });

/**
 * Single OpenAI-compatible HTTP client supporting both LiteLLM Gateway and
 * local OpenAI-compatible servers (vLLM / Ollama / llama.cpp).
 * Always executes outside DB transactions, with egress IP validation,
 * DNS-rebinding pinning, redirect prohibition, and bounded response reading.
 */
export function createOpenAiCompatibleLlmClient(
  options: OpenAiCompatibleClientOptions = {},
): LlmGatewayPort {
  const customFetch = options.fetch;
  const lookupFn = options.lookup ?? defaultLookup;
  const parsedAllowed = (options.allowedHosts ?? [])
    .map(parseAllowedHostEntry)
    .filter((entry): entry is ParsedAllowedHost => entry !== null);
  const strictAllowlist = options.strictAllowlist === true;
  const maxResponseBytes =
    typeof options.maxResponseBytes === "number" &&
    Number.isFinite(options.maxResponseBytes) &&
    options.maxResponseBytes > 0
      ? Math.trunc(options.maxResponseBytes)
      : DEFAULT_MAX_AI_RESPONSE_BYTES;

  return {
    allowsCloudHost(provider) {
      return (
        !strictAllowlist ||
        matchesAllowedHosts(
          new URL(cloudRoot(provider)),
          parsedAllowed,
        )
      );
    },
    async listCloudModels(provider, key) {
      const endpoint = cloudRoot(provider) + "/v1/models";
      const signal = AbortSignal.timeout(10000);
      const resolved = await awaitWithAbort(
        resolveAndValidateEndpoint(endpoint, parsedAllowed, strictAllowlist, lookupFn),
        signal,
      );
      const headers = { authorization: "Bearer " + key, accept: "application/json" };
      let status: number;
      let text: string;
      if (customFetch) {
        const response = await customFetch(endpoint, { method: "GET", redirect: "error", headers, signal });
        status = response.status;
        if (!response.ok) void response.body?.cancel().catch(() => undefined);
        text = response.ok ? await readResponseTextBounded(response, maxResponseBytes) : "";
      } else {
        const result = await sendPinnedJson({
          url: resolved.url,
          pinnedAddresses: resolved.pinnedAddresses,
          method: "GET",
          headers,
          body: "",
          signal,
          maxResponseBytes,
        });
        status = result.status;
        text = result.bodyText;
      }
      if (status === 401 || status === 403) throw new LlmGatewayError("auth_failed", "Model list denied");
      if (status === 429) throw new LlmGatewayError("rate_limited", "Model list rate limited");
      if (status !== 200) throw new LlmGatewayError("bad_response", "Model list unavailable");
      const data: unknown = JSON.parse(text)?.data;
      if (!Array.isArray(data)) throw new LlmGatewayError("bad_response", "Invalid model list");
      return [
        ...new Set<string>(
          data
            .map((item) => item?.id)
            .filter((id) => typeof id === "string" && id.length > 0 && id.length <= 256),
        ),
      ];
    },

    async validateBaseUrl(baseUrl: string): Promise<void> {
      const endpoint = resolveChatCompletionsUrl(baseUrl);
      await resolveAndValidateEndpoint(
        endpoint,
        parsedAllowed,
        strictAllowlist,
        lookupFn,
      );
    },

    async completeChat(
      request: LlmChatCompletionRequest,
    ): Promise<LlmChatCompletionResult> {
      const responses = request.cloudProvider === "openai";
      const endpoint = request.cloudProvider ? cloudEndpoint(request.cloudProvider) : resolveChatCompletionsUrl(request.baseUrl);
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

      if (request.cloudProvider === "opencode_go") {
        // Go groups calls by conversation. Never send the underlying Prood identifiers.
        headers["x-opencode-session"] = "ses_" + createHash("sha256")
          .update(request.userTag ?? randomUUID()).digest("hex").slice(0, 32);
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
      if (request.cloudProvider) {
        delete payload.user;
        delete payload.temperature;
        delete payload.max_tokens;
        if (responses) {
          delete payload.messages;
          delete payload.response_format;
          Object.assign(payload, {input: request.messages, store:false, service_tier:"default",
            max_output_tokens:request.maxTokens ?? 1024,
            ...(request.responseFormatJson && {text:{format:{type:"json_object"}}})});
        } else {
          if (request.model.startsWith("deepseek-")) payload.thinking = {type:"disabled"};
          payload.max_tokens = request.maxTokens ?? 1024;
        }
      }
      const payloadJson = JSON.stringify(payload);

      let status: number;
      let costHeader: string | null = null;
      let bodyText: string;
      let body: unknown;
      try {
        const resolved = await awaitWithAbort(
          resolveAndValidateEndpoint(
            endpoint,
            parsedAllowed,
            strictAllowlist,
            lookupFn,
          ),
          controller.signal,
        );

        if (customFetch) {
          let response: Response;
          try {
            response = await customFetch(endpoint, {
              method: "POST",
              headers,
              body: payloadJson,
              signal: controller.signal,
              redirect: "error",
            });
          } catch (error) {
            if (controller.signal.aborted) {
              throw new LlmGatewayError(
                "timeout",
                "AI gateway request timed out",
                { cause: error },
              );
            }
            if (
              error instanceof TypeError &&
              /redirect/i.test(error.message)
            ) {
              throw new LlmGatewayError(
                "egress_blocked",
                "AI gateway redirects are forbidden",
                { cause: error },
              );
            }
            throw new LlmGatewayError(
              "provider_unavailable",
              "AI gateway network request failed",
              { cause: error },
            );
          }

          status = response.status;
          costHeader = response.headers.get("x-litellm-response-cost");
          if (status >= 300 && status < 400) {
            void response.body?.cancel().catch(() => undefined);
            throw new LlmGatewayError(
              "egress_blocked",
              `AI gateway redirects are forbidden (HTTP ${status})`,
              { httpStatus: status },
            );
          }
          if (!response.ok) {
            void response.body?.cancel().catch(() => undefined);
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
            bodyText = await readResponseTextBounded(
              response,
              maxResponseBytes,
            );
          } catch (error) {
            if (error instanceof LlmGatewayError) {
              throw error;
            }
            if (controller.signal.aborted) {
              throw new LlmGatewayError(
                "timeout",
                "AI gateway response body timed out",
                { cause: error },
              );
            }
            throw new LlmGatewayError(
              "bad_response",
              "AI gateway response body could not be read",
              { cause: error },
            );
          }
        } else {
          let rawResult: RawHttpResult;
          try {
            rawResult = await sendPinnedJson({
              url: resolved.url,
              pinnedAddresses: resolved.pinnedAddresses,
              headers,
              body: payloadJson,
              signal: controller.signal,
              maxResponseBytes,
            });
          } catch (error) {
            if (error instanceof LlmGatewayError) {
              throw error;
            }
            if (controller.signal.aborted) {
              throw new LlmGatewayError(
                "timeout",
                "AI gateway request timed out",
                { cause: error },
              );
            }
            throw new LlmGatewayError(
              "provider_unavailable",
              "AI gateway network request failed",
              { cause: error },
            );
          }

          status = rawResult.status;
          costHeader = rawResult.headers.get("x-litellm-response-cost") ?? null;
          if (status >= 300 && status < 400) {
            throw new LlmGatewayError(
              "egress_blocked",
              `AI gateway redirects are forbidden (HTTP ${status})`,
              { httpStatus: status },
            );
          }
          if (status < 200 || status >= 300) {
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
          bodyText = rawResult.bodyText;
        }

        try {
          body = JSON.parse(bodyText);
        } catch (error) {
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

      if (request.cloudProvider) {
        const data = body as {
          service_tier?: string;
          status?: string;
          usage?: { input_tokens: number; output_tokens: number };
          output?: Array<{ type: string; content?: Array<{ type: string; text: string }> }>;
        };
        if (responses) {
          rec.usage = {
            prompt_tokens: data.usage?.input_tokens,
            completion_tokens: data.usage?.output_tokens,
            total_tokens: rec.usage?.total_tokens,
          };
          rec.choices = [
            {
              message: {
                content: data.output
                  ?.find((x) => x.type === "message")
                  ?.content?.find((x) => x.type === "output_text")?.text,
              },
            },
          ];
        }
        const dated =
          responses &&
          typeof rec.model === "string" &&
          rec.model.startsWith(request.model) &&
          /^-\d{4}-\d{2}-\d{2}$/.test(rec.model.slice(request.model.length));
        if (
          (rec.model !== request.model && !dated) ||
          (responses &&
            (data.status !== "completed" ||
              (data.service_tier != null && data.service_tier !== "default"))) ||
          ![rec.usage?.prompt_tokens, rec.usage?.completion_tokens].every(
            (n) => Number.isSafeInteger(n) && Number(n) > 0,
          )
        )
          throw new LlmGatewayError("bad_response", "Unexpected cloud model or usage");
      }
      const promptTokens = toNonNegativeInt(rec.usage?.prompt_tokens);
      const completionTokens = toNonNegativeInt(rec.usage?.completion_tokens);
      const totalTokens = Math.max(
        toNonNegativeInt(rec.usage?.total_tokens),
        promptTokens + completionTokens,
      );
      if (request.cloudProvider && rec.usage?.total_tokens !== promptTokens + completionTokens)
        throw new LlmGatewayError("bad_response", "Inconsistent cloud usage");
      const estimatedCostMicros = request.cloudProvider
        ? cloudCostMicros(request.cloudProvider, promptTokens, completionTokens, request.model)
        : parseCostMicrosHeader(costHeader);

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

const SECRET_ENVELOPE_PREFIX_V1 = "v1:";
const SECRET_ENVELOPE_PREFIX_V2 = "v2:";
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
    async encrypt(plaintext: string, aad?: string): Promise<string> {
      const key = await getKey();
      const iv = new Uint8Array(AES_GCM_IV_BYTES);
      globalThis.crypto.getRandomValues(iv);
      const encoded = new TextEncoder().encode(plaintext);
      const hasAad = typeof aad === "string" && aad.length > 0;
      const algorithm: AesGcmParams = hasAad
        ? {
            name: "AES-GCM",
            iv: toArrayBuffer(iv),
            additionalData: toArrayBuffer(new TextEncoder().encode(aad)),
          }
        : { name: "AES-GCM", iv: toArrayBuffer(iv) };
      const cipherBuf = await getSubtle().encrypt(
        algorithm,
        key,
        toArrayBuffer(encoded),
      );
      const prefix = hasAad
        ? SECRET_ENVELOPE_PREFIX_V2
        : SECRET_ENVELOPE_PREFIX_V1;
      return `${prefix}${bytesToBase64(iv)}:${bytesToBase64(new Uint8Array(cipherBuf))}`;
    },

    async decrypt(envelope: string, aad?: string): Promise<string> {
      let version: "v1" | "v2";
      let rest: string;
      if (envelope.startsWith(SECRET_ENVELOPE_PREFIX_V2)) {
        version = "v2";
        rest = envelope.slice(SECRET_ENVELOPE_PREFIX_V2.length);
      } else if (envelope.startsWith(SECRET_ENVELOPE_PREFIX_V1)) {
        version = "v1";
        rest = envelope.slice(SECRET_ENVELOPE_PREFIX_V1.length);
      } else {
        throw new Error("Unsupported encrypted AI secret format");
      }
      if (version === "v2" && (typeof aad !== "string" || aad.length === 0)) {
        throw new Error("Missing AAD for v2 encrypted AI secret");
      }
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
      const algorithm: AesGcmParams =
        version === "v2"
          ? {
              name: "AES-GCM",
              iv: toArrayBuffer(iv),
              additionalData: toArrayBuffer(new TextEncoder().encode(aad!)),
            }
          : { name: "AES-GCM", iv: toArrayBuffer(iv) };
      const plainBuf = await getSubtle().decrypt(
        algorithm,
        key,
        toArrayBuffer(ciphertext),
      );
      return new TextDecoder().decode(plainBuf);
    },
  };
}

/**
 * Resolves the AI secret cipher from `PROOD_AI_ENCRYPTION_KEY`.
 * Outside explicit development and test modes, saving/decrypting API keys requires an explicit
 * `PROOD_AI_ENCRYPTION_KEY` (>= 32 chars). In those local modes, falls back to
 * `fallbackSecret` (e.g. dev `PROOD_AUTH_SECRET`) with a dedicated HKDF domain
 * and emits a warning unless running under a test environment.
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
  if (!isDevelopmentOrTest(env.NODE_ENV)) {
    return undefined;
  }
  if (fallbackSecret && fallbackSecret.trim().length >= 16) {
    if (env.NODE_ENV === "development") {
      console.warn(
        "[prood:ai] PROOD_AI_ENCRYPTION_KEY is not configured; falling back to development secret derivation. Set PROOD_AI_ENCRYPTION_KEY (>= 32 chars) in staging/production.",
      );
    }
    return createAiSecretCipher(`dev-ai-key:${fallbackSecret}`);
  }
  return undefined;
}
