// Opt-in instrumentation. Used by the isolated evidence run, never by the production build.
import { nativePairs } from "./mutation-race.mjs";
import { defineConfig } from "vitest/config";

const record = `
import { expect as traceExpect } from "vitest";
import { appendFileSync as writeTrace } from "node:fs";
import { relative as traceRelative } from "node:path";
function traceMutation(route, status, auditType = undefined) {
  const { testPath, currentTestName } = traceExpect.getState();
  if (!testPath || !currentTestName) return;
  const file = traceRelative(process.cwd(), testPath);
  writeTrace(process.env.PROOD_TRACE_DIR + "/" + process.env.PROOD_TEST_DB + "-" + process.pid + ".jsonl",
    JSON.stringify([route, status, file, currentTestName, ...(auditType !== undefined ? [auditType] : [])]) + "\\n");
}
`;

const racing = Boolean(process.env.PROOD_RACE_PLAN);
const raceHelpers = `
import { readFileSync as readRacePlan } from "node:fs";
const raceTargets = JSON.parse(readRacePlan(process.env.PROOD_RACE_PLAN, "utf8"));
const raceNative = new Set(${JSON.stringify([...nativePairs.keys()])});
const raceCounts = new Map();
function raceFlags(body) {
  if (typeof body === "string") body = JSON.parse(body);
  const flags = {};
  for (const key of ["idempotentReplay", "replayed", "deleted", "changed", "alreadyDeleted", "restored"]) {
    if (typeof body?.[key] === "boolean") flags[key] = body[key];
  }
  return flags;
}
function preferSecond(a, b) {
  return a.idempotentReplay || a.replayed || b.changed || b.deleted || b.restored;
}
function selectedRace(route) {
  const { testPath, currentTestName } = traceExpect.getState();
  if (!testPath || !currentTestName) return false;
  const key = JSON.stringify([route, traceRelative(process.cwd(), testPath), currentTestName]);
  if (!Object.hasOwn(raceTargets, key)) return false;
  const n = (raceCounts.get(key) ?? 0) + 1;
  raceCounts.set(key, n);
  return raceTargets[key] === n;
}
`;

export default defineConfig({
  plugins: [{
    name: "mutation-trace",
    enforce: "pre",
    transform(code, id) {
      function inject(start, before, end = "", after = "") {
        const pos = code.indexOf(start);
        if (pos < 0 || code.lastIndexOf(start) !== pos) reviewHook();
        const offset = pos + start.length;
        const stop = end ? code.indexOf(end, offset) : offset;
        if (stop < 0) reviewHook();
        return record + (racing ? raceHelpers : "") + code.slice(0, offset) + before + code.slice(offset, stop) + after + code.slice(stop);
      }
      function reviewHook() { throw Error("Review mutation trace hook for " + id); }
      if (id.endsWith("/tests/contracts/rejected-write.ts")) {
        return inject("const before = await mutationState(db, targets);", `
          const guardId = crypto.randomUUID();
          traceMutation("guard:start", guardId);
        `, "  };", `
          traceMutation("guard:verified", guardId, expected === null ? false : expected?.event_type);
        `);
      }
      if (id.endsWith("/apps/server/dist/app.js")) {
        if (racing) return inject("const app = new Hono();", `
          const replicas = new WeakSet();
          app.use("*", async (c, next) => {
            const route = c.req.method + " " + c.req.matchedRoutes.at(-1)?.path;
            if (replicas.has(c.req.raw)) return next();
            if (!selectedRace(route)) {
              await next();
              if (raceNative.has(route)) traceMutation(route, c.res.status);
              return;
            }
            const copy = c.req.raw.clone();
            replicas.add(copy);
            const [, second] = await Promise.all([next(), app.fetch(copy, c.env)]);
            const first = c.res;
            const flags = first.ok && second.ok
              ? await Promise.all([first, second].map(async r => raceFlags(await r.clone().json())))
              : [];
            traceMutation(route, [first.status, second.status, ...flags]);
            if (second.ok && (!first.ok || preferSecond(...flags))) c.res = second;
          });
        `);
        return inject("const app = new Hono();", `
          app.use("*", async (c, next) => {
            await next();
            if ((process.env.PROOD_TRACE_READS === "1" && c.req.method === "GET") || ["POST", "PATCH", "PUT", "DELETE"].includes(c.req.method)) {
              traceMutation(c.req.method + " " + c.req.routePath, c.res.status);
            }
          });
        `);
      }
      if (id.endsWith("/packages/integrations/mcp-sdk/dist/tool-registry.js")) {
        if (racing) return inject("execute: async (args, sessionAuth) => {", "const run = async (args) => {",
          "\n            },\n        });", `
          };
          const route = "MCP " + meta.name;
          if (!selectedRace(route)) return run(args);
          const pair = await Promise.allSettled([run(structuredClone(args)), run(args)]);
          const flags = pair.every(r => r.status === "fulfilled") ? pair.map(r => raceFlags(r.value)) : [];
          traceMutation(route, [...pair.map(r => r.status === "fulfilled" ? 200 : r.reason.status ?? "error"), ...flags]);
          if (flags.length && preferSecond(...flags)) return pair[1].value;
          const winner = pair.find(r => r.status === "fulfilled");
          if (!winner) throw pair[0].reason;
          return winner.value;`);
        return inject("execute: async (args, sessionAuth) => {", "return (async () => {",
          "\n            },\n        });", `
          })().then(value => {
            if (process.env.PROOD_TRACE_READS === "1" || !def.annotations.readOnlyHint) traceMutation("MCP " + meta.name, 200);
            return value;
          }, error => {
            if (process.env.PROOD_TRACE_READS === "1" || !def.annotations.readOnlyHint) traceMutation("MCP " + meta.name, error.status ?? "error");
            throw error;
          });`);
      }
    },
  }],
  test: {
    server: { deps: { inline: [/apps\/server\/dist/, /integrations\/mcp-sdk\/dist/] } },
    include: ["tests/contracts/**/*.test.ts"],
    exclude: ["tests/contracts/**/*.sla.test.ts"],
    testTimeout: 15000,
  },
});
