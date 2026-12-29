import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  deriveOutOfOfficeStatus,
  formatTraceparent,
  isValidAvatarColor,
  normalizeHttpRouteTemplate,
  parseTraceparent,
  redactTelemetryString,
  sanitizeCorrelationId,
  sanitizeMetricAttributes,
  sanitizeTelemetryAttributes,
  toHttpStatusClass,
  validateOutOfOfficeWindow,
  validateUserDisplayName,
  validateUserTimezone,
} from "@prood/domain";
import {
  createOtelTelemetry,
  createOtelTelemetryFromEnv,
  parseOtlpHeaders,
  resolveOtelConfigFromEnv,
} from "@prood/integration-otel";

interface CapturedOtlpRequest {
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: Record<string, unknown>;
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function startMockOtlpCollector(options?: {
  statusCode?: number;
  delayMs?: number;
  onRequest?: (url: string) => void;
}): Promise<{
  baseUrl: string;
  requests: CapturedOtlpRequest[];
}> {
  const requests: CapturedOtlpRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      let parsed: Record<string, unknown> = {};
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = {};
      }
      requests.push({
        url: req.url ?? "/",
        headers: req.headers,
        body: parsed,
      });
      options?.onRequest?.(req.url ?? "/");
      const finish = () => {
        res.statusCode = options?.statusCode ?? 200;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: res.statusCode < 400 }));
      };
      if (options?.delayMs) {
        setTimeout(finish, options.delayMs);
      } else {
        finish();
      }
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  cleanups.push(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );

  return {
    baseUrl: `http://127.0.0.1:${port}`,
    requests,
  };
}

