import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  buildAttachmentProxyPath,
  buildAttachmentStorageKey,
  buildContentDispositionHeader,
  inspectAttachmentBytes,
  parseAttachmentProxyPath,
  sanitizeAttachmentFilename,
  type AttachmentId,
  type WorkspaceId,
} from "@prood/domain";
import {
  createLocalFsAttachmentStorage,
  createS3AttachmentStorage,
  parseListObjectsV2Xml,
  resolveAttachmentLimitsFromEnv,
  resolveAttachmentStorageEnvConfig,
} from "@prood/integration-storage";
import { mapOutboxEventToRetraced } from "@prood/integration-retraced";
import type { OutboxEventRecord } from "@prood/application";

// Minimal valid 1x1 transparent PNG
const VALID_PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000000020001e221bc330000000049454e44ae426082",
  "hex",
);
const VALID_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_GIF = new TextEncoder().encode("GIF89a\x01\x00\x01\x00");
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00,
  0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20,
]);
const VALID_AVIF = new Uint8Array([
  0x00, 0x00, 0x00, 0x1c, 0x66, 0x74, 0x79, 0x70,
  0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00,
  0x6d, 0x69, 0x66, 0x31, 0x61, 0x76, 0x69, 0x66,
]);
const VALID_PDF = new TextEncoder().encode("%PDF-1.7\n1 0 obj\n<<>>\nendobj\n");
const VALID_ZIP = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00, 0x00, 0x00]);

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

async function readStreamToBuffer(
  body: Uint8Array | ReadableStream<Uint8Array>,
): Promise<Buffer> {
  if (body instanceof Uint8Array) {
    return Buffer.from(body);
  }
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (value) chunks.push(value);
  }
  return Buffer.concat(chunks);
}

