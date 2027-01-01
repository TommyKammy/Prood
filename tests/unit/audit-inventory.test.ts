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

it("detects reassigned map values and constant bindings even when the event set is unchanged", () => {
  const cwd = mkdtempSync(join(tmpdir(), "prood-audit-links-"));
  const run = (...args: string[]) => execFileSync(process.execPath, [script, ...args], { cwd, stdio: "pipe" });
  try {
    for (const dir of ["apps", "packages", "docs"]) mkdirSync(join(cwd, dir));
    const source = join(cwd, "packages/events.ts");
    const fixture = [
      'const SAVE_EVENT_TYPE = "record.saved";',
      'const RESULT_EVENT_MAP = { ok: "record.saved", skip: "record.skipped" } as const;',
      'emit({eventType: SAVE_EVENT_TYPE});',
      'emit({eventType: RESULT_EVENT_MAP[result]});',
      'emit({eventType: input.eventType});',
    ].join("\n");
    writeFileSync(source, fixture);
    run();
    const table = readFileSync(join(cwd, "docs/audit-inventory.md"), "utf8");
    expect(table).toContain("定数 → record.saved");
    expect(table).toContain("ok → record.saved、skip → record.skipped");
    expect(table).toContain("値の受け渡し");
    writeFileSync(source, fixture.replace('SAVE_EVENT_TYPE = "record.saved"', 'SAVE_EVENT_TYPE = "record.skipped"'));
    expect(() => run("--check")).toThrow(/SAVE_EVENT_TYPE/);
    writeFileSync(source, fixture.replace('ok: "record.saved", skip: "record.skipped"',
      'ok: "record.skipped", skip: "record.saved"'));
    expect(() => run("--check")).toThrow(/RESULT_EVENT_MAP/);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 15000);

it("distinguishes audit producers from other consumers and resolves automation branches", () => {
  const rows = JSON.parse(execFileSync(process.execPath, [script, "--origins"], {
    encoding: "utf8", maxBuffer: 8 * 1024 * 1024,
  })) as Array<{ event: string; purpose: string; sources: { usage: string; fn?: string }[] }>;
  expect(rows.filter(row => row.purpose === "unclassified")).toEqual([]);
  const find = (event: string) => rows.find(row => row.event === event);
  for (const op of ["preview", "preview_resume", "check_grants"]) {
    expect(find("automation.rule." + op)?.purpose).toBe("declaration");
  }
  expect(find("automation.rule.stop")?.purpose).toBe("audit");
  expect(find("task.removed")?.purpose).toBe("realtime");
  expect(find("operation.requested")?.purpose).toBe("delivery");
  for (const event of ["comment.created", "task.activity"]) expect(find(event)?.purpose).toBe("display");
  expect(find("approval.decision.committed")?.purpose).toBe("audit");
  const producers = (event: string) => find(event)?.sources.filter(s => s.usage === "audit").map(s => s.fn);
  expect(producers("automation.prepared")).toEqual(["prepareAutomation"]);
  expect(producers("automation.applied")).toEqual(["executeAutomation"]);
  expect(producers("automation.undo")).toEqual(["decideAutomation"]);
});
