import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";

const script = resolve("scripts/audit-inventory.mjs");

it("requires audit inventory updates when event types or producers change", () => {
  execFileSync(process.execPath, [script, "--check"]);
});

it("checks concrete names even when the helper expression stays unchanged", () => {
  const cwd = mkdtempSync(join(tmpdir(), "prood-audit-inventory-"));
  const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { cwd, stdio: "pipe" });
  const source = join(cwd, "packages/events.ts");
  try {
    for (const dir of ["apps", "packages", "docs"]) mkdirSync(join(cwd, dir));
    const fixture = [
      'function write(opts: {auditAction: string}) { emit({eventType: `${opts.auditAction}.denied`}); }',
      'function deny(action: string) { emit({eventType: action + ".denied"}); }',
      'function read(eventType: string) { emit({eventType}); }',
      'write({auditAction: "project.cycle.create"});',
      'deny("approval.answer");',
      'read("task.activity.read.denied");',
      'const RESULT_EVENT_MAP = { ok: "automation.applied" } as const;',
      'emit({eventType: RESULT_EVENT_MAP[result]});',
    ].join("\n");
    writeFileSync(source, fixture);
    run();
    const table = readFileSync(join(cwd, "docs/audit-inventory.md"), "utf8");
    for (const name of ["project.cycle.create.denied", "approval.answer.denied",
      "task.activity.read.denied", "automation.applied"]) {
      expect(table).toContain("| `" + name + "` |");
    }
    run("--check");
    writeFileSync(source, fixture + 'write({auditAction: flag ? "project.cycle.create" : "project.cycle.extend"});');
    expect(() => run("--check")).toThrow(/project\.cycle\.extend\.denied/);
    run();
    expect(readFileSync(join(cwd, "docs/audit-inventory.md"), "utf8")).toContain("| `project.cycle.extend.denied` |");
    writeFileSync(source, fixture.replace('ok: "automation.applied"', 'ok: "automation.applied", skip: "automation.skipped"'));
    expect(() => run("--check")).toThrow(/automation\.skipped/);
    // A same-named local helper is unrelated. A const alias still emits real events.
    writeFileSync(source, fixture + [
      'function unrelated() { function deny(value: string) {} deny(input.value); }',
      'const alias = deny; alias("approval.withdraw");',
      'emit({["eventType"]: "approval.computed"});',
    ].join("\n"));
    run();
    const scoped = readFileSync(join(cwd, "docs/audit-inventory.md"), "utf8");
    expect(scoped).toContain("| `approval.withdraw.denied` |");
    expect(scoped).toContain("| `approval.computed` |");
    writeFileSync(source, fixture + "register(deny);");
    expect(() => run()).toThrow(/cannot enumerate/);
    writeFileSync(source, fixture + "const OTHER_EVENT_MAP = { extra: request.eventType };");
    expect(() => run()).toThrow(/request\.eventType/);
    writeFileSync(source, fixture + "deny(request.action);");
    expect(() => run()).toThrow(/request.action/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);
