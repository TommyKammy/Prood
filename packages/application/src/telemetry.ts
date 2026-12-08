export type TelemetrySpanKind = "server" | "client" | "internal" | "consumer" | "producer";

export type TelemetrySpanStatus = "unset" | "ok" | "error";

export interface TelemetryStartSpanInput {
  name: string;
  kind?: TelemetrySpanKind;
  parentTraceparent?: string | null;
  correlationId?: string | null;
  operationId?: string | null;
  attributes?: Record<string, unknown>;
}

export interface TelemetrySpanHandle {
  readonly traceId: string;
  readonly spanId: string;
  readonly sampled: boolean;
  readonly traceparent: string;
  setAttribute(key: string, value: unknown): void;
  recordException(error: unknown): void;
  end(status?: TelemetrySpanStatus, attributes?: Record<string, unknown>): void;
}

export interface TelemetryHttpRequestMetricInput {
  method: string;
  route: string;
  statusCode: number;
  durationMs: number;
  channel?: "http" | "mcp" | "webhook";
}

export interface TelemetryWorkerPhaseMetricInput {
  phase: string;
  outcome: "ok" | "error";
  durationMs: number;
  processedCount?: number;
}

export interface TelemetryOutboxDispatchMetricInput {
  outcome: "delivered" | "failed" | "lease_lost";
  durationMs: number;
}

export interface TelemetryHealthSnapshot {
  enabled: boolean;
  serviceName: string;
  tracesEndpointConfigured: boolean;
  metricsEndpointConfigured: boolean;
  sampleRate: number;
  queuedSpans: number;
  spansExported: number;
  spansDropped: number;
  metricsExported: number;
  metricSeriesDropped?: number;
  exportErrors: number;
  lastExportError: string | null;
}

/**
 * Pure Web-Standard OpenTelemetry port so `@prood/application`, `apps/server`,
 * and `apps/worker` never depend on Node-specific exporter internals or let
 * Collector outages affect business operations or unsampled audit recording.
 */
export interface TelemetryPort {
  startSpan(input: TelemetryStartSpanInput): TelemetrySpanHandle;
  recordHttpRequest(input: TelemetryHttpRequestMetricInput): void;
  recordWorkerPhase(input: TelemetryWorkerPhaseMetricInput): void;
  recordOutboxDispatch(input: TelemetryOutboxDispatchMetricInput): void;
  getHealthSnapshot?(): TelemetryHealthSnapshot;
  flush?(): Promise<void>;
  shutdown?(): Promise<void>;
}

const NOOP_SPAN: TelemetrySpanHandle = {
  traceId: "00000000000000000000000000000000",
  spanId: "0000000000000000",
  sampled: false,
  traceparent: "00-00000000000000000000000000000000-0000000000000000-00",
  setAttribute() {},
  recordException() {},
  end() {},
};

export function createNoopTelemetryPort(
  serviceName = "prood",
): TelemetryPort {
  return {
    startSpan() {
      return NOOP_SPAN;
    },
    recordHttpRequest() {},
    recordWorkerPhase() {},
    recordOutboxDispatch() {},
    getHealthSnapshot(): TelemetryHealthSnapshot {
      return {
        enabled: false,
        serviceName,
        tracesEndpointConfigured: false,
        metricsEndpointConfigured: false,
        sampleRate: 0,
        queuedSpans: 0,
        spansExported: 0,
        spansDropped: 0,
        metricsExported: 0,
        metricSeriesDropped: 0,
        exportErrors: 0,
        lastExportError: null,
      };
    },
    async flush() {},
    async shutdown() {},
  };
}