describe("PR 17 attachment domain inspection & helpers", () => {
  it("accepts verified raster images and safe documents by magic bytes", () => {
    const png = inspectAttachmentBytes(VALID_PNG, {
      filename: "diagram.png",
      declaredMime: "image/png",
    });
    expect(png).toEqual({
      ok: true,
      filename: "diagram.png",
      verifiedMime: "image/png",
      isInlineImage: true,
    });

    const jpeg = inspectAttachmentBytes(VALID_JPEG, {
      filename: "photo.jpg",
      declaredMime: "image/jpeg",
    });
    expect(jpeg.ok && jpeg.verifiedMime === "image/jpeg" && jpeg.isInlineImage).toBe(true);

    const gif = inspectAttachmentBytes(VALID_GIF, {
      filename: "anim.gif",
      declaredMime: "image/gif",
    });
    expect(gif.ok && gif.verifiedMime === "image/gif" && gif.isInlineImage).toBe(true);

    const webp = inspectAttachmentBytes(VALID_WEBP, {
      filename: "hero.webp",
      declaredMime: "image/webp",
    });
    expect(webp.ok && webp.verifiedMime === "image/webp" && webp.isInlineImage).toBe(true);

    const avif = inspectAttachmentBytes(VALID_AVIF, {
      filename: "next.avif",
      declaredMime: "image/avif",
    });
    expect(avif.ok && avif.verifiedMime === "image/avif" && avif.isInlineImage).toBe(true);

    const pdf = inspectAttachmentBytes(VALID_PDF, {
      filename: "spec.pdf",
      declaredMime: "application/pdf",
    });
    expect(pdf).toEqual({
      ok: true,
      filename: "spec.pdf",
      verifiedMime: "application/pdf",
      isInlineImage: false,
    });

    const docx = inspectAttachmentBytes(VALID_ZIP, {
      filename: "report.docx",
      declaredMime: "application/zip",
    });
    expect(docx).toEqual({
      ok: true,
      filename: "report.docx",
      verifiedMime:
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      isInlineImage: false,
    });

    const plain = inspectAttachmentBytes(new TextEncoder().encode("hello world\n"), {
      filename: "notes.txt",
      declaredMime: "text/plain; charset=utf-8",
    });
    expect(plain).toEqual({
      ok: true,
      filename: "notes.txt",
      verifiedMime: "text/plain",
      isInlineImage: false,
    });

    const json = inspectAttachmentBytes(new TextEncoder().encode('{"ok":true}'), {
      filename: "data.json",
      declaredMime: "application/json",
    });
    expect(json).toEqual({
      ok: true,
      filename: "data.json",
      verifiedMime: "application/json",
      isInlineImage: false,
    });
  });

  it("rejects HTML, SVG, XML, JS, and masqueraded active payloads fail-closed", () => {
    const svgAsPng = inspectAttachmentBytes(
      new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'),
      { filename: "evil.png", declaredMime: "image/png" },
    );
    expect(svgAsPng).toEqual({
      ok: false,
      reasonCode: "FORBIDDEN_ACTIVE_CONTENT",
    });

    const htmlAsPng = inspectAttachmentBytes(
      new TextEncoder().encode("  <!DOCTYPE html><html><script>alert(1)</script></html>"),
      { filename: "fake.png", declaredMime: "image/png" },
    );
    expect(htmlAsPng).toEqual({
      ok: false,
      reasonCode: "FORBIDDEN_ACTIVE_CONTENT",
    });

    const scriptInTxt = inspectAttachmentBytes(
      new TextEncoder().encode("prefix <script>alert(1)</script>"),
      { filename: "readme.txt", declaredMime: "text/plain" },
    );
    expect(scriptInTxt).toEqual({
      ok: false,
      reasonCode: "FORBIDDEN_ACTIVE_CONTENT",
    });

    const svgByExt = inspectAttachmentBytes(new TextEncoder().encode("plain text"), {
      filename: "icon.svg",
      declaredMime: "text/plain",
    });
    expect(svgByExt).toEqual({
      ok: false,
      reasonCode: "FORBIDDEN_ACTIVE_CONTENT",
    });

    const htmlByMime = inspectAttachmentBytes(VALID_PNG, {
      filename: "photo.png",
      declaredMime: "text/html",
    });
    expect(htmlByMime).toEqual({
      ok: false,
      reasonCode: "FORBIDDEN_ACTIVE_CONTENT",
    });

    const textClaimingPng = inspectAttachmentBytes(
      new TextEncoder().encode("not actually a png"),
      { filename: "fake.png", declaredMime: "image/png" },
    );
    expect(textClaimingPng).toEqual({
      ok: false,
      reasonCode: "MIME_MISMATCH",
    });

    const badJson = inspectAttachmentBytes(new TextEncoder().encode("{broken"), {
      filename: "bad.json",
      declaredMime: "application/json",
    });
    expect(badJson).toEqual({
      ok: false,
      reasonCode: "MIME_MISMATCH",
    });

    const empty = inspectAttachmentBytes(new Uint8Array(0), {
      filename: "empty.txt",
      declaredMime: "text/plain",
    });
    expect(empty).toEqual({ ok: false, reasonCode: "EMPTY_ATTACHMENT" });
  });

  it("sanitizes filenames, builds safe Content-Disposition, and validates proxy paths strictly", () => {
    expect(sanitizeAttachmentFilename("../../etc/passwd\r\n")).toBe("passwd");
    expect(sanitizeAttachmentFilename("   ")).toBe("attachment");

    const header = buildContentDispositionHeader('仕様書 "v1".png');
    expect(header.startsWith('attachment; filename="')).toBe(true);
    expect(header).toContain("filename*=UTF-8''");
    expect(header).not.toMatch(/[\r\n]/);

    // Surrogate pair crossing the 200 code-unit boundary and lone surrogates must never break encodeURIComponent.
    const emojiBoundaryName = `${"a".repeat(199)}😀.txt`;
    const truncated = sanitizeAttachmentFilename(emojiBoundaryName);
    expect(Array.from(truncated)).toHaveLength(200);
    expect(truncated.endsWith("😀")).toBe(true);
    expect(() => buildContentDispositionHeader(truncated)).not.toThrow();
    expect(() => buildContentDispositionHeader(`bad\uD800pair\uDC00.txt`)).not.toThrow();

    const attId = "att_01j9z8y7x6w5v4t3s2r1q0p9n8" as AttachmentId;
    const path = buildAttachmentProxyPath(attId);
    expect(path).toBe(`/api/v1/attachments/${attId}`);
    expect(parseAttachmentProxyPath(path)).toBe(attId);
    expect(parseAttachmentProxyPath(`${path}?foo=1`)).toBeNull();
    expect(parseAttachmentProxyPath(`https://evil.example${path}`)).toBeNull();
    expect(parseAttachmentProxyPath("data:image/png;base64,AAAA")).toBeNull();
    expect(parseAttachmentProxyPath("/api/v1/attachments/../other")).toBeNull();
    expect(
      buildAttachmentStorageKey("wks_01j9z8y7x6w5v4t3s2r1q0p9n8" as WorkspaceId, attId),
    ).toBe(`ws/wks_01j9z8y7x6w5v4t3s2r1q0p9n8/att/${attId}`);
  });
});