describe("Stage 5B PR 41 — Domain profile/OOO & OpenTelemetry telemetry", () => {
  it("validates profile fields, timezones, avatar colors, and OOO lifecycle windows", () => {
    expect(validateUserDisplayName("  Alice\n  Tester  ")).toBe("Alice Tester");
    expect(validateUserDisplayName("   ")).toBeNull();
    expect(validateUserDisplayName("a".repeat(121))).toBeNull();

    expect(isValidAvatarColor("blue")).toBe(true);
    expect(isValidAvatarColor("neon")).toBe(false);

    expect(validateUserTimezone("Asia/Tokyo")).toEqual({
      ok: true,
      value: "Asia/Tokyo",
    });
    expect(validateUserTimezone("")).toEqual({ ok: true, value: null });
    expect(validateUserTimezone("+09:00")).toEqual({ ok: false });
    expect(validateUserTimezone("Mars/Olympus")).toEqual({ ok: false });

    const validWindow = validateOutOfOfficeWindow(
      "2026-12-10T00:00:00Z",
      "2026-12-12T00:00:00Z",
    );
    expect(validWindow.ok).toBe(true);

    expect(
      validateOutOfOfficeWindow("2026-12-12T00:00:00Z", "2026-12-10T00:00:00Z").ok,
    ).toBe(false);
    expect(
      validateOutOfOfficeWindow("2026-12-10T00:00:00Z", null).ok,
    ).toBe(false);
    expect(
      validateOutOfOfficeWindow("2026-02-30T10:00:00Z", "2026-03-02T10:00:00Z")
        .ok,
    ).toBe(false);
    expect(
      validateOutOfOfficeWindow("2026-12-10T10:00:00", "2026-12-12T10:00:00")
        .ok,
    ).toBe(false);

    const nowMs = Date.parse("2026-12-11T12:00:00Z");
    expect(deriveOutOfOfficeStatus(false, null, null, nowMs)).toBe("off");
    expect(
      deriveOutOfOfficeStatus(
        true,
        "2026-12-12T00:00:00Z",
        "2026-12-14T00:00:00Z",
        nowMs,
      ),
    ).toBe("scheduled");
    expect(
      deriveOutOfOfficeStatus(
        true,
        "2026-12-10T00:00:00Z",
        "2026-12-12T00:00:00Z",
        nowMs,
      ),
    ).toBe("active");
    expect(
      deriveOutOfOfficeStatus(
        true,
        "2026-12-01T00:00:00Z",
        "2026-12-05T00:00:00Z",
        nowMs,
      ),
    ).toBe("expired");
  });

  it("parses W3C traceparent, sanitizes correlation IDs, normalizes routes, and strips PII/secrets", () => {
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";
    const parsed = parseTraceparent(`00-${traceId}-${spanId}-01`);
    expect(parsed).toEqual({
      version: "00",
      traceId,
      spanId,
      traceFlags: "01",
      sampled: true,
    });
    expect(
      parseTraceparent("00-00000000000000000000000000000000-00f067aa0ba902b7-01"),
    ).toBeNull();
    expect(formatTraceparent({ traceId, spanId, sampled: false })).toBe(
      `00-${traceId}-${spanId}-00`,
    );

    expect(sanitizeCorrelationId("cor_abc-123:xyz")).toBe("cor_abc-123:xyz");
    expect(sanitizeCorrelationId("bad\r\ninjection")).toBeNull();
    expect(sanitizeCorrelationId("")).toBeNull();
    for (const prefix of ["pas_", "pat_"]) {
      const credential = prefix + "a".repeat(64);
      expect(sanitizeCorrelationId(credential)).toBeNull();
      expect(redactTelemetryString("value " + credential)).toBe("value [REDACTED_TOKEN]");
    }

    expect(
      normalizeHttpRouteTemplate(
        "/api/v1/workspaces/wks_01abcd1234567890/tasks/ENG-42?tab=list",
      ),
    ).toBe("/api/v1/workspaces/:id/tasks/:id");
    expect(
      parseOtlpHeaders("X-Ok=yes,X-Injected=val%0d%0aEvil: 1,X-Blank=%0a"),
    ).toEqual({ "x-ok": "yes" });
    expect(toHttpStatusClass(204)).toBe("2xx");
    expect(toHttpStatusClass(429)).toBe("4xx");
    expect(toHttpStatusClass(503)).toBe("5xx");

    const redacted = sanitizeTelemetryAttributes({
      "http.route": "/api/v1/tasks/:id",
      authorization: "Bearer topsecret",
      webhookSecret: "whsec_abcdef123456",
      user_email: "alice@example.com",
      message: "private message",
      title: "Secret title",
      detail: "Failed for alice@example.com with Bearer xyz.123 and whsec_1234567890 and sk-abcdef123456",
      status: 200,
    });
    expect(redacted).toEqual({
      "http.route": "/api/v1/tasks/:id",
      detail:
        "Failed for [REDACTED_EMAIL] with Bearer [REDACTED] and [REDACTED_SECRET] and [REDACTED_KEY]",
      status: 200,
    });

    const metricAttrs = sanitizeMetricAttributes({
      "service.name": "prood-server",
      "http.request.method": "GET",
      "http.route": "/api/v1/me/profile",
      "http.response.status_class": "2xx",
      "user.id": "usr_high_cardinality",
      "correlation.id": "cor_high_cardinality",
      "prood.audit.unsampled": true,
    });
    expect(metricAttrs).toEqual({
      "service.name": "prood-server",
      "http.request.method": "GET",
      "http.route": "/api/v1/me/profile",
      "http.response.status_class": "2xx",
      "prood.audit.unsampled": true,
    });
  });

  it("exports real OTLP/HTTP JSON traces & metrics without leaking headers or PII", async () => {
    const collector = await startMockOtlpCollector();
    const otel = createOtelTelemetry({
      enabled: true,
      serviceName: "prood-unit-test",
      tracesEndpoint: `${collector.baseUrl}/v1/traces`,
      metricsEndpoint: `${collector.baseUrl}/v1/metrics`,
      headers: parseOtlpHeaders("Authorization=Bearer%20collector-secret,X-Env=test"),
      exportIntervalMs: 60_000,
      sampleRate: 1,
    });
    cleanups.push(() => otel.shutdown!());

    const span = otel.startSpan({
      name: "http POST /api/v1/me/profile",
      kind: "server",
      parentTraceparent:
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
      correlationId: "cor_test_123",
      operationId: "op_test_456",
      attributes: {
        "http.route": "/api/v1/me/profile",
        email: "hidden@example.com",
        "x.note": "Bearer secret-jwt",
      },
    });
    span.end("ok", { token: "should-not-appear" });

    otel.recordHttpRequest({
      method: "POST",
      route: "/api/v1/me/profile",
      statusCode: 200,
      durationMs: 14,
      channel: "http",
    });
    otel.recordOutboxDispatch({
      outcome: "delivered",
      durationMs: 7,
    });

    await otel.flush!();

    const traceReq = collector.requests.find((r) => r.url === "/v1/traces");
    const metricReq = collector.requests.find((r) => r.url === "/v1/metrics");
    expect(traceReq).toBeDefined();
    expect(metricReq).toBeDefined();
    expect(traceReq!.headers.authorization).toBe("Bearer collector-secret");

    const serializedTrace = JSON.stringify(traceReq!.body);
    expect(serializedTrace).toContain("4bf92f3577b34da6a3ce929d0e0e4736");
    expect(serializedTrace).toContain("cor_test_123");
    expect(serializedTrace).toContain("op_test_456");
    expect(serializedTrace).not.toContain("hidden@example.com");
    expect(serializedTrace).not.toContain("secret-jwt");
    expect(serializedTrace).not.toContain("should-not-appear");
    expect(serializedTrace).not.toContain("collector-secret");

    const serializedMetric = JSON.stringify(metricReq!.body);
    expect(serializedMetric).toContain("prood.http.server.requests");
    expect(serializedMetric).toContain("prood.http.server.request.duration");
    expect(serializedMetric).toContain("prood.outbox.dispatches");
    expect(serializedMetric).toContain("prood.audit.unsampled");

    const health = otel.getHealthSnapshot!();
    expect(health.spansExported).toBe(1);
    expect(health.exportErrors).toBe(0);
  });

  it("isolates Collector 503/connection failures cleanly without throwing or unbounded queuing", async () => {
    const failingCollector = await startMockOtlpCollector({ statusCode: 503 });
    const otel503 = createOtelTelemetry({
      enabled: true,
      serviceName: "prood-failing-collector",
      tracesEndpoint: `${failingCollector.baseUrl}/v1/traces`,
      metricsEndpoint: `${failingCollector.baseUrl}/v1/metrics`,
      exportIntervalMs: 60_000,
      maxQueuedSpans: 3,
      sampleRate: 1,
    });
    cleanups.push(() => otel503.shutdown!());

    for (let i = 0; i < 5; i += 1) {
      const span = otel503.startSpan({ name: `op_${i}` });
      span.end("ok");
    }
    otel503.recordHttpRequest({
      method: "GET",
      route: "/healthz",
      statusCode: 200,
      durationMs: 2,
    });
    await expect(otel503.flush!()).resolves.toBeUndefined();

    const health = otel503.getHealthSnapshot!();
    expect(health.exportErrors).toBeGreaterThanOrEqual(1);
    expect(health.spansDropped).toBeGreaterThanOrEqual(2);
    expect(health.lastExportError).toBe("http_503");

    // Disabled / zero sample rate keeps metrics & never throws
    const cfg = resolveOtelConfigFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: failingCollector.baseUrl,
      OTEL_TRACES_SAMPLER_ARG: "0",
    });
    expect(cfg.sampleRate).toBe(0);

    const sampledOut = createOtelTelemetryFromEnv({
      OTEL_EXPORTER_OTLP_ENDPOINT: "http://127.0.0.1:1",
      OTEL_EXPORTER_OTLP_TIMEOUT_MS: "100",
      OTEL_TRACES_SAMPLER_ARG: "0",
      PROOD_OTEL_EXPORT_INTERVAL_MS: "60000",
    });
    cleanups.push(() => sampledOut.shutdown!());
    const sp = sampledOut.startSpan({ name: "audit.outbox.sync" });
    expect(sp.sampled).toBe(false);
    sp.end("ok");
    sampledOut.recordOutboxDispatch({ outcome: "delivered", durationMs: 3 });
    await expect(sampledOut.flush!()).resolves.toBeUndefined();
    expect(sampledOut.getHealthSnapshot!().exportErrors).toBeGreaterThanOrEqual(1);
  });

  it("bounds trace draining per flush() so sustained span arrivals cannot starve /v1/metrics export", async () => {
    let otelBounded: ReturnType<typeof createOtelTelemetry>;
    let injectedLateSpan = false;
    const collector = await startMockOtlpCollector({
      onRequest(url) {
        if (url === "/v1/traces" && !injectedLateSpan) {
          injectedLateSpan = true;
          const late = otelBounded.startSpan({ name: "late_arrival_span" });
          late.end("ok");
        }
      },
    });
    otelBounded = createOtelTelemetry({
      enabled: true,
      serviceName: "prood-bounded-flush",
      tracesEndpoint: `${collector.baseUrl}/v1/traces`,
      metricsEndpoint: `${collector.baseUrl}/v1/metrics`,
      exportIntervalMs: 60_000,
      sampleRate: 1,
    });
    cleanups.push(() => otelBounded.shutdown!());

    const initial1 = otelBounded.startSpan({ name: "initial_span_1" });
    initial1.end("ok");
    const initial2 = otelBounded.startSpan({ name: "initial_span_2" });
    initial2.end("ok");
    otelBounded.recordHttpRequest({
      method: "GET",
      route: "/api/v1/me/profile",
      statusCode: 200,
      durationMs: 5,
    });

    await otelBounded.flush!();

    // Metrics must export in the first flush even though a new span arrived mid-trace-export
    expect(collector.requests.some((r) => r.url === "/v1/metrics")).toBe(true);
    const firstFlushTraces = collector.requests.filter((r) => r.url === "/v1/traces");
    expect(firstFlushTraces).toHaveLength(1);
    expect(otelBounded.getHealthSnapshot!().queuedSpans).toBe(1);

    await otelBounded.flush!();
    const allTraces = collector.requests.filter((r) => r.url === "/v1/traces");
    expect(allTraces).toHaveLength(2);
    expect(JSON.stringify(allTraces[1]!.body)).toContain("late_arrival_span");
    expect(otelBounded.getHealthSnapshot!().queuedSpans).toBe(0);
  });

  it("timestamps cumulative counter and histogram points at collection time across idle flushes while preserving startTimeUnixNano", async () => {
    const collector = await startMockOtlpCollector();
    const otelTimed = createOtelTelemetry({
      enabled: true,
      serviceName: "prood-collection-time",
      metricsEndpoint: `${collector.baseUrl}/v1/metrics`,
      exportIntervalMs: 60_000,
      sampleRate: 1,
    });
    cleanups.push(() => otelTimed.shutdown!());

    otelTimed.recordHttpRequest({
      method: "GET",
      route: "/api/v1/me/profile",
      statusCode: 200,
      durationMs: 12,
    });

    await otelTimed.flush!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await otelTimed.flush!();

    const metricReqs = collector.requests.filter((r) => r.url === "/v1/metrics");
    expect(metricReqs).toHaveLength(2);

    type OtlpPoint = { startTimeUnixNano: string; timeUnixNano: string };
    type OtlpMetricEntry = {
      name: string;
      sum?: { dataPoints: OtlpPoint[] };
      histogram?: { dataPoints: OtlpPoint[] };
    };
    const extractMetrics = (body: Record<string, unknown>): OtlpMetricEntry[] => {
      const rm = body.resourceMetrics as Array<{
        scopeMetrics: Array<{ metrics: OtlpMetricEntry[] }>;
      }>;
      return rm[0]!.scopeMetrics[0]!.metrics;
    };

    const m1 = extractMetrics(metricReqs[0]!.body);
    const m2 = extractMetrics(metricReqs[1]!.body);

    const counter1 = m1.find((m) => m.name === "prood.http.server.requests")!.sum!.dataPoints[0]!;
    const counter2 = m2.find((m) => m.name === "prood.http.server.requests")!.sum!.dataPoints[0]!;
    expect(counter2.startTimeUnixNano).toBe(counter1.startTimeUnixNano);
    expect(BigInt(counter2.timeUnixNano)).toBeGreaterThan(BigInt(counter1.timeUnixNano));

    const hist1 = m1.find((m) => m.name === "prood.http.server.request.duration")!.histogram!.dataPoints[0]!;
    const hist2 = m2.find((m) => m.name === "prood.http.server.request.duration")!.histogram!.dataPoints[0]!;
    expect(hist2.startTimeUnixNano).toBe(hist1.startTimeUnixNano);
    expect(BigInt(hist2.timeUnixNano)).toBeGreaterThan(BigInt(hist1.timeUnixNano));
  });

  it("hardens OTel nanosecond precision, exception capture, sampling, flush error preservation, and shutdown drain", async () => {
    let releaseFirstFlush!: () => void;
    const firstFlushGate = new Promise<void>((resolve) => {
      releaseFirstFlush = resolve;
    });
    let traceCalls = 0;
    const collector = await startMockOtlpCollector();
    const tracePayloads: Array<Record<string, unknown>> = [];
    const customFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.endsWith("/v1/traces")) {
        traceCalls += 1;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        tracePayloads.push(body);
        if (traceCalls === 1) {
          await firstFlushGate;
          return new Response("fail", { status: 503 });
        }
        return new Response("{}", { status: 200 });
      }
      return fetch(input, init);
    };

    const otel = createOtelTelemetry({
      enabled: true,
      serviceName: "prood-hardening-otel",
      tracesEndpoint: `${collector.baseUrl}/v1/traces`,
      metricsEndpoint: `${collector.baseUrl}/v1/metrics`,
      exportIntervalMs: 60_000,
      sampleRate: 1,
      fetchImpl: customFetch,
    });
    cleanups.push(() => otel.shutdown!());

    const errSpan = otel.startSpan({ name: "op.exception" });
    errSpan.recordException(
      new Error("Failed with Basic dXNlcjpwYXNz and ghp_abcdefghijklmnopqrstuvwxyz123456"),
    );
    errSpan.end("error");
    otel.recordHttpRequest({
      method: "POST",
      route: "/api/v1/tasks/PRJ-42",
      statusCode: 500,
      durationMs: 10,
    });

    const inFlightFlush = otel.flush!();
    const lateSpan = otel.startSpan({ name: "op.shutdown_queued" });
    lateSpan.end("ok");
    releaseFirstFlush();
    await inFlightFlush;

    // Metric success in same flush must NOT clear the /v1/traces http_503 error
    expect(otel.getHealthSnapshot!().lastExportError).toBe("http_503");

    // shutdown() drains spans recorded during an in-flight flush
    await otel.shutdown!();
    expect(tracePayloads).toHaveLength(2);

    const serializedFirst = JSON.stringify(tracePayloads[0]);
    expect(serializedFirst).toContain("exception.message_redacted");
    expect(serializedFirst).toContain("Basic [REDACTED]");
    expect(serializedFirst).toContain("[REDACTED_TOKEN]");
    expect(serializedFirst).not.toContain("dXNlcjpwYXNz");
    expect(serializedFirst).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");

    // BigInt unix nano exact multiple of 1_000_000n (last 6 digits always 000000)
    const rs = tracePayloads[0]!.resourceSpans as Array<{
      scopeSpans: Array<{ spans: Array<{ startTimeUnixNano: string; endTimeUnixNano: string }> }>;
    }>;
    const exportedSpan = rs[0]!.scopeSpans[0]!.spans[0]!;
    expect(exportedSpan.startTimeUnixNano.endsWith("000000")).toBe(true);
    expect(exportedSpan.endTimeUnixNano.endsWith("000000")).toBe(true);
    expect(JSON.stringify(tracePayloads[1])).toContain("op.shutdown_queued");

    // Untrusted traceparent cannot force sampling when sampleRate = 0 or tracesEndpoint missing
    const otelSampleZero = createOtelTelemetry({
      enabled: true,
      serviceName: "prood-zero-rate",
      tracesEndpoint: `${collector.baseUrl}/v1/traces`,
      sampleRate: 0,
    });
    cleanups.push(() => otelSampleZero.shutdown!());
    const child = otelSampleZero.startSpan({
      name: "remote.override.blocked",
      parentTraceparent:
        "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01",
    });
    expect(child.sampled).toBe(false);
    child.end("ok");
  });
});
