// Opt-in instrumentation. Never loaded by the production build or regular CI.
import { defineConfig } from "vitest/config";

const record = `
import { expect as traceExpect } from "vitest";
import { appendFileSync as writeTrace } from "node:fs";
import { relative as traceRelative } from "node:path";
function traceMutation(route, status) {
  const { testPath, currentTestName } = traceExpect.getState();
  if (!testPath || !currentTestName) return;
  const file = traceRelative(process.cwd(), testPath);
  writeTrace(process.env.PROOD_TRACE_DIR + "/" + process.env.PROOD_TEST_DB + "-" + process.pid + ".jsonl",
    JSON.stringify([route, status, file, currentTestName]) + "\\n");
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
        return record + code.slice(0, offset) + before + code.slice(offset, stop) + after + code.slice(stop);
      }
      function reviewHook() { throw Error("Review mutation trace hook for " + id); }
      if (id.endsWith("/tests/contracts/rejected-write.ts")) {
        return inject("const before = await mutationState(db, targets);", `
          const guardId = crypto.randomUUID();
          traceMutation("guard:start", guardId);
        `, "  };", `
          traceMutation("guard:verified", guardId);
        `);
      }
      if (id.endsWith("/apps/server/dist/app.js")) {
        return inject("const app = new Hono();", `
          app.use("*", async (c, next) => {
            await next();
            if (["POST", "PATCH", "PUT", "DELETE"].includes(c.req.method)) {
              traceMutation(c.req.method + " " + c.req.routePath, c.res.status);
            }
          });
        `);
      }
      if (id.endsWith("/packages/integrations/mcp-sdk/dist/tool-registry.js")) {
        return inject("execute: async (args, sessionAuth) => {", "return (async () => {",
          "\n            },\n        });", `
          })().then(value => {
            if (!def.annotations.readOnlyHint) traceMutation("MCP " + meta.name, 200);
            return value;
          }, error => {
            if (!def.annotations.readOnlyHint) traceMutation("MCP " + meta.name, error.status ?? "error");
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
