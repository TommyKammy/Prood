import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

it("discovers new authorization, audit and job conditions from source, ignoring comments and builds", () => {
  const cwd = mkdtempSync(join(tmpdir(), "prood-controls-"));
  const scan = () => JSON.parse(execFileSync(process.execPath,
    [resolve("scripts/control-inventory.mjs"), "--json"], { cwd, encoding: "utf8" }));
  try {
    for (const path of ["apps/web/src", "apps/worker/src", "apps/server/src", "packages/new/src", "packages/new/dist/src"]) {
      mkdirSync(join(cwd, path), { recursive: true });
    }
    writeFileSync(join(cwd, "packages/new/dist/src/build.ts"), "audit();");
    writeFileSync(join(cwd, "apps/worker/src/job.ts"), "function tick() { if (!enabled) return; }");
    writeFileSync(join(cwd, "apps/server/src/index.ts"), "function runNewCli() { if (bad) throw Error(); }");
    writeFileSync(join(cwd, "apps/web/src/view.ts"), "canReadProject();");
    const file = join(cwd, "packages/new/src/example.ts");
    writeFileSync(file, '// auditDenial();\nconst text = "canReadProject()"; if (text === "role") log();');
    expect(scan().counts).toEqual({ authorization: 0, audit: 0, stop: 2 });
    writeFileSync(file, 'function save() { if (!canUpdate(role)) return; repos.outbox.append(event); auditDenial(); }');
    const result = scan();
    expect(result.counts).toEqual({ authorization: 2, audit: 2, stop: 2 });
    expect(result.sites).toContainEqual(expect.objectContaining({ owner: "save", kind: "canUpdate", line: 1 }));
    expect(scan()).toEqual(result);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
