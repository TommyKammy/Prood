import {
  isValidEntityId,
  type AttachmentId,
  type WorkspaceId,
} from "./id.js";

export type AttachmentOwnerType = "task" | "note";
export type AttachmentUploadStatus = "uploading" | "ready" | "deleting";

export const DEFAULT_ATTACHMENT_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB
export const HARD_ATTACHMENT_MAX_BYTES = 50 * 1024 * 1024; // 50 MiB

export const ALLOWED_INLINE_IMAGE_MIMES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
] as const;

export type AllowedInlineImageMime = (typeof ALLOWED_INLINE_IMAGE_MIMES)[number];

export const ALLOWED_GENERAL_ATTACHMENT_MIMES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "image/avif",
  "application/pdf",
  "text/plain",
  "text/csv",
  "application/json",
  "application/zip",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation",
] as const;

export type AllowedAttachmentMime =
  (typeof ALLOWED_GENERAL_ATTACHMENT_MIMES)[number];

const INLINE_IMAGE_MIME_SET = /*#__PURE__*/ new Set<string>(
  ALLOWED_INLINE_IMAGE_MIMES,
);
const ALLOWED_MIME_SET = /*#__PURE__*/ new Set<string>(
  ALLOWED_GENERAL_ATTACHMENT_MIMES,
);

/**
 * Browser-executable or active content MIME types explicitly denied at upload.
 */
const FORBIDDEN_ACTIVE_MIMES = /*#__PURE__*/ new Set<string>([
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "text/xml",
  "application/xml",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
  "text/ecmascript",
  "text/css",
  "application/x-shockwave-flash",
  "text/x-scriptlet",
  "multipart/related",
  "message/rfc822",
]);

const FORBIDDEN_ACTIVE_EXTENSIONS = /*#__PURE__*/ new Set<string>([
  ".html",
  ".htm",
  ".xhtml",
  ".xht",
  ".shtml",
  ".svg",
  ".svgz",
  ".xml",
  ".xsl",
  ".xslt",
  ".js",
  ".mjs",
  ".cjs",
  ".jsx",
  ".ts",
  ".tsx",
  ".css",
  ".swf",
  ".mhtml",
  ".mht",
]);

const OOXML_EXTENSION_MIMES: Record<string, AllowedAttachmentMime> = {
  ".docx":
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx":
    "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx":
    "application/vnd.openxmlformats-officedocument.presentationml.presentation",
};

const ATTACHMENT_PROXY_PATH_REGEX =
  /^\/api\/v1\/attachments\/(att_[0-9a-hjkmnp-tv-z]{26})$/;

export function isValidAttachmentOwnerType(
  value: string,
): value is AttachmentOwnerType {
  return value === "task" || value === "note";
}

export function isAllowedInlineImageMime(
  mime: string,
): mime is AllowedInlineImageMime {
  return INLINE_IMAGE_MIME_SET.has(mime);
}

export function isAllowedAttachmentMime(
  mime: string,
): mime is AllowedAttachmentMime {
  return ALLOWED_MIME_SET.has(mime);
}

export function normalizeDeclaredMime(raw: string | undefined | null): string {
  if (!raw) {
    return "";
  }
  const mediaType = raw.split(";")[0]?.trim().toLowerCase() ?? "";
  return mediaType;
}

export function buildAttachmentStorageKey(
  workspaceId: WorkspaceId,
  attachmentId: AttachmentId,
): string {
  return `ws/${workspaceId}/att/${attachmentId}`;
}

export function buildAttachmentProxyPath(attachmentId: AttachmentId): string {
  return `/api/v1/attachments/${attachmentId}`;
}

/**
 * Parses a canonical same-origin attachment proxy path.
 * Rejects external URLs, schemes, query strings, fragments, and traversal.
 */
export function parseAttachmentProxyPath(value: string): AttachmentId | null {
  const match = ATTACHMENT_PROXY_PATH_REGEX.exec(value);
  if (!match?.[1]) {
    return null;
  }
  return isValidEntityId("att", match[1]) ? match[1] : null;
}

function toWellFormedTruncated(value: string, maxCodePoints: number): string {
  const parts: string[] = [];
  let count = 0;
  for (let i = 0; i < value.length && count < maxCodePoints; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff) {
      // High surrogate: include only if paired with a valid low surrogate.
      if (i + 1 < value.length) {
        const next = value.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          parts.push(value.slice(i, i + 2));
          i += 1;
          count += 1;
        }
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      // Drop unpaired low surrogate so encodeURIComponent never throws URIError.
      continue;
    }
    parts.push(value[i]!);
    count += 1;
  }
  return parts.join("");
}

/**
 * Sanitizes an untrusted client filename into a safe single-segment display name
 * without splitting Unicode surrogate pairs or retaining lone surrogates.
 */
