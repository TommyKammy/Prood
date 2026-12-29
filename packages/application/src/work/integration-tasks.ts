import { parseIntegrationTaskCreate } from "@prood/domain";
import { runBusinessAppWrite } from "../business-app-operations.js";
import type { WorkRuntime } from "./shared.js";
import type { IssueKeyHelpers } from "./issue-keys-use-cases.js";

export function integrationTasks({ deps, trackedUow }: WorkRuntime, helpers: IssueKeyHelpers) {
  return {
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
            await tx.projects.lockForTaskWrite(projectId);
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
