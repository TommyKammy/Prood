// #199 5N-6b: explicit replay cases. Keep these even if the generic denial
// ledger later adds coverage for the same operation in another scenario.
import { contracts } from "./control-contracts.mjs";
import { pairedSuccess } from "./rejection-evidence.mjs";

const tools = {
  create_note: "note.read.denied", update_note: "note.read.denied",
  restore_note_revision: "note.read.denied", delete_note: "note.read.denied",
  create_task_comment: "task.comment.create.denied",
  request_task_approval: "task.approval.request.denied",
  create_project_section: "project.section.create.denied",
  apply_task_template: "project.read.denied",
  create_task_dependency: "task.read.denied", delete_task_dependency: "task.read.denied",
};
const mcp = name => ({
  file: "contracts/stage3-19-timeline-dependencies",
  title: "rechecks membership on " + name + " replay and preserves business state",
});
const web = {
  "POST /api/v1/projects/:projectId/messages/:messageId/convert-to-task": "task.read.denied",
  "POST /api/v1/projects/:projectId/task-templates/:templateId/apply": "task.read.denied",
  "POST /api/v1/tasks/:taskRef/timeline/comments": "task.comment.create.denied",
  "POST /api/v1/workspaces/:workspaceId/requests": false,
  "POST /api/webhooks/github/:webhookId": "github.webhook.signature_invalid",
};

export const replayChecks = [
  ...Object.entries(tools).map(([name, audit]) => ({ audit, key: "MCP " + name, code: 404, ...mcp(name) })),
  { key: "POST /api/v1/notes/:noteId/revisions/:revisionId/restore", code: 404, audit: "note.read.denied", ...mcp("restore_note_revision") },
  ...["claim", "renew", "wait", "resume", "release", "result", "draft"].map(action => ({
    key: "POST /api/worker/v1/tasks/:id/" + action, code: 404, file: "contracts/phase39-cloud",
    title: "rechecks withdrawn grants on a successful " + action + " replay without repeating effects",
  })),
  ...Object.entries(web).map(([key, audit]) => {
    const [, file, title] = contracts.find(([operation]) => operation === key);
    return { key, file, title, audit, code: key.startsWith("POST /api/webhooks/") ? 401 : 404 };
  }),
];

// Comparisons are only emitted after an isolated call and successful state
// assertion. Dedicated worker audit checks are assertions in the named tests.
export function missingReplays(rows) {
  return missingComparisons(rows, replayChecks);
}

export function missingComparisons(rows, checks) {
  return checks.filter(check => {
    const row = rows.get(check.key);
    // false means the guard explicitly compared the entire denial ledger
    // and found no change. An omitted audit assertion cannot satisfy it.
    const matching = db => (row?.[db]?.[check.code]?.comparisons ?? [])
      .filter(c => check.audit === undefined || c.audit === check.audit);
    return !pairedSuccess(check, { sqlite: matching("sqlite"), postgres: matching("postgres") });
  });
}
