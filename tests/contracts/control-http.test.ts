import { fieldTargets, guardRejectedWrite, noteTargets } from "./rejected-write.js";
import { it, expect } from "vitest";
import { setup } from "./worker-job-harness.js";
import { sessionWrites } from "./control-http-session.js";

// Exercise the mounted routes in the isolated fixture. This checks the session
// requirement, not the permissions of a signed-in user or the request schema.
it("requires a session on each of the 50 mounted HTTP writes including repeated requests", async () => {
  const f = await setup();
  expect(new Set(sessionWrites).size).toBe(50);
  for (const key of sessionWrites) {
    const [method, route] = key.split(" ") as [string, string];
    const path = route.replace(/:\w+/g, "fixture");
    for (let attempt = 0; attempt < 2; attempt++) {
      const verify = await guardRejectedWrite(f.db, [
        ...fieldTargets, ...noteTargets, "workspace_memberships", "project_memberships",
        "workspace_invitations", "workspaces", "projects", "project_planning", "instance_settings",
        "workspace_settings", "users", "user_ui_preferences", "user_workspace_ooo_delegations",
        "user_favorites", "user_task_priorities", "task_reactions", "task_comment_reactions",
        "project_overviews", "project_messages", "project_message_replies", "project_message_reactions",
        "project_message_reply_reactions", "portfolios", "portfolio_projects", "scheduled_jobs",
        "project_templates", "project_template_versions", "ai_workers", "worker_grants",
        "worker_assignments", "worker_operations", "worker_audit",
      ], {
        workspace_id: null, actor_user_id: null, channel: "web", target_id: null,
        event_type: "auth.failed", reason_code: "UNAUTHORIZED",
      });
      const response = await f.app.request(f.origin + path, {
        method, headers: { origin: f.origin, "content-type": "application/json" }, body: "{}",
      });
      await verify();
      expect(response.status, key).toBe(401);
      expect(await response.json(), key).toMatchObject({ error: { code: "UNAUTHORIZED" } });
    }
  }
}, 60_000);

it("rechecks worker access on wait, resume and release replays after stop", async () => {
  const f = await setup();
  const job = await f.job();
  const claim = await job.send("claim");
  expect(claim.status).toBe(200);
  const { claimId } = await claim.json();
  const wait = { claimId, reason: "decision", reviewAt: new Date(f.clock.now().getTime() + 60000).toISOString() };
  expect((await job.send("wait", wait)).status).toBe(200);
  expect((await job.human({ action: "answer", assignmentId: job.assignmentId, claimId, answer: "go" })).status).toBe(200);
  const resume = await job.send("resume", { claimId });
  expect(resume.status).toBe(200);
  const release = { claimId: (await resume.json()).claimId, reason: "done" };
  expect((await job.send("release", release)).status).toBe(200);
  await f.service.stop({ ...f.actor, workerIds: [f.worker.id], reason: "maintenance" });
  const before = await f.state(job.assignmentId);
  expect(before.state).toBe("returned");
  for (const [action, body] of [["wait", wait], ["resume", { claimId }], ["release", release]] as const) {
    const response = await job.send(action, body);
    expect(response.status, action).toBe(401);
    const error = await response.json();
    for (const field of ["description", "answer", "claimId", "currentState"]) expect(error).not.toHaveProperty(field);
    expect(await f.state(job.assignmentId)).toEqual(before);
  }
});
