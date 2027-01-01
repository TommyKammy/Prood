import { relative } from "node:path";

// V8's mapped statement starts are line observations, not proof of either
// branch, and not a count of independently exercised business policies.
export function lineEvidence(sites, coverage) {
  const lines = new Map();
  for (const [file, data] of Object.entries(coverage)) {
    const mapped = new Map();
    for (const [id, range] of Object.entries(data.statementMap)) {
      const line = range.start.line;
      mapped.set(line, (mapped.get(line) ?? 0) + data.s[id]);
    }
    lines.set(relative(process.cwd(), file), mapped);
  }
  const counts = {};
  for (const { path, line, category } of sites) {
    const row = counts[category] ??= { observed: 0, notObserved: 0, unmapped: 0 };
    const hits = lines.get(path)?.get(line);
    if (hits === undefined) row.unmapped++;
    else if (hits > 0) row.observed++;
    else row.notObserved++;
  }
  return counts;
}

export function pairedResults(reports, revision, registered) {
  for (const db of ["sqlite", "postgres"]) {
    const result = reports[db];
    if (!result || result.db !== db || !revision || result.revision !== revision ||
        result.passed <= 0 || !Number.isSafeInteger(result.passed) ||
        !result.branches?.covered || JSON.stringify(result.registered) !== JSON.stringify(registered))
      throw Error("Incomplete or stale control report: " + db);
  }
  return reports;
}

// Only a single operation between the before snapshot and a successful DB
// comparison can receive attribution. Never infer an assertion from a response alone.
export function normalizedCase(title, db) {
  return title.replace(" (" + db + ") > ", " (DB) > ").replace(" [" + db + "] > ", " [DB] > ");
}

export function pairedAudits(row, code) {
  return (row.sqlite[code]?.audits ?? []).filter(left =>
    row.postgres[code]?.audits?.some(right => left.file === right.file && left.event === right.event &&
      normalizedCase(left.title, "sqlite") === normalizedCase(right.title, "postgres")));
}

export function compareObservations(rows) {
  const paired = (row, predicate) => [row.sqlite, row.postgres].every(db =>
    Object.keys(db).some(code => predicate(Number(code))));
  const success = code => code >= 200 && code < 300;
  const summarize = group => ({
    registrations: group.length,
    observed: group.filter(row => paired(row, () => true)).length,
    success: group.filter(row => paired(row, success)).length,
    successAndForbidden: group.filter(row => paired(row, success) && paired(row, code => code === 403)).length,
    ...Object.fromEntries([[401, "unauthorized"], [403, "forbidden"], [404, "hidden"], [429, "rateLimited"]].flatMap(([code, name]) => [
      [name + "StateAndAudit", group.filter(row => pairedAudits(row, code).length).length],
      [name + "StateCompared", group.filter(row => row.sqlite[code]?.stateCompared && row.postgres[code]?.stateCompared).length],
    ])),
  });
  return { total: summarize(rows), byCategory: Object.fromEntries(
    Object.entries(Object.groupBy(rows, row => row.category)).map(([key, group]) => [key, summarize(group)])) };
}

export function attributeObservations(records, passed, lookup, db, onCall) {
  const active = new Map();
  let observed = 0;
  for (const [key, code, file, title, auditType] of records) {
    const test = JSON.stringify([file, title]);
    if (!passed.has(test)) continue;
    const guard = active.get(test);
    if (key === "guard:start") {
      active.set(test, { id: code, calls: [] });
    } else if (key === "guard:verified") {
      if (!guard || guard.id !== code) {
        active.delete(test);
        continue;
      }
      // U-01 authedFetch creates the fixture session before the business call.
      // The MCP SDK records the tool, then its successful HTTP envelope.
      // Match only these exact pairs and only after an explicit audit check.
      const [first, second] = guard.calls;
      let call = guard.calls.length === 1 ? first : undefined;
      if (guard.calls.length === 2) {
        if (auditType && file === "tests/contracts/i1a-u01-due-change-http.test.ts" &&
            first.key === "POST /api/auth/*" && first.code === 200 &&
            (lookup.get(second.key)?.category === "http-write" ||
              (second.key === "GET /api/v1/tasks/:taskRef/due-change-requests" && second.code === 404))) call = second;
        // false is an explicit zero-event comparison; undefined is unverified.
        if ((auditType || auditType === false) && file === "tests/contracts/mcp-sdk-parity.test.ts" &&
            lookup.get(first.key)?.category === "mcp-write" &&
            second.key === "POST /mcp" && second.code === 200) call = first;
      }
      // These SDK clients connect just before their first tool call. The SSE
      // handshake can finish inside the guard. Never discard unrelated requests.
      const tool = file === "tests/contracts/atomic-start-task.test.ts" ? "MCP start_task"
        : file === "tests/contracts/i1b-change-set-u02.test.ts" ? "MCP request_task_change_set" : null;
      if (tool && auditType && guard.calls.length >= 2) {
        const [request, envelope] = guard.calls.slice(-2);
        const handshake = guard.calls.length === 3 && first.key === "GET /mcp" && first.code === 200;
        if ((guard.calls.length === 2 || handshake) && request.key === tool &&
            lookup.get(tool)?.category === "mcp-write" && envelope.key === "POST /mcp" &&
            envelope.code === 200) call = request;
      }
      if ([400, 401, 403, 404, 409, 422, 429].includes(call?.code) && lookup.has(call.key)) {
        const statuses = lookup.get(call.key)[db];
        const audits = statuses[call.code]?.audits ?? [];
        if (typeof auditType === "string" && auditType &&
            !audits.some(a => a.file === file && a.title === title && a.event === auditType)) {
          audits.push({ file, title, event: auditType });
        }
        const comparisons = statuses[call.code]?.comparisons ?? [];
        const audit = auditType === false || typeof auditType === "string" ? auditType : undefined;
        if (!comparisons.some(c => c.file === file && c.title === title && c.audit === audit)) {
          comparisons.push({ file, title, ...(audit === undefined ? {} : { audit }) });
        }
        statuses[call.code] = { file, title, stateCompared: true, comparisons, ...(audits.length ? { audits } : {}) };
      }
      guard.calls = [];
    } else {
      guard?.calls.push({ key, code });
      const row = lookup.get(key);
      if (!row || !Number.isInteger(code) || code < 100 || code >= 600) continue;
      row[db][code] ??= { file, title };
      onCall?.(key, code, db, file, title);
      observed++;
    }
  }
  return observed;
}
