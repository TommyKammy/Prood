export interface ParsedTraceparent {
  version: string;
  traceId: string;
  spanId: string;
  traceFlags: string;
  sampled: boolean;
}

const TRACE_ID_PATTERN = /^[0-9a-f]{32}$/;
const SPAN_ID_PATTERN = /^[0-9a-f]{16}$/;
const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE_ID = "00000000000000000000000000000000";
const ZERO_SPAN_ID = "0000000000000000";

const CORRELATION_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

export const PROOD_HTTP_SLO_BUCKETS_MS = [
  5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000,
] as const;

export const METRIC_ATTRIBUTE_ALLOWLIST = new Set<string>([
  "service.name",
  "http.request.method",
  "http.route",
  "http.response.status_class",
  "prood.channel",
  "prood.worker.phase",
  "prood.outcome",
  "prood.audit.unsampled",
]);

const EXPLICITLY_REDACTED_TELEMETRY_KEYS = new Set<string>([
  "exception.message_redacted",
]);

const SENSITIVE_KEY_TOKENS = [
  "password",
  "secret",
  "token",
  "authorization",
  "cookie",
  "api_key",
  "apikey",
  "email",
  "bearer",
  "signature",
  "credential",
  "private_key",
  "ssn",
  "payload",
  "body",
  "note",
  "comment",
  "description",
  "message",
  "bio",
  "ooo_message",
  "title",
];

const PROOD_ID_SEGMENT_PATTERN = /^[a-z]{2,5}_[A-Za-z0-9_-]{6,}$/;
const ISSUE_KEY_SEGMENT_PATTERN = /^[A-Z][A-Z0-9]{1,9}-[1-9][0-9]{0,8}$/i;
const UUID_SEGMENT_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_SEGMENT_PATTERN = /^[0-9a-f]{16,}$/i;
const NUMERIC_SEGMENT_PATTERN = /^\d+$/;

const BEARER_VALUE_PATTERN = /Bearer\s+[A-Za-z0-9._~+/=-]+/gi;
const BASIC_VALUE_PATTERN = /\bBasic\s+[A-Za-z0-9._~+/=-]+/gi;
const GITHUB_TOKEN_PATTERN =
  /\b(?:(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g;
const WHSEC_PATTERN = /\bwhsec_[A-Za-z0-9_-]{8,}\b/g;
const SK_KEY_PATTERN = /\bsk-[A-Za-z0-9_-]{10,}\b/g;
const JWT_PATTERN = /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}(?:\.[A-Za-z0-9_-]+)?\b/g;
const EMAIL_PATTERN = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

export type TelemetryPrimitiveValue = string | number | boolean;

export function isValidTraceId(value: string): boolean {
  return (
    typeof value === "string" &&
    TRACE_ID_PATTERN.test(value) &&
    value !== ZERO_TRACE_ID
  );
}

export function isValidSpanId(value: string): boolean {
  return (
    typeof value === "string" &&
    SPAN_ID_PATTERN.test(value) &&
    value !== ZERO_SPAN_ID
  );
}

/**
 * Parses a W3C `traceparent` header (`00-<traceId>-<spanId>-<flags>`).
 * Returns `null` when malformed or containing all-zero IDs.
 */
export function parseTraceparent(header: string | null | undefined): ParsedTraceparent | null {
  if (typeof header !== "string") {
    return null;
  }
  const trimmed = header.trim().toLowerCase();
  const match = TRACEPARENT_PATTERN.exec(trimmed);
  if (!match) {
    return null;
  }
  const [, version, traceId, spanId, traceFlags] = match;
  if (!version || !traceId || !spanId || !traceFlags) {
    return null;
  }
  if (version === "ff" || !isValidTraceId(traceId) || !isValidSpanId(spanId)) {
    return null;
  }
  const flagsNum = Number.parseInt(traceFlags, 16);
  return {
    version,
    traceId,
    spanId,
    traceFlags,
    sampled: (flagsNum & 1) === 1,
  };
}

export function formatTraceparent(input: {
  traceId: string;
  spanId: string;
  sampled: boolean;
}): string {
  const flags = input.sampled ? "01" : "00";
  return `00-${input.traceId}-${input.spanId}-${flags}`;
}

/**
 * Validates caller-supplied `x-correlation-id` / `x-request-id` values, restricting
 * to safe printable ASCII tokens up to 128 chars to avoid header injection and
 * log/attribute pollution.
 */
export function sanitizeCorrelationId(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (/(?:pas|pat)_[0-9a-f]{64}/i.test(trimmed) || !CORRELATION_ID_PATTERN.test(trimmed)) {
    return null;
  }
  return trimmed;
}

/**
 * Normalizes HTTP paths into low-cardinality route templates by stripping query
 * strings/fragments and collapsing entity IDs, UUIDs, numeric IDs, and long hex
 * identifiers to `:id`.
 */
export function normalizeHttpRouteTemplate(rawPath: string): string {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return "/";
  }
  const noQuery = rawPath.split("?")[0]?.split("#")[0] ?? "/";
  const segments = noQuery.split("/").filter((seg) => seg.length > 0);
  if (segments.length === 0) {
    return "/";
  }
  const normalizedSegments = segments.map((seg) => {
    if (
      PROOD_ID_SEGMENT_PATTERN.test(seg) ||
      ISSUE_KEY_SEGMENT_PATTERN.test(seg) ||
      UUID_SEGMENT_PATTERN.test(seg) ||
      HEX_SEGMENT_PATTERN.test(seg) ||
      NUMERIC_SEGMENT_PATTERN.test(seg)
    ) {
      return ":id";
    }
    return seg.length > 64 ? ":segment" : seg;
  });
  return `/${normalizedSegments.join("/")}`;
}

