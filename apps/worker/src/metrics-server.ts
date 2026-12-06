import { createServer, type Server } from "node:http";
import type { ProodWorker } from "./worker.js";

export interface WorkerMetricsServerConfig {
  readonly host: string;
  readonly port: number;
}

export interface WorkerMetricsServerHandle {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
}

/**
 * Resolves loopback worker health/metrics listener settings from environment.
 * Returns `undefined` when `PROOD_WORKER_METRICS_PORT` is unset so workers do
 * not unexpectedly bind ports in unit tests or minimal setups.
 */
export function resolveWorkerMetricsServerConfig(
  env: NodeJS.ProcessEnv = process.env,
): WorkerMetricsServerConfig | undefined {
  const rawPort = env.PROOD_WORKER_METRICS_PORT?.trim();
  if (!rawPort) {
    return undefined;
  }
  const port = Number(rawPort);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new RangeError(
      `Invalid PROOD_WORKER_METRICS_PORT: ${rawPort} (expected integer 0..65535)`,
    );
  }
  const host = env.PROOD_WORKER_METRICS_HOST?.trim() || "127.0.0.1";
  return { host, port };
}

/**
 * Exposes `GET /healthz` and `GET /metrics` (JSON snapshot of `ProodWorkerMetrics`)
 * on a dedicated loopback HTTP listener for container healthchecks and operator
 * monitoring (docs/deployment-and-recovery.md §8.1).
 */
export async function startWorkerMetricsServer(input: {
  readonly worker: ProodWorker;
  readonly host?: string;
  readonly port: number;
}): Promise<WorkerMetricsServerHandle> {
  const host = input.host ?? "127.0.0.1";
  const server: Server = createServer((req, res) => {
    const method = (req.method ?? "GET").toUpperCase();
    const pathname = (req.url ?? "/").split("?")[0];

    res.setHeader("cache-control", "no-store");
    res.setHeader("x-content-type-options", "nosniff");

    if (method !== "GET" && method !== "HEAD") {
      res.statusCode = 405;
      res.setHeader("allow", "GET, HEAD");
      res.setHeader("content-type", "application/json; charset=utf-8");
      res.end(JSON.stringify({ error: "method_not_allowed" }));
      return;
    }

    if (pathname === "/healthz") {
      void input.worker
        .getMetrics()
        .then((metrics) => {
          res.statusCode = metrics.running ? 200 : 503;
          res.setHeader("content-type", "application/json; charset=utf-8");
          if (method === "HEAD") {
            res.end();
            return;
          }
          res.end(
            JSON.stringify({
              ok: metrics.running,
              workerId: metrics.workerId,
              running: metrics.running,
              lastError: metrics.lastError,
            }),
          );
        })
        .catch(() => {
          res.statusCode = 503;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(method === "HEAD" ? undefined : JSON.stringify({ ok: false }));
        });
      return;
    }

    if (pathname === "/metrics") {
      void input.worker
        .getMetrics()
        .then((metrics) => {
          res.statusCode = 200;
          res.setHeader("content-type", "application/json; charset=utf-8");
          if (method === "HEAD") {
            res.end();
            return;
          }
          res.end(JSON.stringify(metrics));
        })
        .catch(() => {
          res.statusCode = 500;
          res.setHeader("content-type", "application/json; charset=utf-8");
          res.end(
            method === "HEAD"
              ? undefined
              : JSON.stringify({ error: "metrics_unavailable" }),
          );
        });
      return;
    }

    res.statusCode = 404;
    res.setHeader("content-type", "application/json; charset=utf-8");
    res.end(method === "HEAD" ? undefined : JSON.stringify({ error: "not_found" }));
  });

  await new Promise<void>((resolvePromise, rejectPromise) => {
    const onError = (err: Error) => {
      server.off("listening", onListening);
      rejectPromise(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolvePromise();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(input.port, host);
  });

  const addr = server.address();
  const actualPort =
    addr && typeof addr === "object" ? addr.port : input.port;
  const hostForUrl = host.includes(":") ? `[${host}]` : host;
  const url = `http://${hostForUrl}:${actualPort}`;

  return {
    host,
    port: actualPort,
    url,
    close(): Promise<void> {
      return new Promise((resolvePromise) => {
        server.close(() => resolvePromise());
      });
    },
  };
}
