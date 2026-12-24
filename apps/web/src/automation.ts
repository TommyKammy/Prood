const form = document.querySelector<HTMLFormElement>("#rule-form")!;
const panel = document.getElementById("confirmation")!;
const feedback = document.getElementById("feedback")!;
const publish = document.querySelector<HTMLButtonElement>("#publish")!;
let pending: { url: string; body: Record<string, unknown> } | undefined;
let generation = 0;
function clear() {
  generation++;
  pending = undefined;
  panel.hidden = true;
}
form.oninput = clear;
async function submit(url: string, body: Record<string, unknown>) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  if (!response.ok)
    throw Error(
      response.status === 409
        ? "Rule changed. Check the revision and preview again."
        : response.status === 422
          ? "HTTP credential grants changed or are blocked. Check grants and preview again."
          : "Check access, rule definition and project values.",
    );
  return response.json();
}
form.onsubmit = async (e) => {
  e.preventDefault();
  clear();
  const current = generation;
  try {
    const fields = new FormData(form);
    const url =
      "/api/v1/projects/" +
      encodeURIComponent(String(fields.get("project"))) +
      "/automation/" +
      encodeURIComponent(String(fields.get("rule")));
    const me = await fetch("/api/v1/me");
    if (!me.ok) throw Error("Sign in to Prood first.");
    const body = {
      definition: JSON.parse(String(fields.get("definition"))),
      revision: Number(fields.get("revision")),
      delegate: (await me.json()).user.id,
    };
    const result = await submit(url, { ...body, op: "preview" });
    if (current !== generation) return;
    const summary = document.getElementById("summary")!;
    summary.replaceChildren();
    const fieldNames: Record<string, string> = {
      assigneeId: "assignee", statusId: "status", completed: "completion", customField: "custom field",
    };
    const triggerNames: Record<string, string> = {
      "task.created": "Task is created",
      "task.completed": "Task is completed",
      "task.reopened": "Task is reopened",
      "custom_field.changed": "Custom field changes",
      "due.approaching": "Due date approaches",
      "status.changed": "Status changes",
      "assignee.changed": "Assignee changes",
      manual: "Started manually for a task",
    };
    const show = (value: unknown): string | undefined => {
      if (value === null) return "None";
      if (Array.isArray(value)) return value.map(show).join(", ");
      if (typeof value === "string") return Object.hasOwn(result.labels, value) ? result.labels[value] : value;
      return JSON.stringify(value);
    };
    const row = (label: string, value?: string) => {
      if (value === undefined) return;
      const term = document.createElement("dt");
      const description = document.createElement("dd");
      term.textContent = label;
      description.textContent = value;
      description.style.overflowWrap = "anywhere";
      summary.append(term, description);
    };
    const def = result.definition;
    const setting = def.action.value;
    const completionLabel = (completed: boolean) => completed ? "Complete task" : "Reopen task";
    row("When", triggerNames[def.when]);
    row("From", show(def.from));
    row("To", show(def.to));
    row("Trigger field", def.triggerFieldId);
    row("Change", def.triggerChangeKind ?? def.dueTriggerKind);
    if (def.ifUnassigned) row("Condition", "Task has no assignee");
    if (def.conditions) row("Field conditions", JSON.stringify(def.conditions));
    if (!def.ifUnassigned && !def.conditions) row("Condition", "Always");
    if (def.action.field === "completed") {
      row("Action", completionLabel(setting));
    } else {
      row("Action", "Set " + fieldNames[def.action.field]);
      row("Field", def.action.fieldId);
      row("Value", setting && typeof setting === "object" && "event" in setting
        ? "Event " + fieldNames[setting.event] : show(setting));
    }
    for (const extra of def.extraActions ?? []) {
      const detail = extra.type === "set_completion" ? completionLabel(extra.completed)
        : extra.type === "set_status" ? "Set status → " + show(extra.statusId)
        : extra.type === "set_assignee" ? "Set assignee → " + show(extra.assigneeId)
        : JSON.stringify(extra);
      row("Additional action", detail);
    }
    if (def.httpRequest) row("HTTP request", def.httpRequest.method + " " + new URL(def.httpRequest.url).origin);
    row("Project", result.projectName);
    row("Run as", result.delegateName + " (" + result.delegate + ")");
    for (const conflict of result.conflicts ?? []) {
      const term = document.createElement("dt");
      const description = document.createElement("dd");
      term.textContent = conflict.kind === "cycle" ? "Possible rule cycle"
        : conflict.kind === "self_loop" ? "Rule may trigger itself" : "Conflicting updates";
      description.textContent = (conflict.cyclePath ?? conflict.rules).join(" → ");
      summary.append(term, description);
    }
    const review =
      typeof result?.draflow?.review === "string" &&
      result.draflow.review.length > 0
        ? result.draflow.review
        : undefined;
    pending = { url, body: { ...body, ...(review ? { review } : {}) } };
    panel.hidden = false;
    publish.focus();
    feedback.textContent = result.definition.apply
      ? "Review the rule before enabling task changes."
      : "Review the rule before publishing. Actions are prepared only.";
  } catch (error) {
    if (current === generation)
      feedback.textContent = error instanceof Error ? error.message : "Preview failed.";
  }
};
publish.onclick = async () => {
  const request = pending;
  if (!request) return;
  clear();
  const current = generation;
  try {
    const result = await submit(request.url, { ...request.body, op: "publish" });
    if (current === generation)
      feedback.textContent = "Published revision " + result.revision + ".";
  } catch (error) {
    if (current === generation)
      feedback.textContent = error instanceof Error ? error.message : "Publication failed.";
  }
};
