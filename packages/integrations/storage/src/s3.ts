import { createHash, createHmac } from "node:crypto";
import type {
  AttachmentStoragePort,
  StorageReadResult,
  StoredObjectInfo,
} from "@prood/application";
import { assertSafeStorageKey } from "./local.js";

export type S3Fetch = (
  input: string,
  init: RequestInit,
) => Promise<Response>;

export interface S3AttachmentStorageOptions {
  endpoint: string;
  region: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
  forcePathStyle?: boolean;
  timeoutMs?: number;
  fetch?: S3Fetch;
  now?: () => Date;
}

const DEFAULT_S3_TIMEOUT_MS = 30_000;
const EMPTY_SHA256 =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

function sha256Hex(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hmacSha256(key: string | Buffer, data: string): Buffer {
  return createHmac("sha256", key).update(data, "utf8").digest();
}

function encodeRfc3986(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

function encodeCanonicalPath(pathname: string): string {
  return pathname
    .split("/")
    .map((segment) => encodeRfc3986(decodeURIComponent(segment)))
    .join("/");
}

function formatAmzDate(date: Date): { amzDate: string; dateStamp: string } {
  const iso = date.toISOString();
  const dateStamp = iso.slice(0, 10).replace(/-/g, "");
  const timeStamp = iso.slice(11, 19).replace(/:/g, "");
  return {
    amzDate: `${dateStamp}T${timeStamp}Z`,
    dateStamp,
  };
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, "&");
}

function extractXmlTag(block: string, tagName: string): string | null {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)</${tagName}>`).exec(block);
  return match?.[1] !== undefined ? decodeXmlEntities(match[1].trim()) : null;
}

export function parseListObjectsV2Xml(xml: string): {
  objects: StoredObjectInfo[];
  isTruncated: boolean;
  nextContinuationToken: string | null;
} {
  const objects: StoredObjectInfo[] = [];
  const contentsRegex = /<Contents>([\s\S]*?)<\/Contents>/g;
  let match: RegExpExecArray | null;
  while ((match = contentsRegex.exec(xml)) !== null) {
    const block = match[1] ?? "";
    const key = extractXmlTag(block, "Key");
    if (!key) {
      continue;
    }
    const sizeRaw = extractXmlTag(block, "Size");
    const lastModifiedRaw = extractXmlTag(block, "LastModified");
    const sizeBytes = sizeRaw ? Number(sizeRaw) : 0;
    const parsedTime = lastModifiedRaw ? Date.parse(lastModifiedRaw) : NaN;
    objects.push({
      storageKey: key,
      sizeBytes: Number.isFinite(sizeBytes) && sizeBytes >= 0 ? sizeBytes : 0,
      lastModified: Number.isFinite(parsedTime) ? new Date(parsedTime) : new Date(0),
    });
  }
  const truncatedRaw = extractXmlTag(xml, "IsTruncated");
  const isTruncated = truncatedRaw?.toLowerCase() === "true";
  const nextContinuationToken = extractXmlTag(xml, "NextContinuationToken");
  return { objects, isTruncated, nextContinuationToken };
}

/**
 * Zero-dependency S3-compatible attachment storage adapter using AWS Signature
 * Version 4 over Node.js native fetch. Supports MinIO, Cloudflare R2, Garage,
 * Ceph RGW, and AWS S3 in both path-style and virtual-hosted-style modes.
 */
export function createS3AttachmentStorage(
  options: S3AttachmentStorageOptions,
): AttachmentStoragePort {
  const endpointUrl = new URL(options.endpoint);
  if (endpointUrl.protocol !== "http:" && endpointUrl.protocol !== "https:") {
    throw new RangeError("S3 endpoint must use http:// or https://");
  }
  const bucket = options.bucket.trim();
  const region = options.region.trim() || "us-east-1";
  const accessKeyId = options.accessKeyId;
  const secretAccessKey = options.secretAccessKey;
  if (!bucket || !accessKeyId || !secretAccessKey) {
    throw new RangeError("S3 storage requires bucket, accessKeyId, and secretAccessKey");
  }
  const forcePathStyle = options.forcePathStyle ?? true;
  const timeoutMs = options.timeoutMs ?? DEFAULT_S3_TIMEOUT_MS;
  const fetchImpl: S3Fetch = options.fetch ?? globalThis.fetch;
  const now = options.now ?? (() => new Date());

  function buildRequestUrl(
    key: string | null,
    query?: Record<string, string>,
  ): URL {
    const url = new URL(endpointUrl.toString());
    const basePath = url.pathname.replace(/\/+$/, "");
    const encodedKey = key
      ? key
          .split("/")
          .map((seg) => encodeRfc3986(seg))
          .join("/")
      : "";

    if (forcePathStyle) {
      url.pathname = encodedKey
        ? `${basePath}/${encodeRfc3986(bucket)}/${encodedKey}`
        : `${basePath}/${encodeRfc3986(bucket)}`;
    } else {
      url.hostname = `${bucket}.${url.hostname}`;
      url.pathname = encodedKey ? `${basePath}/${encodedKey}` : `${basePath || "/"}`;
    }

    if (query) {
      const sortedKeys = Object.keys(query).sort();
      for (const k of sortedKeys) {
        url.searchParams.set(k, query[k]!);
      }
    }
    return url;
  }

  function signHeaders(input: {
    method: string;
    url: URL;
    payloadHash: string;
    extraHeaders?: Record<string, string>;
  }): Record<string, string> {
    const { amzDate, dateStamp } = formatAmzDate(now());
    const headers: Record<string, string> = {
      host: input.url.host,
      "x-amz-content-sha256": input.payloadHash,
      "x-amz-date": amzDate,
    };
    if (input.extraHeaders) {
      for (const [k, v] of Object.entries(input.extraHeaders)) {
        headers[k.toLowerCase()] = v.trim();
      }
    }

    const sortedHeaderNames = Object.keys(headers).sort();
    const canonicalHeaders = sortedHeaderNames
      .map((name) => `${name}:${headers[name]}\n`)
      .join("");
    const signedHeaders = sortedHeaderNames.join(";");

    const queryPairs: Array<[string, string]> = [];
    input.url.searchParams.forEach((value, key) => {
      queryPairs.push([encodeRfc3986(key), encodeRfc3986(value)]);
    });
    queryPairs.sort((a, b) =>
      a[0] === b[0] ? a[1].localeCompare(b[1]) : a[0].localeCompare(b[0]),
    );
    const canonicalQuery = queryPairs.map(([k, v]) => `${k}=${v}`).join("&");
    const canonicalUri = encodeCanonicalPath(input.url.pathname || "/");

    const canonicalRequest = [
      input.method.toUpperCase(),
      canonicalUri,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      input.payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      "AWS4-HMAC-SHA256",
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join("\n");

    const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmacSha256(kDate, region);
    const kService = hmacSha256(kRegion, "s3");
    const kSigning = hmacSha256(kService, "aws4_request");
    const signature = createHmac("sha256", kSigning)
      .update(stringToSign, "utf8")
      .digest("hex");

    const out: Record<string, string> = {
      "x-amz-content-sha256": input.payloadHash,
      "x-amz-date": amzDate,
      Authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    };
    if (input.extraHeaders) {
      for (const [k, v] of Object.entries(input.extraHeaders)) {
        out[k] = v;
      }
    }
    return out;
  }

  async function executeSignedFetch(
    input: {
      method: string;
      key: string | null;
      query?: Record<string, string>;
      body?: Uint8Array;
      contentType?: string;
    },
    signal: AbortSignal,
  ): Promise<Response> {
    const url = buildRequestUrl(input.key, input.query);
    const payloadHash = input.body ? sha256Hex(input.body) : EMPTY_SHA256;
    const extraHeaders = input.contentType
      ? { "content-type": input.contentType }
      : undefined;
    const headers = signHeaders({
      method: input.method,
      url,
      payloadHash,
      extraHeaders,
    });
    const requestBody = input.body
      ? (() => {
          const copy = new Uint8Array(input.body.byteLength);
          copy.set(input.body);
          return copy.buffer;
        })()
      : undefined;
    return fetchImpl(url.toString(), {
      method: input.method,
      headers,
      ...(requestBody !== undefined ? { body: requestBody } : {}),
      signal,
      redirect: "error",
    });
  }

  /**
   * Keeps the AbortController timeout armed until `handler` finishes consuming
   * or canceling the response body (preventing stalled bodies from hanging).
   */
  async function withSignedRequest<T>(
    input: {
      method: string;
      key: string | null;
      query?: Record<string, string>;
      body?: Uint8Array;
      contentType?: string;
    },
    handler: (response: Response) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await executeSignedFetch(input, controller.signal);
      return await handler(response);
    } finally {
      clearTimeout(timer);
    }
  }

  return {
    backend: "s3",

    async put(
      key: string,
      body: Uint8Array,
      putOptions?: { contentType?: string },
    ): Promise<void> {
      const safeKey = assertSafeStorageKey(key);
      await withSignedRequest(
        {
          method: "PUT",
          key: safeKey,
          body,
          contentType: putOptions?.contentType ?? "application/octet-stream",
        },
        async (res) => {
          await res.arrayBuffer().catch(() => undefined);
          if (!res.ok) {
            throw new Error(`S3 PUT failed with HTTP ${res.status}`);
          }
        },
      );
    },

    async get(key: string): Promise<StorageReadResult | null> {
      const safeKey = assertSafeStorageKey(key);
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      let keepTimerCleared = false;
      try {
        const res = await executeSignedFetch(
          {
            method: "GET",
            key: safeKey,
          },
          controller.signal,
        );
        if (res.status === 404) {
          await res.arrayBuffer().catch(() => undefined);
          return null;
        }
        if (!res.ok) {
          await res.arrayBuffer().catch(() => undefined);
          throw new Error(`S3 GET failed with HTTP ${res.status}`);
        }
        const contentLengthHeader = res.headers.get("content-length");
        const parsedLength = contentLengthHeader ? Number(contentLengthHeader) : NaN;
        const sizeBytes =
          Number.isFinite(parsedLength) && parsedLength >= 0
            ? parsedLength
            : undefined;
        if (res.body) {
          clearTimeout(timer);
          keepTimerCleared = true;
          return {
            body: res.body as ReadableStream<Uint8Array>,
            ...(sizeBytes !== undefined ? { sizeBytes } : {}),
          };
        }
        const bytes = new Uint8Array(await res.arrayBuffer());
        return {
          body: bytes,
          sizeBytes: bytes.byteLength,
        };
      } finally {
        if (!keepTimerCleared) {
          clearTimeout(timer);
        }
      }
    },

    async delete(key: string): Promise<boolean> {
      const safeKey = assertSafeStorageKey(key);
      return withSignedRequest(
        {
          method: "DELETE",
          key: safeKey,
        },
        async (res) => {
          await res.arrayBuffer().catch(() => undefined);
          if (res.status === 404) {
            return false;
          }
          if (!res.ok) {
            throw new Error(`S3 DELETE failed with HTTP ${res.status}`);
          }
          return true;
        },
      );
    },

    async *list(prefix: string): AsyncIterable<StoredObjectInfo> {
      let continuationToken: string | null = null;
      for (;;) {
        const query: Record<string, string> = {
          "list-type": "2",
          ...(prefix ? { prefix } : {}),
          ...(continuationToken ? { "continuation-token": continuationToken } : {}),
        };
        const page = await withSignedRequest(
          {
            method: "GET",
            key: null,
            query,
          },
          async (res) => {
            const xml = await res.text();
            if (!res.ok) {
              throw new Error(`S3 ListObjectsV2 failed with HTTP ${res.status}`);
            }
            return parseListObjectsV2Xml(xml);
          },
        );
        for (const obj of page.objects) {
          yield obj;
        }
        if (!page.isTruncated || !page.nextContinuationToken) {
          break;
        }
        continuationToken = page.nextContinuationToken;
      }
    },
  };
}
