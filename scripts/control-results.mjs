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
// comparison can receive attribution. Never infer an assertion from a 403 alone.
export function compareObservations(rows) {
  const paired = (row, predicate) => [row.sqlite, row.postgres].every(db =>
    Object.keys(db).some(code => predicate(Number(code))));
  const success = code => code >= 200 && code < 300;
  const summarize = group => ({
    registrations: group.length,
    observed: group.filter(row => paired(row, () => true)).length,
    success: group.filter(row => paired(row, success)).length,
    successAndForbidden: group.filter(row => paired(row, success) && paired(row, code => code === 403)).length,
    forbiddenStateCompared: group.filter(row => row.sqlite[403]?.stateCompared && row.postgres[403]?.stateCompared).length,
  });
  return { total: summarize(rows), byCategory: Object.fromEntries(
    Object.entries(Object.groupBy(rows, row => row.category)).map(([key, group]) => [key, summarize(group)])) };
}

export function attributeObservations(records, passed, lookup, db, onCall) {
  const active = new Map();
  let observed = 0;
  for (const [key, code, file, title] of records) {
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
      const [call] = guard.calls;
      if (guard.calls.length === 1 && call.code === 403 && lookup.has(call.key)) {
        lookup.get(call.key)[db][403] = { file, title, stateCompared: true };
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
