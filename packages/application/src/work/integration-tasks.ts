import { parseIntegrationTaskCreate } from "@prood/domain";
import { integrationCaller } from "../business-app-auth.js";
import { runBusinessAppWrite } from "../business-app-operations.js";
import type { WorkRuntime } from "./shared.js";
import type { IssueKeyHelpers } from "./issue-keys-use-cases.js";

export function integrationTasks({ deps, trackedUow, appendOutbox }: WorkRuntime, helpers: IssueKeyHelpers) {
  return {
    async notifyIntegrationSource(token: string, id: string, key: { recordType: string; recordId: string; purpose: string },
      version: number, state: "resolved" | "deleted") {
      await deps.auditBackpressure?.enforceOrThrow("business_app.operation");
      return trackedUow.run(async repos => {
        const caller = await integrationCaller(repos, token, deps.clock.now(), deps.idGenerator, "task.source-state");
        if (caller.status !== 200) return caller;
        const rows = await repos.businessApps.integrationRows(caller.app, { id });
        const target = rows.length === 1 ? rows[0] : null;
        const task = target && await repos.tasks.findById(target.id, true);
        if (!target || !task || task.projectId !== target.projectId || task.deletedAt) {
          await caller.audit(false);
          return { status: 404 as const };
        }
        const appId = caller.app.id;
        const result = await repos.businessApps.updateSourceState({ appId, ...key }, task.id, version, state);
        await caller.audit(result !== "missing" && result !== "conflict", result === "conflict" ? "VERSION_CONFLICT" : undefined);
        if (result === "conflict") return { status: 409 as const };
        if (result === "missing") return { status: 404 as const };
        if (result === "changed") {
          await appendOutbox(repos, {
            workspaceId: caller.app.workspaceId, projectId: target.projectId,
            actor: { actorType: "system", channel: "api", userId: null },
            eventType: state === "deleted" ? "task.source.deleted" : "task.source.resolved",
            action: state === "deleted" ? "task.source.deleted" : "task.source.resolved",
            outcome: "succeeded", targetType: "task", targetId: task.id,
            reasonCode: null, payload: { taskId: task.id, actorAppId: appId, changes: { sourceState: state } },
          });
        }
        return { status: 200 as const };
      });
    },
    async readIntegrationTasks(token: string, filter: { id: string } | { recordType: string; recordId: string; after: string }) {
      await deps.auditBackpressure?.enforceOrThrow("business_app.operation");
      return trackedUow.run(async repos => {
        const caller = await integrationCaller(repos, token, deps.clock.now(), deps.idGenerator, "task.read");
        if (caller.status !== 200) return caller;
        const rows = await repos.businessApps.integrationRows(caller.app, filter);
        await caller.audit(!("id" in filter) || rows.length === 1);
        if ("id" in filter && rows.length !== 1) return { status: 404 as const };
        const items = rows.slice(0, 100).map(row => ({
          id: row.id, projectId: row.projectId, version: row.version, title: row.title,
          dueOn: row.dueOn, completedAt: row.completedAt,
          state: row.deletedAt ? "removed" : row.triageState === "declined" ? "declined"
            : row.completedAt ? "done" : ["pending", "snoozed"].includes(row.triageState) ? "triage" : "open",
        }));
        return { status: 200 as const, items, workspaceId: caller.app.workspaceId,
          next: rows.length > 100 ? items.at(-1)!.id : null };
      });
    },
    async createIntegrationTask(token: string, body: unknown, key: string | undefined) {
      const parsed = parseIntegrationTaskCreate(body, key);
      if (!parsed.ok) return { status: 400, field: parsed.field, code: parsed.code } as const;
      const { input, idempotencyKey } = parsed;
      const { projectId } = input;
      await deps.auditBackpressure?.enforceOrThrow("business_app.operation");
      return trackedUow.run(async repos => {
        const result = await runBusinessAppWrite(repos, deps.idGenerator, deps.clock.now(), token,
          { projectId, operation: "task.create", input, idempotencyKey },
          async (tx, principal) => {
            // checkBusinessAppAccess holds the project write lock through commit.
            const project = await tx.projects.findById(projectId);
            if (!project || project.deletedAt || project.workspaceId !== principal.workspaceId)
              throw new Error("Integration project changed");
            const statuses = await tx.statuses.listByProject(projectId);
            const { task } = await helpers.insertTaskAndIssueKeyInTx(tx, {
              actor: { actorType: "system", userId: null, channel: "api" },
              effectiveProject: project, storedProjectId: projectId, parentTaskId: null,
              statusId: statuses[0]?.id ?? null, triageState: "pending", title: input.title,
              description: "", assigneeId: null, dueOn: input.dueOn ?? null, creationKind: "create",
              extraPayload: { actorAppId: principal.appId },
            });
            return { id: task.id, version: task.version, result: "created", state: "triage" };
          }, deps.sourceUrlPolicy);
        if (result.status !== 200) return result;
        const task = await repos.tasks.findById(result.data.id);
        if (!task) throw new Error("Missing integration task");
        return { ...result, workspaceId: task.workspaceId, projectId };
      });
    },
  };
}
