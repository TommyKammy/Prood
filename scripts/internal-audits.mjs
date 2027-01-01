const work = "work-items-outbox";
const compound = "stage4-23b-compound-actions";
export const checks = [
  ["i1b-change-set-u02", "refuses the entire approved change set after a change to membership",
    ["approval.cancel.denied", "operation.cancel.denied", "approval.operation.execute.denied"]],
  ["i1a-u01-due-change-http", "audits denied command lookup (external)", ["approval.command.read.denied"]],
  ["i1a-u01-due-change-http", "audits denied command lookup (foreign)", ["approval.command.read.denied"]],
  ["p1-01-draflow-conformance", "marks stale operations", ["operation.execute.denied"]],
  [work, "pins both subscribers", ["automation.denied"]],
  [work, "commits automation receipts", ["task.manual", "automation.keep", "automation.skipped",
    "automation.applied", "automation.prepared", "automation.review"]],
  [compound, "executes compound actions", ["automation.http.succeeded"]],
  [compound, "conditionally compensates", ["automation.undo"]],
  [compound, "allocates issue keys for automation", ["automation.http.failed"]],
  ["phase24-automation-visual", "supports move_section", ["automation.notification.sent"]],
];
export const file = name => "tests/contracts/" + name + ".test.ts";

export function verifyInternal(report, rows) {
  if (!report.success || report.numFailedTests) throw Error("Incomplete internal audit run");
  for (const [name, title] of checks) {
    const suite = report.testResults.find(r => r.name.endsWith("/" + file(name)));
    const cases = suite?.assertionResults.filter(t => t.title.startsWith(title));
    if (cases?.length !== 1 || cases[0].status !== "passed") throw Error("Missing passing test: " + title);
  }
  const internal = new Set();
  for (const [name, , events] of checks) {
    for (const event of events) {
      const row = rows.find(r => r.event === event);
      if (row?.purpose !== "audit" || row.operations.length || !row.references.some(ref => ref.file === file(name)))
        throw Error("Review internal audit reference: " + event + " in " + name);
      internal.add(event);
    }
  }
  return [...internal].sort();
}

// The raw backlog also contains non-audit rows. Keep it intact for the baseline
// comparison and reconcile purposes independently against the generated inventory.
export function assessAudits(audits, origins, reports) {
  const purposes = new Map(origins.map(row => [row.event, row.purpose]));
  if (purposes.size !== origins.length || purposes.size !== audits.length ||
      new Set(audits.map(row => row.event)).size !== audits.length)
    throw Error("Mismatched audit inventory");
  const expected = [...new Set(checks.flatMap(([, , events]) => events))].sort();
  if (reports) {
    for (const db of ["sqlite", "postgres"]) {
      if (JSON.stringify(reports[db]?.internalAudits) !== JSON.stringify(expected))
        throw Error("Missing or stale internal audit evidence: " + db);
    }
  }
  const separate = { declaration: 0, display: 0, delivery: 0, realtime: 0, expression: 0 };
  const internal = new Set(expected);
  const unlinked = [];
  let linked = 0;
  for (const { event, operations } of audits) {
    const purpose = purposes.get(event);
    if (purpose === "audit") {
      if (operations.length) linked++;
      else if (!internal.delete(event)) unlinked.push(event);
    } else {
      if (operations.length || !Object.hasOwn(separate, purpose))
        throw Error("Review audit purpose: " + event);
      separate[purpose]++;
    }
  }
  if (internal.size) throw Error("Unexpected internal audit classification: " + [...internal].join(", "));
  return {
    total: linked + expected.length + unlinked.length,
    linked, internal: expected.length, pairedInternal: reports ? expected.length : null,
    separate, unlinked,
  };
}
