import ts from "typescript";

// Static references are leads for review. They can include fixtures, skipped
// tests or a different assertion in the same file. Never promote them to passes.
export function routePaths(rows) {
  const paths = new Map();
  for (const { key, category } of rows) {
    if (category !== "http-read") continue;
    const path = key.slice(4).replace(/:[^/]+/g, "*");
    if (!paths.has(path)) paths.set(path, []);
    paths.get(path).push(key);
  }
  return paths;
}

export function indexTest(file, source, references, paths = new Map()) {
  const tree = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  if (tree.parseDiagnostics.length) throw Error("Invalid test source: " + file);
  function record(key, node, kind) {
    references.get(key)?.push({ file, line: tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1, kind });
  }
  function visit(node, assertion = false) {
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) &&
        /^to[A-Z]/.test(node.expression.name.text)) {
      let receiver = node.expression.expression;
      while (ts.isPropertyAccessExpression(receiver)) receiver = receiver.expression;
      if (ts.isCallExpression(receiver) && ts.isIdentifier(receiver.expression) &&
          receiver.expression.text === "expect") assertion = true;
    }
    if (ts.isStringLiteralLike(node) && references.has(node.text) && !node.text.startsWith("CLI ")) {
      record(node.text, node, assertion ? "expect" : "literal");
    }
    // URL mentions include mocks. Do not infer the method or runtime behavior.
    if (ts.isTemplateExpression(node) || ts.isStringLiteralLike(node)) {
      const url = ts.isTemplateExpression(node)
        ? node.head.text + node.templateSpans.map(span => "*" + span.literal.text).join("")
        : node.text;
      const path = url.split(/[?#]/, 1)[0].replace(/^\*\//, "/");
      for (const key of paths.get(path) ?? []) record(key, node, "path");
    }
    if (ts.isArrayLiteralExpression(node)) {
      const args = node.elements.map(n => ts.isStringLiteralLike(n) ? n.text : undefined);
      for (let i = 0; i + 1 < args.length; i++) {
        if (args[i] && args[i + 1]) record("CLI " + args[i] + " " + args[i + 1], node, "argv");
      }
    }
    ts.forEachChild(node, child => visit(child, assertion));
  }
  visit(tree);
}

export function classifyRoute({ sqlite, postgres }) {
  const pair = [sqlite, postgres];
  const success = pair.every(db => Object.keys(db).some(code => /^2\d\d$/.test(code)));
  const forbidden = pair.every(db => db[403]);
  const hiddenOrMissing = pair.every(db => db[404]);
  const compared = pair.every(db => db[403]?.stateCompared);
  if (pair.every(db => !Object.keys(db).length)) return "unobserved";
  if (!pair.every(db => Object.keys(db).length)) return "oneDatabase";
  if (!success) return "noPairedSuccess";
  if (forbidden) return compared ? "success403Compared" : "success403";
  if (hiddenOrMissing) return "success404";
  return "successWithoutPaired403Or404";
}

function counts(rows) {
  return Object.fromEntries(Object.entries(Object.groupBy(rows, r => r.group)).map(([k, v]) => [k, v.length]));
}

export function mapping(rows, audits, traces, references) {
  const lookup = new Map(traces.map(row => [row.key, row]));
  const operations = rows.filter(r => !r.contract).map(({ key, category, boundary }) => {
    if (category === "cli") {
      const refs = references.get(key);
      return { key, category, group: refs.length ? "argv" : "noArgv", refs };
    }
    if (!/^(http|mcp)-(read|write)$/.test(category)) return { key, category, group: "separateReview" };
    const trace = lookup.get(key);
    if (!trace) throw Error("Missing trace row: " + key);
    const group = classifyRoute(trace);
    const paths = ["oneDatabase", "unobserved", "noPairedSuccess"].includes(group) ? references.get(key) : undefined;
    return { ...trace, boundary, group, paths };
  });
  const events = audits.filter(r => !r.operations.length).map(({ event }) => {
    const refs = references.get(event);
    const group = event.startsWith("式 ") ? "expression" :
      refs.some(r => r.kind === "expect") ? "expect" : refs.length ? "literal" : "noLiteral";
    return { event, group, refs };
  });
  const categories = Object.fromEntries(Object.entries(Object.groupBy(operations, r => r.category))
    .map(([key, entries]) => [key, counts(entries)]));
  return { summary: { operations: operations.length, categories, events: events.length, audit: counts(events) },
    operations, events };
}

// Preserve the original case names. Only normalize the suite's DB suffix
// for cross-DB pairing, and reject ambiguous matches.
export function caseIndex() {
  const byRoute = new Map();
  function add(key, code, db, file, title) {
    if (code !== 403 && code !== 404 && (code < 200 || code >= 300)) return;
    const normalized = title.replace(" (" + db + ") > ", " (DB) > ")
      .replace(" [" + db + "] > ", " [DB] > ");
    const id = JSON.stringify([file, normalized]);
    if (!byRoute.has(key)) byRoute.set(key, new Map());
    const cases = byRoute.get(key);
    if (!cases.has(id)) cases.set(id, { file });
    const entry = cases.get(id);
    const run = entry[db] ??= { title, codes: new Set() };
    if (run.title !== title) entry.ambiguous = true;
    run.codes.add(code);
  }
  function examples(key, status) {
    const hits = [];
    for (const { file, sqlite, postgres, ambiguous } of byRoute.get(key)?.values() ?? []) {
      if (ambiguous || ![sqlite, postgres].every(run => run?.codes.has(status) &&
          [...run.codes].some(code => code >= 200 && code < 300))) continue;
      hits.push({ file, sqlite: sqlite.title, postgres: postgres.title });
    }
    return hits.sort((a, b) => a.file.localeCompare(b.file) || a.sqlite.localeCompare(b.sqlite));
  }
  return { add, examples };
}
