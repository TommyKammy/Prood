import ts from "typescript";

// Reviewed result branches and the rule operations that reach appendOutbox.
const choices = new Map([
  ["status", ["denied", "skipped", "prepared"]],
  ["outcome", ["denied", "skipped", "applied"]],
  ["decision", ["keep", "undo"]],
]);

export function eventBinding(expr, declaration, unwrap, literalValues, unresolved, path) {
  const ref = ts.isElementAccessExpression(expr) ? expr.expression : expr;
  if (!ts.isIdentifier(ref)) return;
  const decl = declaration(ref);
  if (!decl || !ts.isVariableDeclaration(decl) || !decl.initializer ||
      !(decl.parent.flags & ts.NodeFlags.Const)) return;
  const init = unwrap(decl.initializer);
  if (ts.isIdentifier(expr) && ref.text.endsWith("_EVENT_TYPE") && ts.isStringLiteralLike(init))
    return { names: [init.text], label: "定数 → " + init.text };
  if (!ts.isElementAccessExpression(expr) || !ts.isObjectLiteralExpression(init)) return;
  let selected;
  if (path === "packages/application/src/work/automation-use-cases.ts") {
    if (ref.text === "AUTOMATION_RESULT_EVENT_MAP") selected = choices.get(expr.argumentExpression.getText());
    // Preview and grant checks return before the mutation transaction.
    if (ref.text === "RULE_OPERATION_EVENT_MAP" && expr.argumentExpression.getText() === "op")
      selected = ["publish", "stop", "resume"];
  }
  const names = [];
  const pairs = [];
  for (const prop of init.properties) {
    if (!ts.isPropertyAssignment(prop) ||
        !(ts.isIdentifier(prop.name) || ts.isStringLiteralLike(prop.name)) ||
        !/^[\w.-]+$/.test(prop.name.text)) unresolved(prop);
    if (selected && !selected.includes(prop.name.text)) continue;
    const values = literalValues(prop.initializer);
    names.push(...values);
    pairs.push(prop.name.text + " → " + values.join(" / "));
  }
  if (!pairs.length || (selected && pairs.length !== selected.length)) unresolved(init);
  return { names, label: "対応表候補 " + pairs.sort().join("、") };
}

export function origin(node, file) {
  let call;
  let fn;
  for (let n = node; n; n = n.parent) {
    if (!call && ts.isCallExpression(n)) call = n.expression.getText();
    if (ts.isFunctionLike(n) && n.name) { fn = n.name.getText(); break; }
  }
  return { file: file.fileName, line: file.getLineAndCharacterOfPosition(node.getStart()).line + 1, fn, call };
}

// Keep secondary uses. A UI projection must not mask a persisted audit event.
const outboxCalls = new Set(["repos.outbox.append", "appendOutbox", "workRuntime.appendOutbox",
  "params.appendOutbox", "appendOutboxAudit", "appendAiOutbox", "recordDenied"]);
const realtimeCalls = new Set(["emitItem", "appendRealtimeChange", "appendRealtimeInTx", "repos.realtimeEvents.append"]);

export function usage(site) {
  const { call, fn, file, event } = site;
  if (event.startsWith("式 ")) return "reference";
  if (!call && !fn && file.endsWith("/automation-use-cases.ts") &&
      ["automation.rule.preview", "automation.rule.preview_resume", "automation.rule.check_grants"].includes(event))
    return "declaration";
  if (outboxCalls.has(call) || (file === "packages/application/src/business-app-operations.ts" && fn === "event"))
    return "audit";
  if (realtimeCalls.has(call)) return "realtime";
  if (call === "repos.workflowDeliveries.enqueue") return "delivery";
  if (fn === "listTaskTimeline" || fn === "buildVisibleCommentTimelineEntry") return "display";
  if (fn === "simulateAutomation") return "simulation";
  if (call === "routeTaskEvent") return "routing";
  return "reference";
}

export function classifyOrigins(sites) {
  return Object.entries(Object.groupBy(sites, s => s.event)).sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([event, sources]) => {
      const uses = new Set(sources.map(usage));
      const purpose = event.startsWith("式 ") ? "expression" : uses.has("audit") ? "audit" :
        ["delivery", "realtime", "display", "declaration"].find(kind => uses.has(kind)) ?? "unclassified";
      return { event, purpose, sources: sources.map(s => ({ ...s, usage: usage(s) })) };
    });
}
