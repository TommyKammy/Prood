import { createNoopTelemetryPort, type TelemetryPort } from "@prood/application";
import type { OtelFetch } from "./otlp-exporter.js";
import { createOtelTelemetry, type OtelTelemetryConfig } from "./telemetry.js";

function appendOtlpPath(baseUrl: string, suffix: "/v1/traces" | "/v1/metrics"): string {
  const trimmed = baseUrl.trim().replace(/\/+$/, "");
  if (trimmed.endsWith(suffix)) {
    return trimmed;
  }
  return `${trimmed}${suffix}`;
}

export function parseOtlpHeaders(
  raw: string | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!raw) {
    return headers;
  }
  for (const part of raw.split(",")) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) {
      continue;
    }
    const key = part.slice(0, eqIndex).trim().toLowerCase();
    const rawValue = part.slice(eqIndex + 1).trim();
    if (!key || !rawValue || /[\r\n]/.test(key)) {
      continue;
    }
    let decodedValue: string;
    try {
      decodedValue = decodeURIComponent(rawValue);
    } catch {
      decodedValue = rawValue;
    }
    if (/[\r\n]/.test(decodedValue)) {
      continue;
    }
    headers[key] = decodedValue;
  }
  return headers;
}

export function resolveOtelConfigFromEnv(
  env: Record<string, string | undefined> = {},
  options?: { defaultServiceName?: string; fetchImpl?: OtelFetch },
): OtelTelemetryConfig {
  const disabledRaw = env.OTEL_SDK_DISABLED?.trim().toLowerCase();
  const sdkDisabled = disabledRaw === "true" || disabledRaw === "1";

  const serviceName =
    env.OTEL_SERVICE_NAME?.trim() ||
    options?.defaultServiceName ||
    "prood";

  const baseEndpoint = env.OTEL_EXPORTER_OTLP_ENDPOINT?.trim() || "";
  const tracesEndpoint =
    env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT?.trim() ||
    (baseEndpoint ? appendOtlpPath(baseEndpoint, "/v1/traces") : null);
  const metricsEndpoint =
    env.OTEL_EXPORTER_OTLP_METRICS_ENDPOINT?.trim() ||
    (baseEndpoint ? appendOtlpPath(baseEndpoint, "/v1/metrics") : null);

  const timeoutRaw = Number(env.OTEL_EXPORTER_OTLP_TIMEOUT_MS);
  const timeoutMs =
    Number.isFinite(timeoutRaw) && timeoutRaw >= 50
      ? Math.min(30_000, Math.trunc(timeoutRaw))
      : 2000;

  const samplerRaw = Number(env.OTEL_TRACES_SAMPLER_ARG);
  const sampleRate =
    Number.isFinite(samplerRaw) && samplerRaw >= 0 && samplerRaw <= 1
      ? samplerRaw
      : 1;

  const intervalRaw = Number(env.PROOD_OTEL_EXPORT_INTERVAL_MS);
  const exportIntervalMs =
    Number.isFinite(intervalRaw) && intervalRaw > 0
      ? Math.trunc(intervalRaw)
      : 5000;

  return {
    enabled: !sdkDisabled && Boolean(tracesEndpoint || metricsEndpoint),
    serviceName,
    tracesEndpoint,
    metricsEndpoint,
    headers: parseOtlpHeaders(env.OTEL_EXPORTER_OTLP_HEADERS),
    timeoutMs,
    sampleRate,
    exportIntervalMs,
    ...(options?.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
  };
}

export function createOtelTelemetryFromEnv(
  env: Record<string, string | undefined> = {},
  options?: { defaultServiceName?: string; fetchImpl?: OtelFetch },
): TelemetryPort {
  const config = resolveOtelConfigFromEnv(env, options);
  if (!config.enabled) {
    return createNoopTelemetryPort(config.serviceName);
  }
  return createOtelTelemetry(config);
}
