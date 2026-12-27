import type { TelemetryPrimitiveValue } from "@prood/domain";

export type OtelFetch = (
  input: string,
  init?: RequestInit,
) => Promise<Response>;

export interface OtlpKeyValue {
  key: string;
  value:
    | { stringValue: string }
    | { intValue: string }
    | { doubleValue: number }
    | { boolValue: boolean };
}

export interface RecordedOtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: Record<string, TelemetryPrimitiveValue>;
  statusCode: number;
  statusMessage?: string;
}

export interface CounterSeriesSnapshot {
  name: string;
  unit: string;
  points: ReadonlyArray<{
    attributes: Record<string, TelemetryPrimitiveValue>;
    value: number;
    startTimeUnixNano: string;
    timeUnixNano: string;
  }>;
}

export interface HistogramSeriesSnapshot {
  name: string;
  unit: string;
  bounds: readonly number[];
  points: ReadonlyArray<{
    attributes: Record<string, TelemetryPrimitiveValue>;
    count: number;
    sum: number;
    bucketCounts: readonly number[];
    startTimeUnixNano: string;
    timeUnixNano: string;
  }>;
}

export function encodeOtlpAttributes(
  attrs: Record<string, TelemetryPrimitiveValue>,
): OtlpKeyValue[] {
  const entries: OtlpKeyValue[] = [];
  for (const [key, value] of Object.entries(attrs)) {
    if (typeof value === "string") {
      entries.push({ key, value: { stringValue: value } });
    } else if (typeof value === "boolean") {
      entries.push({ key, value: { boolValue: value } });
    } else if (typeof value === "number" && Number.isFinite(value)) {
      if (Number.isInteger(value)) {
        entries.push({ key, value: { intValue: String(value) } });
      } else {
        entries.push({ key, value: { doubleValue: value } });
      }
    }
  }
  return entries;
}

export function buildOtlpTracesPayload(
  serviceName: string,
  spans: readonly RecordedOtlpSpan[],
): Record<string, unknown> {
  return {
    resourceSpans: [
      {
        resource: {
          attributes: encodeOtlpAttributes({ "service.name": serviceName }),
        },
        scopeSpans: [
          {
            scope: {
              name: "@prood/integration-otel",
              version: "0.0.1",
            },
            spans: spans.map((span) => ({
              traceId: span.traceId,
              spanId: span.spanId,
              ...(span.parentSpanId ? { parentSpanId: span.parentSpanId } : {}),
              name: span.name,
              kind: span.kind,
              startTimeUnixNano: span.startTimeUnixNano,
              endTimeUnixNano: span.endTimeUnixNano,
              attributes: encodeOtlpAttributes(span.attributes),
              status: {
                code: span.statusCode,
                ...(span.statusMessage ? { message: span.statusMessage } : {}),
              },
            })),
          },
        ],
      },
    ],
  };
}

export function buildOtlpMetricsPayload(
  serviceName: string,
  counters: readonly CounterSeriesSnapshot[],
  histograms: readonly HistogramSeriesSnapshot[],
): Record<string, unknown> {
  const metrics: Array<Record<string, unknown>> = [];

  for (const counter of counters) {
    if (counter.points.length === 0) continue;
    metrics.push({
      name: counter.name,
      unit: counter.unit,
      sum: {
        aggregationTemporality: 2,
        isMonotonic: true,
        dataPoints: counter.points.map((pt) => ({
          attributes: encodeOtlpAttributes(pt.attributes),
          startTimeUnixNano: pt.startTimeUnixNano,
          timeUnixNano: pt.timeUnixNano,
          asInt: String(Math.trunc(pt.value)),
        })),
      },
    });
  }

  for (const hist of histograms) {
    if (hist.points.length === 0) continue;
    metrics.push({
      name: hist.name,
      unit: hist.unit,
      histogram: {
        aggregationTemporality: 2,
        dataPoints: hist.points.map((pt) => ({
          attributes: encodeOtlpAttributes(pt.attributes),
          startTimeUnixNano: pt.startTimeUnixNano,
          timeUnixNano: pt.timeUnixNano,
          count: String(pt.count),
          sum: pt.sum,
          explicitBounds: [...hist.bounds],
          bucketCounts: pt.bucketCounts.map((c) => String(c)),
        })),
      },
    });
  }

  return {
    resourceMetrics: [
      {
        resource: {
          attributes: encodeOtlpAttributes({ "service.name": serviceName }),
        },
        scopeMetrics: [
          {
            scope: {
              name: "@prood/integration-otel",
              version: "0.0.1",
            },
            metrics,
          },
        ],
      },
    ],
  };
}

export async function postOtlpJson(input: {
  endpoint: string;
  headers: Readonly<Record<string, string>>;
  timeoutMs: number;
  payload: Record<string, unknown>;
  fetchImpl?: OtelFetch;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const fetchFn = input.fetchImpl ?? (globalThis.fetch as OtelFetch);
  if (typeof fetchFn !== "function") {
    return { ok: false, error: "fetch_unavailable" };
  }
  const signal =
    typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
      ? AbortSignal.timeout(input.timeoutMs)
      : undefined;
  try {
    const response = await fetchFn(input.endpoint, {
      method: "POST",
      headers: {
        ...input.headers,
        "content-type": "application/json",
      },
      body: JSON.stringify(input.payload),
      ...(signal ? { signal } : {}),
      redirect: "error",
    });
    try {
      if (!response.ok) {
        return { ok: false, error: `http_${response.status}` };
      }
      return { ok: true };
    } finally {
      await response.body?.cancel?.().catch(() => undefined);
    }
  } catch (error) {
    const msg = error instanceof Error ? error.name || error.message : "export_failed";
    return { ok: false, error: msg.slice(0, 120) };
  }
}
