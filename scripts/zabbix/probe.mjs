// Test fixture only. Runs inside a disposable, internal Docker network.
// The Worker and API share this container's loopback, never a published port.
import { createServer } from "node:http";
import { readFileSync, writeFileSync } from "node:fs";

if (process.env.PROOD_ISOLATED_ZABBIX !== "1") {
  throw Error("Run via smoke.mjs in a fresh test network only");
}

let requests = 0;
let errors = 0;
let receivedAt = 0;
writeFileSync("/tmp/prood-probe.pid", String(process.pid));

async function read(port, path) {
  try {
    const r = await fetch("http://127.0.0.1:" + port + path, {
      signal: AbortSignal.timeout(1200),
    });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

async function snapshot() {
  const [api, worker, m] = await Promise.all([
    read(3000, "/healthz"), read(9091, "/healthz"), read(9091, "/metrics"),
  ]);
  const values = {
    api: Number(api?.status === "ok"),
    worker: Number(worker?.ok === true),
    collection: Number(!!m),
    requests,
    errors,
    otlp: Number(Date.now() - receivedAt < 10000),
  };
  // Omit missing fields so that dependent items keep their previous value.
  if (worker?.poll) values.poll = worker.poll.overdueSeconds;
  if (m) {
    if (m.outbox) {
      const age = m.outbox.oldestUndeliveredAgeSeconds;
      values.auditAge = age === null && m.outbox.undelivered === 0 ? 0 : age;
      values.auditFailure = m.outbox.failed;
    }
    for (const key of ["automation", "schedules", "email"]) {
      if (m[key] && "oldestDueAgeSeconds" in m[key]) {
        values[key + "Age"] = m[key].oldestDueAgeSeconds ?? 0;
      }
    }
    values.held = m.automation?.unknown;
    values.deliveryFailure = m.automation?.failed;
    values.scheduleFailure = m.counters?.scheduleJobsFailed;
    values.emailFailure = m.email?.failed;
    values.aiExpired = m.ai?.expiredInFlight;
    values.aiFailure = m.ai?.failed;
  }
  return Object.fromEntries(Object.entries(values).filter(([, value]) =>
    Number.isSafeInteger(value) && value >= 0));
}

async function body(req) {
  let data = "";
  for await (const chunk of req) {
    data += chunk;
    if (data.length > 1048576) throw Error("oversize");
  }
  return data;
}

// Only the API process sends OTLP in this test. Keep aggregate counters only.
createServer(async (req, res) => {
  try {
    if (req.url !== "/v1/metrics") return res.writeHead(404).end();
    const payload = JSON.parse(await body(req));
    for (const resource of payload.resourceMetrics) {
      for (const scope of resource.scopeMetrics) {
        for (const metric of scope.metrics) {
          if (metric.name !== "prood.http.server.requests") continue;
          let total = 0, failed = 0;
          for (const p of metric.sum.dataPoints) {
            const attr = Object.fromEntries(p.attributes.map(a => [a.key, a.value.stringValue]));
            if (["/healthz", "/api/v1/health"].includes(attr["http.route"])) continue;
            total += Number(p.asInt);
            if (attr["http.response.status_class"] === "5xx") failed += Number(p.asInt);
          }
          requests = total;
          errors = failed;
          receivedAt = Date.now();
        }
      }
    }
    res.end("{}");
  } catch {
    res.writeHead(400).end();
  }
}).listen(4318, "127.0.0.1");

createServer(async (req, res) => {
  try {
    if (req.url !== "/snapshot") return res.writeHead(404).end();
    const values = await snapshot();
    // No HTTP write endpoint for test inputs. Only the runner sets these.
    const fixture = JSON.parse(readFileSync("/tmp/fixture.json", "utf8"));
    if (fixture.loss) return res.end(JSON.stringify({ collection: 0 }));
    res.end(JSON.stringify({ ...values, ...fixture }));
  } catch {
    res.writeHead(500).end();
  }
}).listen(8081, "0.0.0.0");
