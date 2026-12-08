import type {
  TelemetryHealthSnapshot,
  TelemetryHttpRequestMetricInput,
  TelemetryOutboxDispatchMetricInput,
  TelemetryPort,
  TelemetrySpanHandle,
  TelemetrySpanKind,
  TelemetrySpanStatus,
  TelemetryStartSpanInput,
  TelemetryWorkerPhaseMetricInput,
} from "@prood/application";
import {
  formatTraceparent,
  normalizeHttpRouteTemplate,
  parseTraceparent,
  PROOD_HTTP_SLO_BUCKETS_MS,
  sanitizeCorrelationId,
  sanitizeMetricAttributes,
  sanitizeTelemetryAttributes,
  toHttpStatusClass,
  type TelemetryPrimitiveValue,
} from "@prood/domain";
import {
  buildOtlpMetricsPayload,
  buildOtlpTracesPayload,
  postOtlpJson,
  type CounterSeriesSnapshot,
  type HistogramSeriesSnapshot,
  type OtelFetch,
  type RecordedOtlpSpan,
} from "./otlp-exporter.js";

export interface OtelTelemetryConfig {
  enabled: boolean;
  serviceName: string;
  tracesEndpoint?: string | null;
  metricsEndpoint?: string | null;
  headers?: Readonly<Record<string, string>>;
  timeoutMs?: number;
  sampleRate?: number;
  exportIntervalMs?: number;
  maxQueuedSpans?: number;
  fetchImpl?: OtelFetch;
}

const DEFAULT_MAX_QUEUED_SPANS = 1024;
const DEFAULT_MAX_METRIC_SERIES = 512;
const DEFAULT_TIMEOUT_MS = 2000;
const DEFAULT_EXPORT_INTERVAL_MS = 5000;
const DEFAULT_TRACE_BATCH_SIZE = 128;

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  if (globalThis.crypto && typeof globalThis.crypto.getRandomValues === "function") {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < bytes.length; i += 1) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  let nonZero = false;
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    if (bytes[i] !== 0) {
      nonZero = true;
    }
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  if (!nonZero) {
    return `${"0".repeat(byteLength * 2 - 2)}01`;
  }
  return hex;
}

function nowUnixNano(ms: number): string {
  return (BigInt(Math.trunc(ms)) * 1_000_000n).toString();
}

function mapSpanKind(kind: TelemetrySpanKind | undefined): number {
  switch (kind) {
    case "server":
      return 2;
    case "client":
      return 3;
    case "producer":
      return 4;
    case "consumer":
      return 5;
    default:
      return 1;
  }
}

function seriesKey(
  name: string,
  attrs: Record<string, TelemetryPrimitiveValue>,
): string {
  const sorted = Object.keys(attrs)
    .sort()
    .map((k) => `${k}=${String(attrs[k])}`)
    .join("|");
  return `${name}::${sorted}`;
}

interface CounterEntry {
  name: string;
  unit: string;
  attributes: Record<string, TelemetryPrimitiveValue>;
  value: number;
  startTimeUnixNano: string;
  timeUnixNano: string;
}

interface HistogramEntry {
  name: string;
  unit: string;
  attributes: Record<string, TelemetryPrimitiveValue>;
  count: number;
  sum: number;
  bucketCounts: number[];
  startTimeUnixNano: string;
  timeUnixNano: string;
}