export function sanitizeAttachmentFilename(raw: string | undefined | null): string {
  if (!raw) {
    return "attachment";
  }
  // Take only the last path segment if a directory path was supplied.
  const base = raw.split(/[\\/]/).pop() ?? "";
  // Strip ASCII control characters, quotes, and leading dots/spaces.
  const cleaned = base
    .replace(/[\u0000-\u001f\u007f"<>|:*?]/g, "")
    .replace(/\.\.+/g, ".")
    .trim()
    .replace(/^\.+/, "");
  const safe = toWellFormedTruncated(cleaned, 200);
  return safe || "attachment";
}

/**
 * Builds a safe RFC 6266 / RFC 5987 `Content-Disposition` header.
 * Defaults strictly to `"attachment"`; `"inline"` is only for explicitly
 * allowlisted previews (e.g. verified `application/pdf`).
 */
export function buildContentDispositionHeader(
  filename: string,
  disposition: "attachment" | "inline" = "attachment",
): string {
  const safe = sanitizeAttachmentFilename(filename);
  const asciiFallback = safe
    .replace(/[^\x20-\x7e]/g, "_")
    .replace(/["\\;\r\n]/g, "_")
    .trim() || "attachment";
  const encoded = encodeURIComponent(safe).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

function fileExtensionLower(filename: string): string {
  const dot = filename.lastIndexOf(".");
  if (dot <= 0 || dot === filename.length - 1) {
    return "";
  }
  return filename.slice(dot).toLowerCase();
}

function startsWithBytes(bytes: Uint8Array, prefix: readonly number[], offset = 0): boolean {
  if (bytes.length < offset + prefix.length) {
    return false;
  }
  for (let i = 0; i < prefix.length; i += 1) {
    if (bytes[offset + i] !== prefix[i]) {
      return false;
    }
  }
  return true;
}

function asciiSlice(bytes: Uint8Array, start: number, end: number): string {
  const clampedEnd = Math.min(bytes.length, end);
  let out = "";
  for (let i = start; i < clampedEnd; i += 1) {
    out += String.fromCharCode(bytes[i]!);
  }
  return out;
}

function hasActiveMarkupSignature(bytes: Uint8Array): boolean {
  const probeLen = Math.min(bytes.length, 4096);
  let start = 0;
  // Skip UTF-8 BOM if present.
  if (
    probeLen >= 3 &&
    bytes[0] === 0xef &&
    bytes[1] === 0xbb &&
    bytes[2] === 0xbf
  ) {
    start = 3;
  }
  // Skip leading ASCII whitespace.
  while (start < probeLen) {
    const b = bytes[start]!;
    if (b === 0x20 || b === 0x09 || b === 0x0a || b === 0x0d || b === 0x0c) {
      start += 1;
    } else {
      break;
    }
  }
  const head = asciiSlice(bytes, start, Math.min(probeLen, start + 1024))
    .toLowerCase();
  if (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<svg") ||
    head.startsWith("<?xml") ||
    head.startsWith("<script") ||
    head.startsWith("<iframe") ||
    head.startsWith("<object") ||
    head.startsWith("<embed") ||
    head.startsWith("<!--")
  ) {
    return true;
  }
  // Also catch embedded SVG/script/HTML markup in text-like prefixes.
  if (/<(svg|script|html|iframe|object|embed|foreignobject)\b/i.test(head)) {
    return true;
  }
  return false;
}

function detectMagicBinaryMime(
  bytes: Uint8Array,
  ext: string,
  declaredMime: string,
): AllowedAttachmentMime | null {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (startsWithBytes(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return "image/png";
  }
  // JPEG: FF D8 FF
  if (startsWithBytes(bytes, [0xff, 0xd8, 0xff])) {
    return "image/jpeg";
  }
  // GIF87a / GIF89a
  if (
    startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    startsWithBytes(bytes, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return "image/gif";
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    startsWithBytes(bytes, [0x52, 0x49, 0x46, 0x46], 0) &&
    startsWithBytes(bytes, [0x57, 0x45, 0x42, 0x50], 8)
  ) {
    return "image/webp";
  }
  // AVIF: ISO BMFF `ftyp` box with `avif` or `avis` brand
  if (
    bytes.length >= 16 &&
    startsWithBytes(bytes, [0x66, 0x74, 0x79, 0x70], 4)
  ) {
    const boxSize =
      ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0;
    const scanEnd = Math.min(bytes.length, Math.max(16, Math.min(boxSize || 64, 64)));
    const brands = asciiSlice(bytes, 8, scanEnd);
    if (brands.includes("avif") || brands.includes("avis")) {
      return "image/avif";
    }
  }
  // PDF: %PDF-
  if (startsWithBytes(bytes, [0x25, 0x50, 0x44, 0x46, 0x2d])) {
    return "application/pdf";
  }
  // ZIP / OOXML: PK\x03\x04
  if (startsWithBytes(bytes, [0x50, 0x4b, 0x03, 0x04])) {
    const ooxmlFromExt = OOXML_EXTENSION_MIMES[ext];
    if (
      ooxmlFromExt &&
      (!declaredMime ||
        declaredMime === ooxmlFromExt ||
        declaredMime === "application/zip" ||
        declaredMime === "application/octet-stream")
    ) {
      return ooxmlFromExt;
    }
    return "application/zip";
  }
  return null;
}

function decodeStrictUtf8Text(bytes: Uint8Array): string | null {
  for (let i = 0; i < bytes.length; i += 1) {
    const b = bytes[i]!;
    // Reject NUL bytes and non-whitespace C0 controls in text uploads.
    if (
      b === 0x00 ||
      (b < 0x20 && b !== 0x09 && b !== 0x0a && b !== 0x0d)
    ) {
      return null;
    }
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
}

export type AttachmentInspectionResult =
  | {
      ok: true;
      filename: string;
      verifiedMime: AllowedAttachmentMime;
      isInlineImage: boolean;
    }
  | {
      ok: false;
      reasonCode:
        | "EMPTY_ATTACHMENT"
        | "FORBIDDEN_ACTIVE_CONTENT"
        | "UNSUPPORTED_MEDIA_TYPE"
        | "MIME_MISMATCH";
    };

/**
 * Inspects attachment bytes using fail-closed magic-byte sniffing and active
 * content rejection. Never trusts client Content-Type or file extension alone.
 */
export function inspectAttachmentBytes(
  bytes: Uint8Array,
  options: { filename?: string | null; declaredMime?: string | null },
): AttachmentInspectionResult {
  if (bytes.byteLength === 0) {
    return { ok: false, reasonCode: "EMPTY_ATTACHMENT" };
  }

  const filename = sanitizeAttachmentFilename(options.filename);
  const ext = fileExtensionLower(filename);
  const declaredMime = normalizeDeclaredMime(options.declaredMime);

  // Reject explicitly active/executable MIME types or file extensions up front.
  if (FORBIDDEN_ACTIVE_MIMES.has(declaredMime)) {
    return { ok: false, reasonCode: "FORBIDDEN_ACTIVE_CONTENT" };
  }
  if (FORBIDDEN_ACTIVE_EXTENSIONS.has(ext)) {
    return { ok: false, reasonCode: "FORBIDDEN_ACTIVE_CONTENT" };
  }

  const detectedBinary = detectMagicBinaryMime(bytes, ext, declaredMime);
  if (detectedBinary) {
    // Reject polyglot/masqueraded payloads where a non-matching specific MIME was declared.
    if (
      declaredMime &&
      declaredMime !== "application/octet-stream" &&
      declaredMime !== detectedBinary &&
      !(
        detectedBinary.startsWith("application/vnd.openxmlformats-") &&
        declaredMime === "application/zip"
      ) &&
      !(detectedBinary === "image/jpeg" && declaredMime === "image/jpg")
    ) {
      return { ok: false, reasonCode: "MIME_MISMATCH" };
    }
    return {
      ok: true,
      filename,
      verifiedMime: detectedBinary,
      isInlineImage: isAllowedInlineImageMime(detectedBinary),
    };
  }

  // No allowed binary magic matched. Block any active HTML/SVG/XML/script payload.
  if (hasActiveMarkupSignature(bytes)) {
    return { ok: false, reasonCode: "FORBIDDEN_ACTIVE_CONTENT" };
  }

  // If the client claimed a binary/image/pdf/zip type without matching magic bytes, reject.
  if (
    declaredMime &&
    declaredMime !== "text/plain" &&
    declaredMime !== "text/csv" &&
    declaredMime !== "application/json" &&
    declaredMime !== "application/octet-stream"
  ) {
    return { ok: false, reasonCode: "MIME_MISMATCH" };
  }

  // Only allow verified UTF-8 text for explicit safe text types or safe text extensions.
  const wantsJson = declaredMime === "application/json" || ext === ".json";
  const wantsCsv = declaredMime === "text/csv" || ext === ".csv";
  const wantsPlain =
    declaredMime === "text/plain" || ext === ".txt" || ext === ".md" || ext === ".log";

  if (!wantsJson && !wantsCsv && !wantsPlain) {
    return { ok: false, reasonCode: "UNSUPPORTED_MEDIA_TYPE" };
  }

  const decoded = decodeStrictUtf8Text(bytes);
  if (decoded === null) {
    return { ok: false, reasonCode: "UNSUPPORTED_MEDIA_TYPE" };
  }

  if (wantsJson) {
    try {
      JSON.parse(decoded);
    } catch {
      return { ok: false, reasonCode: "MIME_MISMATCH" };
    }
    return {
      ok: true,
      filename,
      verifiedMime: "application/json",
      isInlineImage: false,
    };
  }

  if (wantsCsv) {
    return {
      ok: true,
      filename,
      verifiedMime: "text/csv",
      isInlineImage: false,
    };
  }

  return {
    ok: true,
    filename,
    verifiedMime: "text/plain",
    isInlineImage: false,
  };
}
