// #199 5T. These read cases include successful filtering, so they do not belong
// to the rejected-write plan. verifyRuns requires both named tests to pass.
const ws = "GET /api/v1/workspaces/:workspaceId/";
const membership = "#199 5T checks workspace reads before and after joining";
const removal = "#199 5T rechecks project membership for attachments, reactions, trash and worker inbox";
export const readPermissions = [
  [ws + "members", membership, 403, "所属外を拒否・加入後に許可"],
  ["MCP list_workspace_members", membership, 403, "所属外を拒否・加入後にメンバーを表示"],
  [ws + "capacities", membership, 404, "所属外に秘匿・加入後に許可"],
  ["MCP get_workspace_member_availability", membership, 403, "所属外を拒否・加入後にメンバーを表示"],
  [ws + "custom-fields", membership, 404, "所属外に秘匿・加入後に許可"],
  [ws + "project-templates", membership, 403, "所属外を拒否・加入後は共有分のみ"],
  ["GET /api/v1/project-templates/:templateId/versions", membership, 404, "所属外と作成者以外の一般メンバーに秘匿"],
  ["MCP list_templates", membership, 200, "共有分だけを返し非公開IDを除外"],
  ["MCP list_attachments", removal, 404, "撤回後は添付を秘匿"],
  ["MCP list_trash", removal, 200, "撤回後は対象の削除済みタスクを除外"],
  ["GET /api/v1/tasks/:taskRef/reactions", removal, 404, "撤回後はリアクションを秘匿"],
  [ws + "projects/:id/worker-inbox", removal, 404, "撤回後はAI受信箱を秘匿"],
].map(([key, title, status, condition]) => ({
  key, title, status, condition, file: "contracts/stage5a-34-project-lifecycle",
}));
