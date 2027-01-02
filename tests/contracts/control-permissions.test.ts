import { it, expect } from "vitest";
import { setup } from "./worker-job-harness.js";
import { guardRejectedWrite, guardWorkerDenial, fieldTargets } from "./rejected-write.js";

async function permissionsFixture() {
  const f = await setup();
  const { workspaceId, sql, project } = f;
  const ws = "/workspaces/" + workspaceId;
  const pr = "/projects/" + project.id;
  const task = await f.task();
  const t = "/tasks/" + task.id;
  const userId = f.idGenerator.next("usr");
  const createdAt = f.clock.now().toISOString();
  await f.db.uow.run(async repos => {
    await repos.users.create({ id: userId, email: "other@p23.test", displayName: "Other", isInstanceAdmin: false, createdAt });
    await repos.users.linkAuthIdentity({ authProvider: "oidc-test", authSubject: "other", userId, createdAt });
  });
  const send = (method: string, path: string, body?: object, cookie = "session=other") =>
    f.app.request(f.origin + "/api/v1" + path, {
      method, headers: { origin: f.origin, cookie, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const seed = async (path: string, body: object) => {
    const response = await send("POST", path, body, "session=valid");
    expect(response.status, path + " " + response.status).toBeLessThan(300);
  };
  await seed(ws + "/invitations", { email: "new@p23.test", role: "member" });
  await seed(ws + "/project-templates", { name: "Sample", sourceProjectId: project.id, includeTasks: false });
  await seed(ws + "/custom-fields", { name: "Budget", fieldType: "number" });
  await seed(ws + "/portfolios", { name: "Sample" });
  expect((await f.work.createTaskComment(f.admin, task.id, { body: "Comment" })).ok).toBe(true);
  await seed(t + "/reactions", { emoji: "thumbs_up" });
  expect((await send("PUT", t + "/followers/me", { following: true }, "session=valid")).status).toBe(200);
  const id = async (table: "workspace_invitations" | "project_templates" | "workspace_custom_fields" | "portfolios" | "task_comments") =>
    (await sql.selectFrom(table).select("id").executeTakeFirstOrThrow()).id;
  const tpl = "/project-templates/" + await id("project_templates");
  const lib = ws + "/custom-fields/" + await id("workspace_custom_fields");
  return { f, ws, pr, task, t, userId, createdAt, send, seed, id, tpl, lib };
}

it("checks signed-in HTTP denials against existing workspace resources", async () => {
  const { f, ws, pr, task, t, userId, createdAt, send, seed, id, tpl, lib } = await permissionsFixture();
  const { workspaceId, project, salesId, adminId, worker } = f;
  const search = pr + "/similar-tasks";
  const query = { title: "Task", scope: "workspace" };
  const visible = await send("POST", search, query, "session=valid");
  expect(visible.status).toBe(200);
  expect(JSON.stringify(await visible.json())).toContain(task.id);
  const noSearchEffects = await guardRejectedWrite(f.db, [...fieldTargets, "projects"], null);
  const hidden = await send("POST", search, query);
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toEqual({ contractVersion: 1, error: { code: "NOT_FOUND", messageKey: "error.notFound" } });
  await noSearchEffects();

  const cases: [number, string, string, object?][] = [
    [403, "DELETE", ws + "/invitations/" + await id("workspace_invitations")],
    [404, "PATCH", pr + "/lead", { leadId: salesId, expectedRevision: 1 }],
    [404, "POST", pr + "/statuses", { name: "Pending", category: "todo", position: 4 }],
    [403, "POST", ws + "/members/" + salesId + "/disable"],
    [404, "DELETE", t + "/followers/" + adminId],
    [404, "DELETE", t + "/reactions/thumbs_up"],
    [404, "POST", t + "/comments/" + await id("task_comments") + "/reactions", { emoji: "thumbs_up" }],
    [404, "POST", t + "/followers", { userId: salesId }],
    [403, "POST", ws + "/inbox/read-all", {}],
    [404, "PUT", t + "/followers/me", { following: true }],
    [404, "PATCH", ws + "/notifications/preferences", { expectedUpdatedAt: null, deliveryMode: "digest" }],
    [404, "PUT", pr + "/overview", { expectedRevision: 0, startDate: null, dueDate: null, goals: [], resources: [], successCriteria: [] }],
    [404, "PUT", ws + "/portfolio-memberships", { changes: [{ portfolioId: await id("portfolios"), projectIds: [project.id], expectedVersion: 1 }] }],
    [403, "PATCH", "/me/profile?workspaceId=" + workspaceId, { displayName: "Modified", expectedUpdatedAt: createdAt }],
    [403, "PUT", "/me/out-of-office", { workspaceId, enabled: false, expectedUpdatedAt: createdAt }],
    [404, "DELETE", tpl, { expectedVersion: 1 }],
    [403, "DELETE", lib + "?expectedVersion=1"],
    [403, "DELETE", ws + "/me/favorites/project/" + project.id],
    [404, "PATCH", tpl, { name: "Changed", expectedVersion: 1 }],
    [403, "PATCH", lib, { name: "Changed", expectedVersion: 1 }],
    [403, "POST", ws + "/custom-fields", { name: "Time", fieldType: "number" }],
    [404, "POST", ws + t + "/move", { projectId: project.id, expectedVersion: 1 }],
    [404, "POST", ws + t + "/reorder", { sectionId: null, expectedUpdatedAt: createdAt, expectedVersion: 1 }],
    [404, "POST", ws + t + "/start", {}],
    [403, "POST", ws + "/workers/grant", { dutyId: worker.duties[0]!.id, operations: ["list"], projectId: project.id, expectedVersion: 2 }],
    [403, "POST", ws + "/workers/stop", { workerIds: [worker.id], reason: "maintenance" }],
    [403, "POST", ws + "/members/" + salesId + "/enable"],
    [403, "POST", ws + "/workers/restart", { workerId: worker.id, expectedVersion: 3 }],
  ];
  for (const [status, method, path, body] of cases) {
    if (path.endsWith("/enable")) await seed(ws + "/members/" + salesId + "/disable", {});
    if (path.endsWith("/restart")) await f.service.stop({...f.actor, workerIds:[worker.id],reason:"test"});
    const operation = path.split("/").at(-1);
    const taskEvent = path.startsWith(ws + t + "/") ? (operation === "start" ? "task.start.denied" : "task.update.denied") : null;
    const verify = operation === "grant" || operation === "stop" || operation === "restart"
      ? await guardWorkerDenial(f.db, operation, workspaceId, userId)
      : await guardRejectedWrite(f.db, [
      ...fieldTargets, "workspace_memberships", "project_memberships", "workspace_invitations", "projects",
      "users", "user_workspace_ooo_delegations", "user_favorites", "task_reactions", "task_comment_reactions",
      "task_comments", "project_overviews", "portfolios", "portfolio_projects", "project_templates",
      "project_template_versions", "ai_workers", "worker_grants", "worker_assignments", "worker_operations",
    ], taskEvent ? {
      event_type: taskEvent, workspace_id: workspaceId, actor_user_id: userId,
      channel: "web", target_id: task.id, reason_code: "FORBIDDEN",
    } : null);
    const result = await send(method, path, body);
    expect(result.status, method + " " + path).toBe(status);
    await verify();
  }
}, 60000);

it("checks member HTTP denial receipts independently of nonmember responses", async () => {
  const { f, ws, pr, task, t, userId, createdAt, send, seed, id, tpl, lib } = await permissionsFixture();
  const { workspaceId, project, sql, salesId, adminId } = f;
  await f.db.uow.run(repos => repos.memberships.create({
    id: f.idGenerator.next("mbr"), workspaceId, userId, role: "viewer", createdAt,
  }));
  await seed(ws + "/portfolios", { name: "Second" });
  const portfolios = await sql.selectFrom("portfolios").select(["id", "version"]).execute();
  expect(portfolios).toHaveLength(2);
  const verify = await guardRejectedWrite(f.db, ["portfolios", "portfolio_projects", "projects"], {
    workspace_id: workspaceId, actor_user_id: userId, channel: "web", target_id: workspaceId,
    event_type: "portfolio.projects.update", reason_code: "FORBIDDEN",
  }, "portfolio.projects.update");
  const response = await send("PUT", ws + "/portfolio-memberships", {
    changes: portfolios.map(row => ({ portfolioId: row.id, expectedVersion: row.version, projectIds: [project.id] })),
  });
  expect(response.status).toBe(403);
  await verify();

  const denied: [string, string, string, string, object?, string?][] = [
    ["project.lead.update", project.id, "PATCH", pr + "/lead", { leadId: salesId, expectedRevision: 1 }, "project.updated"],
    ["project.status.created", project.id, "POST", pr + "/statuses", { name: "Pending", category: "todo", position: 4 }, "project.status.created"],
    ["workspace.invitation.revoke", workspaceId, "DELETE", ws + "/invitations/" + await id("workspace_invitations")],
    ["user.disable", workspaceId, "POST", ws + "/members/" + salesId + "/disable"],
    ["task.follower.remove", task.id, "DELETE", t + "/followers/" + adminId],
    ["task.reaction.remove", task.id, "DELETE", t + "/reactions/thumbs_up"],
    ["task.comment.reaction.add", task.id, "POST", t + "/comments/" + await id("task_comments") + "/reactions", { emoji: "thumbs_up" }],
    ["task.follower.add", task.id, "POST", t + "/followers", { userId: salesId }],
    ["project.overview.update", project.id, "PUT", pr + "/overview", { expectedRevision: 0, startDate: null, dueDate: null, goals: [], resources: [], successCriteria: [] }],
    ["project_template.delete", workspaceId, "DELETE", tpl, { expectedVersion: 1 }],
    ["workspace.custom_field.delete", workspaceId, "DELETE", lib + "?expectedVersion=1"],
    ["project_template.update", workspaceId, "PATCH", tpl, { name: "Changed", expectedVersion: 1 }],
    ["workspace.custom_field.update", workspaceId, "PATCH", lib, { name: "Changed", expectedVersion: 1 }],
    ["workspace.custom_field.create", workspaceId, "POST", ws + "/custom-fields", { name: "Time", fieldType: "number" }],
    ["user.enable", workspaceId, "POST", ws + "/members/" + salesId + "/enable"],
  ];
  for (const [action, target, method, path, body, event] of denied) {
    if (action === "user.enable") await seed(ws + "/members/" + salesId + "/disable", {});
    const revocations = f.sessionRevocations();
    const check = await guardRejectedWrite(f.db, [
      ...fieldTargets, "users", "workspace_invitations", "workspace_memberships", "project_memberships",
      "projects", "project_overviews", "project_templates", "project_template_versions",
      "task_comments", "task_reactions", "task_comment_reactions", "approval_delegations",
    ], {
      workspace_id: workspaceId, actor_user_id: userId, channel: "web", target_id: target,
      event_type: event ?? action + ".denied", reason_code: "FORBIDDEN",
    }, action);
    expect((await send(method, path, body)).status, action).toBe(403);
    expect(f.sessionRevocations()).toBe(revocations);
    await check();
  }
}, 60000);
