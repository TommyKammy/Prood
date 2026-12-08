export {
  buildOtlpMetricsPayload,
  buildOtlpTracesPayload,
  encodeOtlpAttributes,
  postOtlpJson,
  type CounterSeriesSnapshot,
  type HistogramSeriesSnapshot,
  type OtelFetch,
  type OtlpKeyValue,
  type RecordedOtlpSpan,
} from "./otlp-exporter.js";

export {
  createOtelTelemetry,
  type OtelTelemetryConfig,
} from "./telemetry.js";

export {
  createOtelTelemetryFromEnv,
  parseOtlpHeaders,
  resolveOtelConfigFromEnv,
} from "./env.js";
