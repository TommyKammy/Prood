import { normalizedCase } from "./control-results.mjs";

export function rejectionPlan(contracts, cohorts, sessions) {
  const catalog = new Map(contracts.map(([key, ...rest]) => [key, rest]));
  const plan = sessions.map(key => ({ phase: "5C", key, code: 401, event: "auth.failed",
    file: "contracts/control-http", title: "requires a session on each" }));
  const seen = new Set();
  for (const [phase, rules] of Object.entries(cohorts)) {
    for (const [key, event, code, selector] of rules) {
      const [primary, prefix, events, options = {}] = catalog.get(key) ?? [];
      const companion = selector && selector !== "modes";
      if (!events?.includes(event) || (companion && !options.also?.includes(selector)))
        throw Error("Unknown rejection contract: " + key + " " + event);
      const file = companion ? options.alsoFile ?? primary : primary;
      const title = companion ? selector : prefix.replace("%s", options.parameter ?? "%s");
      const modes = selector === "modes" ? options.modes : [undefined];
      if (!modes?.length) throw Error("Missing modes: " + key);
      for (const mode of modes) plan.push({ phase, key, code, event, file, title, mode });
      seen.add(JSON.stringify([key, event]));
    }
  }
  for (const [key, , , events] of contracts) {
    if (!/^(POST|PATCH|PUT|DELETE|MCP) /.test(key)) continue;
    for (const event of events) {
      if (event.endsWith(".denied") && !seen.has(JSON.stringify([key, event])))
        throw Error("Classify rejection: " + key + " " + event);
    }
  }
  const ids = plan.map(c => JSON.stringify([c.key, c.code, c.event, c.mode]));
  if (new Set(ids).size !== ids.length) throw Error("Duplicate rejection requirement");
  return plan;
}

export function assessRejection(check, row, calls) {
  const { code, file, title, mode, event } = check;
  const match = a => a.file === "tests/" + file + ".test.ts" &&
    a.title.split(" > ").at(-1).startsWith(title) &&
    (!mode || a.title.endsWith("(" + mode + ")") || a.title.includes("evidence: " + mode + " > "));
  const statuses = [row.sqlite[code], row.postgres[code]];
  const titles = (entries, db) => new Set(entries.filter(match).map(a => normalizedCase(a.title, db)));
  function paired(left, right) {
    return titles(left, "sqlite").intersection(titles(right, "postgres"));
  }
  const requested = paired(calls.sqlite, calls.postgres);
  if (!requested.size) return "request";
  const compared = requested.intersection(paired(...statuses.map(s => s?.comparisons ?? [])));
  if (!compared.size) return "comparison";
  const audited = paired(...statuses.map(s => (s?.audits ?? []).filter(a => a.event === event)));
  return compared.isDisjointFrom(audited) ? "audit" : "verified";
}

// A reviewed success assertion lives in the companion, or the primary case
// when no companion exists. Never pool different test cases across engines.
export function successPlan(contracts) {
  return contracts.flatMap(([key, file, title, , options]) => {
    if (options?.successCode === undefined) return [];
    const code = options.successCode;
    if (!Number.isInteger(code) || code < 200 || code >= 300 || options.also?.length > 1)
      throw Error("Invalid success contract: " + key);
    return [{ key, code, file: options.alsoFile ?? file, title: options.also?.[0] ?? title }];
  });
}

export function pairedSuccess({ file, title }, calls) {
  const matches = db => new Set(calls[db].filter(c => c.file === "tests/" + file + ".test.ts" &&
    c.title.split(" > ").at(-1).startsWith(title)).map(c => normalizedCase(c.title, db)));
  return !matches("sqlite").isDisjointFrom(matches("postgres"));
}
