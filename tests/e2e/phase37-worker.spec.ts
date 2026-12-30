import { test, expect } from "@playwright/test";
import { createWorkerService } from "@prood/persistence-common";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  startE2EServer,
  getTask,
} from "./helpers.js";

for (const locale of ["ja", "en"])
  test("37-E worker review and handoff " + locale, async ({ page }) => {
    const server = await startE2EServer();
    try {
      const jar = await bootstrapAdmin(server);
      const ws = await createWorkspace(server, jar, "Team", "ai-team");
      const prefs = "/api/v1/me/preferences";
      const { updatedAt } = (
        await api<{ preferences: { updatedAt: string | null } }>(server.baseURL, prefs, { jar })
      ).data.preferences;
      expect(
        (
          await api(server.baseURL, prefs, {
            jar,
            method: "PATCH",
            json: { expectedUpdatedAt: updatedAt, locale },
          })
        ).status,
      ).toBe(200);
      const project = await createProject(server, jar, ws.id, "Support");
      const db = server.db;
      const { user_id: userId } = await db.kysely
        .selectFrom("workspace_memberships")
        .select("user_id")
        .where("workspace_id", "=", ws.id)
        .executeTakeFirstOrThrow();
      const actor = { workspaceId: ws.id, userId };
      const task = await createTask(server, jar, project.id, { title: "Quarterly report", assigneeId: userId });
      const other = await createTask(server, jar, project.id, { title: "Another task" });
      const service = createWorkerService(db);
      const worker = await service.register({
        ...actor,
        displayName: "Helper",
        ownerId: userId,
        backupId: null,
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        duties: [{ name: "Report", origins: ["https://docs.example"] }],
      });
      const dutyId = worker.duties[0]!.id;
      await service.grant({
        ...actor,
        projectId: project.id,
        expectedVersion: 1,
        dutyId,
        operations: ["list", "claim", "wait", "resume", "result"],
      });
      const { accessToken: token } = await service.exchange(await service.issue({ ...actor, dutyId }));
      await page.goto(server.baseURL);
      await page.fill('input[name="email"]', ADMIN_EMAIL);
      await page.fill('input[name="password"]', ADMIN_PASSWORD);
      await page.click("[data-login-form] button[type=submit]");
      await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
      await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list");
      const open = () => page.locator('[data-inline-edit-title="' + task.id + '"]').click();
      await page.route("**/tasks/" + task.id + "/worker", route => route.fulfill({json:{}}), {times:1});
      await open();
      const panel = page.locator("[data-worker-panel]");
      const action = (key: string) => panel.locator('[data-worker-action="' + key + '"]');
      await expect(panel).toContainText(locale === "ja" ? "取得できませんでした" : "Could not load");
      await action("refresh").press("Enter");
      await expect(panel).toContainText(locale === "ja" ? "実行を頼むAI担当者" : "AI worker");
      await panel.locator("select").selectOption(dutyId);
      // The old chooser already has this value. Wait for refresh to replace it
      // before checking selection preservation and pressing Enter on Assign.
      const oldChooser = await panel.locator("select").elementHandle();
      await action("refresh").press("Enter");
      await oldChooser.waitForElementState("hidden", { timeout: 15000 });
      await expect(panel.locator("select")).toHaveValue(dutyId);
      await action("assign").press("Enter");
      await expect(action("takeBack")).toBeVisible();
      const { id: assignmentId } = await db.kysely
        .selectFrom("worker_assignments")
        .select("id")
        .where("task_id", "=", task.id)
        .executeTakeFirstOrThrow();
      const base = { token, assignmentId, taskId: task.id, runId: "test" };
      const claim = (await service.job({ ...base, operation: "claim", key: "claim" })) as { claimId: string };
      await service.job({
        ...base,
        claimId: claim.claimId,
        operation: "wait",
        reason: "decision",
        reviewAt: new Date(Date.now() + 3600000).toISOString(),
        key: "wait",
      });
      await action("refresh").press("Enter");
      await panel.locator("textarea").fill("Go ahead");
      await page.locator("[data-task-pane-close]").click();
      await page.locator("[data-task-pane-leave-continue]").click();
      await expect(panel.locator("textarea")).toHaveValue("Go ahead");
      await action("answer").press("Enter");
      await expect(panel).toContainText("Go ahead");
      const resume = (await service.job({
        ...base,
        claimId: claim.claimId,
        operation: "resume",
        key: "resume",
      })) as { claimId: string; answer: string };
      expect(resume.answer).toBe("Go ahead");
      await service.job({
        ...base,
        claimId: resume.claimId,
        operation: "result",
        key: "result",
        result: {
          summary: "<b>Draft</b>",
          artifacts: [
            {
              url: "https://docs.example/report",
              version: "2",
              sha256: "a".repeat(64),
              acceptance: { version: "1", acceptedAt: new Date().toISOString() },
            },
          ],
        },
      });
      await action("refresh").press("Enter");
      await expect(panel).toContainText("<b>Draft</b>");
      await expect(panel).toContainText(locale === "ja" ? "受入版と不一致" : "Version mismatch");
      await db.kysely
        .updateTable("tasks")
        .set({ description: "Updated instructions", version: task.version + 1 })
        .where("id", "=", task.id)
        .execute();
      await action("refresh").press("Enter");
      await expect(panel).toContainText(locale === "ja" ? "旧版" : "earlier version");
      await expect(panel.locator("a")).toHaveAttribute("rel", "noopener noreferrer");
      await page.locator("[data-task-pane-close]").click();
      const filter = page.locator("[data-worker-filter]");
      await filter.selectOption("review");
      await expect(page.locator('[data-task-row="' + other.id + '"]')).toBeHidden();
      await open();
      await panel.locator("textarea").fill("Check totals");
      await page.locator("[data-task-pane-close]").click();
      await page.locator("[data-task-pane-leave-continue]").click();
      await expect(panel.locator("textarea")).toHaveValue("Check totals");
      await action("sendBack").press("Enter");
      await expect(panel).toContainText("Check totals");
      await expect(panel.locator("[data-worker-result] summary")).toContainText(
        locale === "ja" ? "差し戻し済みの結果" : "Result sent back for revision",
      );
      await action("takeBack").press("Enter");
      await action("takeBack").press("Enter");
      await expect(action("assign")).toBeVisible();
      await page.locator("[data-task-pane-close]").click();
      await expect(page.locator('[data-task-row="' + task.id + '"]')).toBeHidden();
      await filter.selectOption("returned");
      await expect(page.locator("[data-worker-reason]")).toHaveText(
        locale === "ja" ? "取り上げ済み" : "Taken back",
      );
      expect((await getTask(server, jar, task.id)).task).toMatchObject({ assigneeId: userId, completedAt: null });
    } finally {
      await server.close();
    }
  });