export function createOtelTelemetry(config: OtelTelemetryConfig): TelemetryPort {
  const serviceName = config.serviceName || "prood";
  const enabled = config.enabled === true;
  const tracesEndpoint = config.tracesEndpoint?.trim() || null;
  const metricsEndpoint = config.metricsEndpoint?.trim() || null;
  const headers = config.headers ?? {};
  const timeoutMs =
    typeof config.timeoutMs === "number" &&
    Number.isFinite(config.timeoutMs) &&
    config.timeoutMs >= 50
      ? Math.trunc(config.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const sampleRate =
    typeof config.sampleRate === "number" && Number.isFinite(config.sampleRate)
      ? Math.min(1, Math.max(0, config.sampleRate))
      : 1;
  const exportIntervalMs =
    typeof config.exportIntervalMs === "number" &&
    Number.isFinite(config.exportIntervalMs) &&
    config.exportIntervalMs > 0
      ? Math.trunc(config.exportIntervalMs)
      : DEFAULT_EXPORT_INTERVAL_MS;
  const maxQueuedSpans =
    typeof config.maxQueuedSpans === "number" &&
    Number.isFinite(config.maxQueuedSpans) &&
    config.maxQueuedSpans > 0
      ? Math.trunc(config.maxQueuedSpans)
      : DEFAULT_MAX_QUEUED_SPANS;

  const spanQueue: RecordedOtlpSpan[] = [];
  const counters = new Map<string, CounterEntry>();
  const histograms = new Map<string, HistogramEntry>();

  let spansExported = 0;
  let spansDropped = 0;
  let metricsExported = 0;
  let metricSeriesDropped = 0;
  let exportErrors = 0;
  let lastExportError: string | null = null;
  let flushing: Promise<void> | null = null;
  let closed = false;

  function incrementCounter(
    name: string,
    unit: string,
    rawAttrs: Record<string, unknown>,
    delta = 1,
  ): void {
    if (!enabled || closed) return;
    const attributes = sanitizeMetricAttributes({
      "service.name": serviceName,
      ...rawAttrs,
    });
    const key = seriesKey(name, attributes);
    const nowNano = nowUnixNano(Date.now());
    const existing = counters.get(key);
    if (existing) {
      existing.value += delta;
      existing.timeUnixNano = nowNano;
      return;
    }
    if (counters.size >= DEFAULT_MAX_METRIC_SERIES) {
      metricSeriesDropped += 1;
      return;
    }
    counters.set(key, {
      name,
      unit,
      attributes,
      value: delta,
      startTimeUnixNano: nowNano,
      timeUnixNano: nowNano,
    });
  }

  function observeHistogram(
    name: string,
    unit: string,
    rawAttrs: Record<string, unknown>,
    value: number,
  ): void {
    if (!enabled || closed || !Number.isFinite(value) || value < 0) return;
    const attributes = sanitizeMetricAttributes({
      "service.name": serviceName,
      ...rawAttrs,
    });
    const key = seriesKey(name, attributes);
    const nowNano = nowUnixNano(Date.now());
    let bucketIdx: number = PROOD_HTTP_SLO_BUCKETS_MS.length;
    for (let i = 0; i < PROOD_HTTP_SLO_BUCKETS_MS.length; i += 1) {
      if (value <= PROOD_HTTP_SLO_BUCKETS_MS[i]!) {
        bucketIdx = i;
        break;
      }
    }
    const existing = histograms.get(key);
    if (existing) {
      existing.count += 1;
      existing.sum += value;
      existing.bucketCounts[bucketIdx] = (existing.bucketCounts[bucketIdx] ?? 0) + 1;
      existing.timeUnixNano = nowNano;
      return;
    }
    if (histograms.size >= DEFAULT_MAX_METRIC_SERIES) {
      metricSeriesDropped += 1;
      return;
    }
    const bucketCounts = new Array<number>(
      PROOD_HTTP_SLO_BUCKETS_MS.length + 1,
    ).fill(0);
    bucketCounts[bucketIdx] = 1;
    histograms.set(key, {
      name,
      unit,
      attributes,
      count: 1,
      sum: value,
      bucketCounts,
      startTimeUnixNano: nowNano,
      timeUnixNano: nowNano,
    });
  }

  function enqueueSpan(span: RecordedOtlpSpan): void {
    if (!enabled || closed || !tracesEndpoint) return;
    if (spanQueue.length >= maxQueuedSpans) {
      // Drop oldest span under backpressure so Collector outages stay bounded in memory.
      spanQueue.shift();
      spansDropped += 1;
    }
    spanQueue.push(span);
  }

  async function flushInternal(): Promise<void> {
    if (!enabled) return;

    let attemptedExport = false;
    let flushError: string | null = null;

    if (tracesEndpoint && spanQueue.length > 0) {
      // Bound trace drain per flush to the initial snapshot so sustained span
      // arrivals cannot starve metric export indefinitely.
      const maxSpansToDrain = spanQueue.length;
      let drainedSpans = 0;
      while (drainedSpans < maxSpansToDrain && spanQueue.length > 0) {
        const batchSize = Math.min(
          DEFAULT_TRACE_BATCH_SIZE,
          maxSpansToDrain - drainedSpans,
        );
        const batch = spanQueue.splice(0, batchSize);
        drainedSpans += batch.length;
        attemptedExport = true;
        const res = await postOtlpJson({
          endpoint: tracesEndpoint,
          headers,
          timeoutMs,
          payload: buildOtlpTracesPayload(serviceName, batch),
          fetchImpl: config.fetchImpl,
        });
        if (res.ok) {
          spansExported += batch.length;
        } else {
          exportErrors += 1;
          flushError = res.error;
          spansDropped += batch.length;
          break;
        }
      }
    }

    if (metricsEndpoint && (counters.size > 0 || histograms.size > 0)) {
      const collectionTimeUnixNano = nowUnixNano(Date.now());
      const counterByName = new Map<string, CounterSeriesSnapshot>();
      for (const entry of counters.values()) {
        let group = counterByName.get(entry.name);
        if (!group) {
          group = { name: entry.name, unit: entry.unit, points: [] };
          counterByName.set(entry.name, group);
        }
        (group.points as Array<CounterSeriesSnapshot["points"][number]>).push({
          attributes: entry.attributes,
          value: entry.value,
          startTimeUnixNano: entry.startTimeUnixNano,
          timeUnixNano: collectionTimeUnixNano,
        });
      }

      const histByName = new Map<string, HistogramSeriesSnapshot>();
      for (const entry of histograms.values()) {
        let group = histByName.get(entry.name);
        if (!group) {
          group = {
            name: entry.name,
            unit: entry.unit,
            bounds: PROOD_HTTP_SLO_BUCKETS_MS,
            points: [],
          };
          histByName.set(entry.name, group);
        }
        (group.points as Array<HistogramSeriesSnapshot["points"][number]>).push({
          attributes: entry.attributes,
          count: entry.count,
          sum: entry.sum,
          bucketCounts: [...entry.bucketCounts],
          startTimeUnixNano: entry.startTimeUnixNano,
          timeUnixNano: collectionTimeUnixNano,
        });
      }

      const counterList = Array.from(counterByName.values());
      const histList = Array.from(histByName.values());
      attemptedExport = true;
      const res = await postOtlpJson({
        endpoint: metricsEndpoint,
        headers,
        timeoutMs,
        payload: buildOtlpMetricsPayload(serviceName, counterList, histList),
        fetchImpl: config.fetchImpl,
      });
      if (res.ok) {
        metricsExported += counterList.length + histList.length;
      } else {
        exportErrors += 1;
        flushError = flushError ?? res.error;
      }
    }

    if (flushError !== null) {
      lastExportError = flushError;
    } else if (attemptedExport) {
      lastExportError = null;
    }
  }

  async function flush(): Promise<void> {
    if (!enabled) return;
    if (!flushing) {
      flushing = flushInternal().finally(() => {
        flushing = null;
      });
    }
    return flushing;
  }

  let timer: ReturnType<typeof setInterval> | null = null;
  if (
    enabled &&
    (tracesEndpoint || metricsEndpoint) &&
    exportIntervalMs > 0
  ) {
    timer = setInterval(() => {
      void flush().catch(() => undefined);
    }, exportIntervalMs);
    if (timer && typeof (timer as { unref?: () => void }).unref === "function") {
      (timer as { unref: () => void }).unref();
    }
  }

  return {
    startSpan(input: TelemetryStartSpanInput): TelemetrySpanHandle {
      const parsedParent = parseTraceparent(input.parentTraceparent);
      const traceId = parsedParent ? parsedParent.traceId : randomHex(16);
      const spanId = randomHex(8);
      const sampled =
        enabled &&
        tracesEndpoint !== null &&
        sampleRate > 0 &&
        (parsedParent
          ? parsedParent.sampled &&
            (sampleRate >= 1 || Math.random() < sampleRate)
          : sampleRate >= 1 || Math.random() < sampleRate);
      const traceparent = formatTraceparent({ traceId, spanId, sampled });
      const startMs = Date.now();
      const attrs = sanitizeTelemetryAttributes({
        ...input.attributes,
        ...(sanitizeCorrelationId(input.correlationId)
          ? { "prood.correlation_id": sanitizeCorrelationId(input.correlationId)! }
          : {}),
        ...(sanitizeCorrelationId(input.operationId)
          ? { "prood.operation_id": sanitizeCorrelationId(input.operationId)! }
          : {}),
      });
      let ended = false;
      let statusCode = 0;
      let statusMessage: string | undefined;

      return {
        traceId,
        spanId,
        sampled,
        traceparent,
        setAttribute(key: string, value: unknown): void {
          if (ended) return;
          const sanitized = sanitizeTelemetryAttributes({ [key]: value });
          Object.assign(attrs, sanitized);
        },
        recordException(error: unknown): void {
          if (ended) return;
          statusCode = 2;
          const rawMessage =
            error instanceof Error ? `${error.name}: ${error.message}` : String(error);
          const sanitized = sanitizeTelemetryAttributes({
            "exception.type": error instanceof Error ? error.name : "Error",
            "exception.message_redacted": rawMessage,
          });
          Object.assign(attrs, sanitized);
          statusMessage = String(sanitized["exception.type"] ?? "Error");
        },
        end(
          status: TelemetrySpanStatus = "ok",
          extraAttributes?: Record<string, unknown>,
        ): void {
          if (ended) return;
          ended = true;
          if (extraAttributes) {
            Object.assign(attrs, sanitizeTelemetryAttributes(extraAttributes));
          }
          if (status === "error") {
            statusCode = 2;
          } else if (status === "ok" && statusCode === 0) {
            statusCode = 1;
          }
          if (sampled && !closed) {
            const endMs = Math.max(startMs, Date.now());
            enqueueSpan({
              traceId,
              spanId,
              ...(parsedParent ? { parentSpanId: parsedParent.spanId } : {}),
              name: input.name,
              kind: mapSpanKind(input.kind),
              startTimeUnixNano: nowUnixNano(startMs),
              endTimeUnixNano: nowUnixNano(endMs),
              attributes: attrs,
              statusCode,
              ...(statusMessage ? { statusMessage } : {}),
            });
          }
        },
      };
    },

    recordHttpRequest(input: TelemetryHttpRequestMetricInput): void {
      const attrs = {
        "http.request.method": input.method.toUpperCase(),
        "http.route": normalizeHttpRouteTemplate(input.route),
        "http.response.status_class": toHttpStatusClass(input.statusCode),
        "prood.channel": input.channel ?? "http",
      };
      incrementCounter("prood.http.server.requests", "1", attrs, 1);
      observeHistogram(
        "prood.http.server.request.duration",
        "ms",
        attrs,
        input.durationMs,
      );
    },

    recordWorkerPhase(input: TelemetryWorkerPhaseMetricInput): void {
      const attrs = {
        "prood.worker.phase": input.phase,
        "prood.outcome": input.outcome,
      };
      incrementCounter("prood.worker.phase.runs", "1", attrs, 1);
      observeHistogram(
        "prood.worker.phase.duration",
        "ms",
        attrs,
        input.durationMs,
      );
    },

    recordOutboxDispatch(input: TelemetryOutboxDispatchMetricInput): void {
      // Audit delivery metrics always explicitly mark unsampled audit guarantee.
      const attrs = {
        "prood.outcome": input.outcome,
        "prood.audit.unsampled": true,
      };
      incrementCounter("prood.outbox.dispatches", "1", attrs, 1);
      observeHistogram(
        "prood.outbox.dispatch.duration",
        "ms",
        attrs,
        input.durationMs,
      );
    },

    getHealthSnapshot(): TelemetryHealthSnapshot {
      return {
        enabled,
        serviceName,
        tracesEndpointConfigured: tracesEndpoint !== null,
        metricsEndpointConfigured: metricsEndpoint !== null,
        sampleRate,
        queuedSpans: spanQueue.length,
        spansExported,
        spansDropped,
        metricsExported,
        metricSeriesDropped,
        exportErrors,
        lastExportError,
      };
    },

    flush,

    async shutdown(): Promise<void> {
      closed = true;
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      if (flushing) {
        await flushing.catch(() => undefined);
      }
      await flushInternal().catch(() => undefined);
    },
  };
}