export type HttpStatusClass = "2xx" | "3xx" | "4xx" | "5xx" | "other";

export function toHttpStatusClass(statusCode: number): HttpStatusClass {
  if (!Number.isFinite(statusCode)) {
    return "other";
  }
  if (statusCode >= 200 && statusCode < 300) return "2xx";
  if (statusCode >= 300 && statusCode < 400) return "3xx";
  if (statusCode >= 400 && statusCode < 500) return "4xx";
  if (statusCode >= 500 && statusCode < 600) return "5xx";
  return "other";
}

export function isSensitiveTelemetryAttributeKey(key: string): boolean {
  const lower = key.trim().toLowerCase();
  if (!lower) {
    return true;
  }
  if (EXPLICITLY_REDACTED_TELEMETRY_KEYS.has(lower)) {
    return false;
  }
  for (const token of SENSITIVE_KEY_TOKENS) {
    if (lower.includes(token)) {
      return true;
    }
  }
  return false;
}

export function redactTelemetryString(value: string): string {
  let redacted = value
    .replace(/(?:pas|pat)_[0-9a-f]{64}/gi, "[REDACTED_TOKEN]")
    .replace(BEARER_VALUE_PATTERN, "Bearer [REDACTED]")
    .replace(BASIC_VALUE_PATTERN, "Basic [REDACTED]")
    .replace(GITHUB_TOKEN_PATTERN, "[REDACTED_TOKEN]")
    .replace(JWT_PATTERN, "[REDACTED_JWT]")
    .replace(WHSEC_PATTERN, "[REDACTED_SECRET]")
    .replace(SK_KEY_PATTERN, "[REDACTED_KEY]")
    .replace(EMAIL_PATTERN, "[REDACTED_EMAIL]");
  if (redacted.length > 256) {
    redacted = `${redacted.slice(0, 253)}...`;
  }
  return redacted;
}

/**
 * Strips sensitive/PII attribute keys and redacts tokens/emails from string
 * values before attaching attributes to any OpenTelemetry span or event.
 */
export function sanitizeTelemetryAttributes(
  attrs: Record<string, unknown> | undefined,
): Record<string, TelemetryPrimitiveValue> {
  const result: Record<string, TelemetryPrimitiveValue> = {};
  if (!attrs) {
    return result;
  }
  for (const [key, rawValue] of Object.entries(attrs)) {
    if (isSensitiveTelemetryAttributeKey(key) || rawValue === undefined || rawValue === null) {
      continue;
    }
    if (typeof rawValue === "string") {
      result[key] = redactTelemetryString(rawValue);
    } else if (typeof rawValue === "number") {
      if (Number.isFinite(rawValue)) {
        result[key] = rawValue;
      }
    } else if (typeof rawValue === "boolean") {
      result[key] = rawValue;
    }
  }
  return result;
}

/**
 * Enforces a strict low-cardinality attribute allowlist on OTel metrics so
 * dynamic entity/user IDs cannot explode metric time series.
 */
export function sanitizeMetricAttributes(
  attrs: Record<string, unknown> | undefined,
): Record<string, TelemetryPrimitiveValue> {
  const result: Record<string, TelemetryPrimitiveValue> = {};
  if (!attrs) {
    return result;
  }
  for (const [key, rawValue] of Object.entries(attrs)) {
    if (!METRIC_ATTRIBUTE_ALLOWLIST.has(key) || rawValue === undefined || rawValue === null) {
      continue;
    }
    if (typeof rawValue === "string") {
      result[key] = redactTelemetryString(rawValue);
    } else if (typeof rawValue === "number" && Number.isFinite(rawValue)) {
      result[key] = rawValue;
    } else if (typeof rawValue === "boolean") {
      result[key] = rawValue;
    }
  }
  return result;
}
