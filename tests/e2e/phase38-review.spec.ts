import { test, expect } from "@playwright/test";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createWorkerService } from "@prood/persistence-common";
import { runOnce } from "../../apps/ai-runner/src/runner.js";
import { observeSubmissions, readPilotAudit } from "../worker-reconciliation.js";
import { withPilot } from "../worker-pilot.js";
import {
  ADMIN_EMAIL,
  ADMIN_PASSWORD,
  api,
  bootstrapAdmin,
  createProject,
  createTask,
  createWorkspace,
  getTask,
  startE2EServer,
} from "./helpers.js";

test.use({ locale: "ja-JP" });
const pilot = process.env.PILOT_MODE === "review";
for (const revoke of pilot ? [false] : [false, true])
  test(
    revoke
      ? "38-E keeps the sent-back label when the worker is unavailable"
      : "38-E review, return, resubmit and complete in task details",
    async ({ page }, info) => {
      const server = await startE2EServer();
      const dir = mkdtempSync(join(tmpdir(), "review-"));
      try {
        const jar = await bootstrapAdmin(server);
        const prefs = "/api/v1/me/preferences";
        const { updatedAt } = (
          await api<{ preferences: { updatedAt: string | null } }>(server.baseURL, prefs, { jar })
        ).data.preferences;
        expect(
          (
            await api(server.baseURL, prefs, {
              jar,
              method: "PATCH",
              json: { expectedUpdatedAt: updatedAt, locale: "ja" },
            })
          ).status,
        ).toBe(200);
        const ws = await createWorkspace(server, jar, "試験チーム", "review-team");
        const project = await createProject(server, jar, ws.id, "架空の会議");
        const sql = server.db.kysely;
        const { user_id: userId } = await sql
          .selectFrom("workspace_memberships")
          .select("user_id")
          .where("workspace_id", "=", ws.id)
          .executeTakeFirstOrThrow();
        const actor = { workspaceId: ws.id, userId };
        const task = await createTask(server, jar, project.id, {
          title: "架空の青空会議のお知らせ",
          description: "水曜日に図書室で開催。参加者への案内を作成。",
          assigneeId: userId,
        });
        const service = createWorkerService(server.db);
        const worker = await service.register({
          ...actor,
          displayName: "文案担当",
          ownerId: userId,
          backupId: null,
          expiresAt: new Date(Date.now() + 3600000).toISOString(),
          duties: [{ name: "案内文", origins: ["https://docs.example"] }],
        });
        const dutyId = worker.duties[0]!.id;
        await service.grant({
          ...actor,
          projectId: project.id,
          dutyId,
          expectedVersion: 1,
          operations: ["list", "claim", "renew", "result"],
        });
        const { credential } = await service.issue({ ...actor, dutyId });
        await page.goto(server.baseURL);
        await page.fill('input[name="email"]', ADMIN_EMAIL);
        await page.fill('input[name="password"]', ADMIN_PASSWORD);
        await page.click("[data-login-form] button[type=submit]");
        await expect(page.locator("[data-sidebar-toggle]")).toBeVisible();
        await page.goto(server.baseURL + "/?workspace=" + ws.id + "&project=" + project.id + "&view=list");
        const open = () => page.locator('[data-inline-edit-title="' + task.id + '"]').click();
        const panel = page.locator("[data-worker-panel]");
        const action = (key: string) => panel.locator('[data-worker-action="' + key + '"]');
        const current = panel.locator("[data-worker-result][open] p");
        const reason = "開始時刻は午後3時です。案内に開始時刻を明記してください。";
        const assignments = () =>
          sql.selectFrom("worker_assignments").selectAll().where("task_id", "=", task.id).execute();
        const capture = async (name: string) => {
          if (pilot) await page.screenshot({ animations: "disabled", path: info.outputPath(name + ".png") });
        };
        await open();
        await panel.locator("select").selectOption(dutyId);
        await action("assign").click();
        await expect(action("takeBack")).toBeVisible();
        const [first] = await assignments();
        expect(first?.state).toBe("pending");
        const evidence = observeSubmissions(server.workerRequest);
        const scenario = async (run: () => Promise<string>) => {
          const review = async (assignmentId: string) => {
            expect(await run()).toContain('"status":"review"');
            await action("refresh").click();
            await expect(action("sendBack")).toBeVisible();
            const result = await sql
              .selectFrom("worker_results")
              .select("summary")
              .where("assignment_id", "=", assignmentId)
              .executeTakeFirstOrThrow();
            expect(result.summary).toContain("図書室");
            expect(result.summary).toContain("水曜");
            await expect(current).toHaveText(result.summary);
            await expect(current).toBeVisible();
            expect((await getTask(server, jar, task.id)).task?.completedAt).toBeNull();
            return result.summary;
          };
          const original = await review(first!.id);
          expect(original).not.toMatch(/午後[3３三]時|15[:：]00|15時/);
          await capture("first");
          await panel.locator("textarea").fill(reason);
          if (revoke)
            await service.grant({
              ...actor,
              projectId: project.id,
              dutyId,
              expectedVersion: 2,
              operations: [],
            });
          await action("sendBack").click();
          await expect(action("sendBack")).toBeHidden();
          await expect(panel).toContainText(reason);
          const rows = await assignments();
          const audit = await readPilotAudit(service, actor);
          for (const operation of ["assign", "sendBack"]) {
            expect(audit.filter((item) => item.operation === operation)).toMatchObject([
              {
                outcome: "succeeded",
                actor: "human",
                userId,
                projectId: project.id,
                taskId: task.id,
                dutyId,
                workerId: worker.id,
              },
            ]);
          }
          expect(JSON.stringify(audit).includes(reason)).toBe(false);
          const resultAudit = () =>
            evidence.verify(
              server.db,
              { workspaceId: ws.id, projectId: project.id, workerId: worker.id, dutyId },
              rows.map((row) => ({ assignmentId: row.id, taskId: task.id, attempts: 1 })),
            );
          if (revoke) {
            await resultAudit();
            expect(rows).toMatchObject([{ id: first!.id, state: "returned", reason: "worker_unavailable" }]);
            await expect(panel.locator("[data-worker-result] summary")).toContainText("差し戻し済みの結果");
            await expect(current).toHaveText(original);
            await expect(panel.locator("[data-worker-result]")).toContainText(reason);
            return;
          }
          expect(rows).toHaveLength(2);
          expect(rows.find((r) => r.id === first!.id)).toMatchObject({
            state: "closed",
            reason: "revision_requested",
          });
          const next = rows.find((r) => r.state === "pending")!;
          expect(next.revision_reason).toBe(reason);
          expect(next.id).not.toBe(first!.id);
          await capture("returned");
          const revised = await review(next.id);
          await expect(panel.locator("textarea")).toHaveValue("");
          await capture("revised");
          expect(revised).toMatch(/午後[3３三]時|15[:：]00|15時/);
          expect(revised).not.toBe(original);
          const history = panel.locator("[data-worker-result]:not([open])");
          await history.locator("summary").click();
          await expect(panel.getByText(original, { exact: true })).toBeVisible();
          const ops = await sql
            .selectFrom("worker_operations")
            .select(["assignment_id", "operation", "key_digest", "claim_id"])
            .where("duty_id", "=", dutyId)
            .execute();
          for (const id of [first!.id, next.id]) {
            const group = ops.filter((o) => o.assignment_id === id);
            const claims = group.filter((o) => o.operation === "claim");
            expect(claims).toHaveLength(1);
            const claimId = claims[0]!.claim_id;
            expect(claimId).toBeTruthy();
            expect(group.every((o) => o.claim_id === claimId)).toBe(true);
            expect(group.some((o) => o.operation === "renew")).toBe(true);
            expect(group.filter((o) => o.operation === "result")).toHaveLength(1);
          }
          expect(new Set(ops.map((o) => o.key_digest)).size).toBe(ops.length);
          expect(new Set(ops.map((o) => o.claim_id)).size).toBe(2);
          await page.locator("[data-task-pane-complete-toggle]").click();
          await expect.poll(async () => (await getTask(server, jar, task.id)).task?.completedAt).toBeTruthy();
          await expect
            .poll(async () => (await assignments()).map((r) => r.state))
            .toEqual(["closed", "closed"]);
          await resultAudit();
          const changes = await sql
            .selectFrom("task_activity_events")
            .select(["actor_user_id", "payload_json"])
            .where("task_id", "=", task.id)
            .where("event_type", "=", "task.updated")
            .execute();
          const done = changes.filter((row) => JSON.parse(row.payload_json).after?.completedAt);
          expect(done.map((row) => row.actor_user_id)).toEqual([userId]);
          await page.reload();
          await expect(page.locator("[data-task-pane-complete-toggle]")).toHaveAttribute(
            "aria-pressed",
            "true",
          );
          await expect(panel.locator("[data-worker-result]")).toHaveCount(2);
          await expect(action("sendBack")).toBeHidden();
          await expect(action("assign")).toBeHidden();
          const resultByHeading = (heading: string) =>
            panel
              .locator("[data-worker-result]")
              .filter({ has: page.locator("summary", { hasText: heading }) });
          const sentBack = resultByHeading("差し戻し済みの結果");
          const retained = resultByHeading("過去の結果");
          await expect(sentBack.locator("summary")).toBeVisible();
          await expect(retained.locator("summary")).toBeVisible();
          await capture("completed");
          await sentBack.locator("summary").click();
          await expect(sentBack.getByText(original, { exact: true })).toBeVisible();
          await expect(sentBack).toContainText(reason);
          await retained.locator("summary").click();
          await expect(retained.getByText(revised, { exact: true })).toBeVisible();
        };
        if (pilot) await withPilot(project.id, credential, evidence.request, (run) => scenario(() => run(0)));
        else
          await scenario(async () =>
            JSON.stringify(
              await runOnce(
                dir,
                {
                  origin: "https://prood.test",
                  projectId: project.id,
                  credential,
                  fetch: async (url, init) =>
                    evidence.request(new URL(String(url)).pathname + new URL(String(url)).search, init!),
                },
                async (input) =>
                  input.revisionReason === reason
                    ? "水曜日の午後3時に図書室で開催します。"
                    : "水曜日に図書室で開催します。",
              ),
            ),
          );
      } finally {
        rmSync(dir, { recursive: true, force: true });
        await server.close();
      }
    },
  );