describe("PR 17 storage adapters (LocalFS & S3-compatible SigV4)", () => {
  it("stores, streams, lists, deletes, and prevents path traversal in LocalFsAttachmentStorage", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prood-local-storage-"));
    tempDirs.push(dir);
    const storage = createLocalFsAttachmentStorage({ rootDir: dir });

    const key = "ws/wks_01j9z8y7x6w5v4u3t2s1r0q9p8/att/att_01j9z8y7x6w5v4u3t2s1r0q9p8";
    await storage.put(key, VALID_PNG, { contentType: "image/png" });

    const loaded = await storage.get(key);
    expect(loaded).not.toBeNull();
    expect(loaded!.sizeBytes).toBe(VALID_PNG.byteLength);
    expect(await readStreamToBuffer(loaded!.body)).toEqual(VALID_PNG);

    const listed: string[] = [];
    for await (const item of storage.list("ws/")) {
      listed.push(item.storageKey);
    }
    expect(listed).toEqual([key]);

    expect(await storage.delete(key)).toBe(true);
    expect(await storage.delete(key)).toBe(false);
    expect(await storage.get(key)).toBeNull();

    await expect(storage.put("../escape", VALID_PNG)).rejects.toThrow(/Invalid storage key/);
    await expect(storage.get("/abs/path")).rejects.toThrow(/Invalid storage key/);
  });

  it("reclaims abandoned local upload temp files older than cutoff without touching fresh temp or live objects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prood-local-tmp-gc-"));
    tempDirs.push(dir);
    const storage = createLocalFsAttachmentStorage({ rootDir: dir });

    const liveKey = "ws/wks_01j9z8y7x6w5v4t3s2r1q0p9n8/att/att_01j9z8y7x6w5v4t3s2r1q0p9n8";
    await storage.put(liveKey, VALID_PNG, { contentType: "image/png" });

    const attDir = join(dir, "ws", "wks_01j9z8y7x6w5v4t3s2r1q0p9n8", "att");
    mkdirSync(attDir, { recursive: true });
    const expiredTmp = join(attDir, ".prood-tmp-abandoned-1");
    const activeTmp = join(attDir, ".prood-tmp-active-1");
    writeFileSync(expiredTmp, VALID_PNG);
    writeFileSync(activeTmp, VALID_PNG);

    const oldDate = new Date("2026-12-02T07:00:00.000Z");
    const recentDate = new Date("2026-12-02T11:30:00.000Z");
    const cutoff = new Date("2026-12-02T11:00:00.000Z");
    utimesSync(expiredTmp, oldDate, oldDate);
    utimesSync(activeTmp, recentDate, recentDate);

    const removed = await storage.cleanupAbandonedTempFiles!(cutoff);
    expect(removed).toBe(1);
    expect(existsSync(expiredTmp)).toBe(false);
    expect(existsSync(activeTmp)).toBe(true);
    expect(await storage.get(liveKey)).not.toBeNull();
  });

  it("aborts S3 ListObjectsV2 if headers arrive promptly but the response body stalls past timeoutMs", async () => {
    // Control the body independently of socket scheduling and keep-alive teardown.
    // The following test still exercises native HTTP and real paginated responses.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      let response: Response | undefined;
      let signal: AbortSignal | undefined;
      const storage = createS3AttachmentStorage({
        endpoint: "https://storage.example.test",
        bucket: "prood-bucket",
        region: "ap-northeast-1",
        accessKeyId: "test-access-key",
        secretAccessKey: "test-secret-key",
        timeoutMs: 250,
        async fetch(_url, init) {
          const requestSignal = init.signal!;
          signal = requestSignal;
          response = new Response(new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new TextEncoder().encode("<ListBucketResult>"));
              // Leave the stream open until the adapter aborts the request.
              requestSignal.addEventListener("abort", () => controller.error(requestSignal.reason), {
                once: true,
              });
            },
          }), { headers: { "content-type": "application/xml" } });
          return response;
        },
      });

      const listing = storage.list("ws/")[Symbol.asyncIterator]().next();
      const aborted = expect(listing).rejects.toMatchObject({ name: "AbortError" });
      await vi.advanceTimersByTimeAsync(249);
      expect(response?.bodyUsed).toBe(true);
      expect(signal?.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal?.aborted).toBe(true);
      await aborted;
    } finally {
      vi.useRealTimers();
    }
  });

  it("signs S3 SigV4 requests and handles PUT, GET, 404, DELETE, and paginated ListObjectsV2", async () => {
    const objects = new Map<string, { body: Buffer; contentType: string; lastModified: string }>();
    const observedAuthHeaders: string[] = [];

    const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
      const authHeader = req.headers.authorization ?? "";
      observedAuthHeaders.push(authHeader);
      expect(authHeader).toMatch(
        /^AWS4-HMAC-SHA256 Credential=test-access-key\/\d{8}\/ap-northeast-1\/s3\/aws4_request, SignedHeaders=[^,]+, Signature=[0-9a-f]{64}$/,
      );
      expect(req.headers["x-amz-content-sha256"]).toMatch(/^[0-9a-f]{64}$/);
      expect(req.headers["x-amz-date"]).toMatch(/^\d{8}T\d{6}Z$/);

      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const segments = url.pathname.replace(/^\/+/, "").split("/");
      const bucket = segments[0];
      const key = segments.slice(1).map((s) => decodeURIComponent(s)).join("/");

      if (bucket !== "prood-bucket") {
        res.statusCode = 404;
        res.end();
        return;
      }

      if (req.method === "GET" && url.searchParams.get("list-type") === "2") {
        const prefix = url.searchParams.get("prefix") ?? "";
        const token = url.searchParams.get("continuation-token");
        const matching = Array.from(objects.entries())
          .filter(([k]) => k.startsWith(prefix))
          .sort(([a], [b]) => a.localeCompare(b));
        const page = token === "page-2" ? matching.slice(1) : matching.slice(0, 1);
        const truncated = token !== "page-2" && matching.length > 1;
        const xml = [
          '<?xml version="1.0" encoding="UTF-8"?>',
          "<ListBucketResult>",
          `<IsTruncated>${truncated ? "true" : "false"}</IsTruncated>`,
          ...(truncated ? ["<NextContinuationToken>page-2</NextContinuationToken>"] : []),
          ...page.map(
            ([k, v]) =>
              `<Contents><Key>${k}</Key><LastModified>${v.lastModified}</LastModified><Size>${v.body.byteLength}</Size></Contents>`,
          ),
          "</ListBucketResult>",
        ].join("");
        res.statusCode = 200;
        res.setHeader("content-type", "application/xml");
        res.end(xml);
        return;
      }

      if (req.method === "PUT") {
        const chunks: Buffer[] = [];
        for await (const chunk of req) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        }
        objects.set(key, {
          body: Buffer.concat(chunks),
          contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
          lastModified: "2026-12-01T00:00:00.000Z",
        });
        res.statusCode = 200;
        res.end();
        return;
      }

      if (req.method === "GET") {
        const found = objects.get(key);
        if (!found) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.statusCode = 200;
        res.setHeader("content-type", found.contentType);
        res.setHeader("content-length", String(found.body.byteLength));
        res.end(found.body);
        return;
      }

      if (req.method === "DELETE") {
        objects.delete(key);
        res.statusCode = 204;
        res.end();
        return;
      }

      res.statusCode = 405;
      res.end();
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Expected numeric listen port");
    }

    try {
      const s3 = createS3AttachmentStorage({
        endpoint: `http://127.0.0.1:${addr.port}`,
        region: "ap-northeast-1",
        bucket: "prood-bucket",
        accessKeyId: "test-access-key",
        secretAccessKey: "super-secret-key-do-not-leak",
        forcePathStyle: true,
      });

      const key1 = "ws/wks_01j9z8y7x6w5v4u3t2s1r0q9p8/att/att_01j9z8y7x6w5v4u3t2s1r0q9p8";
      const key2 = "ws/wks_01j9z8y7x6w5v4u3t2s1r0q9p8/att/att_01j9z8y7x6w5v4u3t2s1r0q9p9";

      await s3.put(key1, VALID_PNG, { contentType: "image/png" });
      await s3.put(key2, VALID_PDF, { contentType: "application/pdf" });

      const got = await s3.get(key1);
      expect(got).not.toBeNull();
      expect(await readStreamToBuffer(got!.body)).toEqual(VALID_PNG);
      expect(await s3.get("ws/wks_01j9z8y7x6w5v4u3t2s1r0q9p8/att/att_missing")).toBeNull();

      const listedKeys: string[] = [];
      for await (const entry of s3.list("ws/")) {
        listedKeys.push(entry.storageKey);
      }
      expect(listedKeys).toEqual([key1, key2]);

      expect(await s3.delete(key1)).toBe(true);
      expect(await s3.get(key1)).toBeNull();
      expect(observedAuthHeaders.length).toBeGreaterThanOrEqual(6);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("parses XML entities in ListObjectsV2 and validates S3 env config without leaking secrets", () => {
    const parsed = parseListObjectsV2Xml(
      "<ListBucketResult><IsTruncated>false</IsTruncated><Contents><Key>ws/a&amp;b/att/att_1</Key><Size>42</Size><LastModified>2026-12-01T00:00:00Z</LastModified></Contents></ListBucketResult>",
    );
    expect(parsed.objects).toEqual([
      {
        storageKey: "ws/a&b/att/att_1",
        sizeBytes: 42,
        lastModified: new Date("2026-12-01T00:00:00Z"),
      },
    ]);

    expect(() =>
      resolveAttachmentStorageEnvConfig({
        PROOD_ATTACHMENT_STORAGE_BACKEND: "s3",
        PROOD_S3_SECRET_ACCESS_KEY: "top-secret-value",
      }),
    ).toThrow(/Missing required S3 storage configuration/);
    try {
      resolveAttachmentStorageEnvConfig({
        PROOD_ATTACHMENT_STORAGE_BACKEND: "s3",
        PROOD_S3_SECRET_ACCESS_KEY: "top-secret-value",
      });
    } catch (err) {
      expect(String(err)).not.toContain("top-secret-value");
    }

    expect(
      resolveAttachmentLimitsFromEnv({
        PROOD_ATTACHMENT_MAX_BYTES: "2097152",
        PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS: "120",
      }),
    ).toEqual({
      maxBytes: 2097152,
      uploadGraceMs: 120_000,
    });

    for (const [env, expected] of [
      [{ PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS: "2.592e6" }, "PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS"],
      [{ PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS: "2592000.0" }, "PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS"],
      [{ PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS: "9007199254740991" }, "PROOD_ATTACHMENT_DELETED_RETENTION_SECONDS"],
      [{ PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS: "1e3" }, "PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS"],
      [{ PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS: "9007199254740991" }, "PROOD_ATTACHMENT_UPLOAD_GRACE_SECONDS"],
    ] as const) {
      expect(() => resolveAttachmentLimitsFromEnv(env)).toThrow(RangeError);
      expect(() => resolveAttachmentLimitsFromEnv(env)).toThrow(expected);
    }
  });

  it("maps attachment audit actions to deterministic Retraced CRUD classifications", () => {
    const baseEvent: OutboxEventRecord = {
      id: "out_01j9z8y7x6w5v4u3t2s1r0q9p8",
      eventId: "evt_01j9z8y7x6w5v4u3t2s1r0q9p8",
      schemaVersion: 1,
      workspaceId: "wks_01j9z8y7x6w5v4u3t2s1r0q9p8",
      projectId: "prj_01j9z8y7x6w5v4u3t2s1r0q9p8",
      eventType: "attachment.uploaded",
      action: "attachment.upload",
      outcome: "succeeded",
      actorUserId: "usr_01j9z8y7x6w5v4u3t2s1r0q9p8",
      actorType: "user",
      channel: "web",
      targetType: "attachment",
      targetId: "att_01j9z8y7x6w5v4u3t2s1r0q9p8",
      reasonCode: null,
      payload: {
        workspaceId: "wks_01j9z8y7x6w5v4u3t2s1r0q9p8",
        projectId: "prj_01j9z8y7x6w5v4u3t2s1r0q9p8",
        actorUserId: "usr_01j9z8y7x6w5v4u3t2s1r0q9p8",
      },
      occurredAt: "2026-12-02T00:00:00.000Z",
      deliveryStatus: "pending",
      attempts: 0,
      leaseOwner: null,
      leaseExpiresAt: null,
      nextAttemptAt: "2026-12-02T00:00:00.000Z",
      deliveredAt: null,
      lastError: null,
      createdAt: "2026-12-02T00:00:00.000Z",
    };

    expect(mapOutboxEventToRetraced(baseEvent).crud).toBe("c");
    expect(
      mapOutboxEventToRetraced({
        ...baseEvent,
        eventType: "attachment.downloaded",
        action: "attachment.download",
      }).crud,
    ).toBe("r");
    const deniedDownload = mapOutboxEventToRetraced({
      ...baseEvent,
      eventType: "attachment.download.denied",
      action: "attachment.download",
      outcome: "denied",
    });
    expect(deniedDownload.crud).toBe("r");
    expect(deniedDownload.is_failure).toBe(true);
    expect(
      mapOutboxEventToRetraced({
        ...baseEvent,
        eventType: "attachment.deleted",
        action: "attachment.delete",
      }).crud,
    ).toBe("d");
  });
});
