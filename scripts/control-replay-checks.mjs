// #199 5N-6b: explicit replay cases. Keep these even if the generic denial
// ledger later adds coverage for the same operation in another scenario.
import { contracts } from "./control-contracts.mjs";
import { pairedSuccess } from "./rejection-evidence.mjs";

const tools = [
  "create_note", "update_note", "restore_note_revision", "delete_note", "create_task_comment",
  "request_task_approval", "create_project_section", "apply_task_template",
  "create_task_dependency", "delete_task_dependency",
];
const mcp = name => ({
  file: "contracts/stage3-19-timeline-dependencies",
  title: "rechecks membership on " + name + " replay and preserves business state",
});
const web = [
  "POST /api/v1/projects/:projectId/messages/:messageId/convert-to-task",
  "POST /api/v1/projects/:projectId/task-templates/:templateId/apply",
  "POST /api/v1/tasks/:taskRef/timeline/comments",
  "POST /api/v1/workspaces/:workspaceId/requests",
  "POST /api/webhooks/github/:webhookId",
];

export const replayChecks = [
  ...tools.map(name => ({ key: "MCP " + name, code: 404, ...mcp(name) })),
  { key: "POST /api/v1/notes/:noteId/revisions/:revisionId/restore", code: 404, ...mcp("restore_note_revision") },
  ...["claim", "renew", "wait", "resume", "release", "result", "draft"].map(action => ({
    key: "POST /api/worker/v1/tasks/:id/" + action, code: 404, file: "contracts/phase39-cloud",
    title: "rechecks withdrawn grants on a successful " + action + " replay without repeating effects",
  })),
  ...web.map(key => {
    const [, file, title] = contracts.find(([operation]) => operation === key);
    return { key, file, title, code: key.startsWith("POST /api/webhooks/") ? 401 : 404 };
  }),
];

// Comparisons are only emitted after an isolated call and successful state
// assertion. Dedicated worker audit checks are assertions in the named tests.
export function missingReplays(rows) {
  return replayChecks.filter(check => {
    const row = rows.get(check.key);
    return !pairedSuccess(check, {
      sqlite: row?.sqlite[check.code]?.comparisons ?? [],
      postgres: row?.postgres[check.code]?.comparisons ?? [],
    });
  });
}
