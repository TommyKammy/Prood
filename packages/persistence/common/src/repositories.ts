import { businessApps } from "./business-apps.js";
import { retentionRepository } from "./repositories/retention.js";
import { sql } from "kysely";
import type { TransactionRepositories } from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import { createApprovalRepositories } from "./repositories/approvals.js";
import { createAutomationRepositories } from "./repositories/automation.js";
import { createCollaborationRepositories } from "./repositories/collaboration.js";
import { createNotificationAndAiRepositories } from "./repositories/notifications-and-ai.js";
import { createOutboxAndRealtimeRepositories } from "./repositories/outbox-and-realtime.js";
import { createProjectRepositories } from "./repositories/projects.js";
import { createRecurrenceCsvRepositories } from "./repositories/recurrence-csv.js";
import type {
  DbExecutor,
  KyselyRepoContext,
  KyselySchemaCapabilities,
} from "./repositories/shared.js";
export type { KyselySchemaCapabilities };
import { createCustomFieldRepositories } from "./repositories/custom-fields.js";
import { createDevFlowRepositories } from "./repositories/dev-flow.js";
import { createPortfolioRepositories } from "./repositories/portfolios.js";
import { createProjectMessageRepositories } from "./repositories/project-messages.js";
import { createTaskRepositories } from "./repositories/tasks.js";
import { createTemplateRepositories } from "./repositories/templates.js";
import { createWorkspacesAndAdminRepositories } from "./repositories/workspaces-and-admin.js";

/**
 * Builds Kysely-backed repositories bound to a single transaction or executor.
 */
export function createKyselyRepositories(
  executor: DbExecutor,
  mapError: (error: unknown) => never,
  assertActive?: () => void,
  driver: DbDriverKind = "sqlite",
  schemaCapabilities?: KyselySchemaCapabilities,
): TransactionRepositories {
  const ctx: KyselyRepoContext = {
    executor,
    mapError,
    assertActive,
    driver,
    ...(schemaCapabilities ? { schemaCapabilities } : {}),
  };

  const {
    workspaces,
    workspaceSettings,
    users,
    userUiPreferences,
    memberships,
    instanceSettings,
    bootstrapTokens,
    workspaceInvitations,
    passwordResetTokens,
  } = createWorkspacesAndAdminRepositories(ctx);

  const { projects, statuses, sections, projectViewTabs, userFavorites, userRecentItems } =
    createProjectRepositories(ctx);

  const { tasks, taskDependencies, issueKeys, dashboard } =
    createTaskRepositories(ctx);

  const { outbox, idempotency, realtimeEvents } =
    createOutboxAndRealtimeRepositories(ctx);

  const {
    automation,
    workflowDeliveries,
    workflowCommands,
    schedules,
    publishedRules,
  } = createAutomationRepositories(ctx);

  const {
    attachments,
    notes,
    taskComments,
    taskTimeline,
    inboxItems,
    taskFollowers,
    taskReactions,
  } = createCollaborationRepositories(ctx);

  const {
    taskApprovals,
    approvalPolicies,
    approvalOperations,
    workflowApprovals,
  } = createApprovalRepositories(ctx);

  const { notifications, ai } = createNotificationAndAiRepositories(ctx);

  const { taskTemplates, projectTemplates } = createTemplateRepositories(ctx);
  const { taskRecurrences, csvExportJobs } = createRecurrenceCsvRepositories(ctx);
  const { customFields } = createCustomFieldRepositories(ctx);
  const { portfolios } = createPortfolioRepositories(ctx);
  const { devFlow } = createDevFlowRepositories(ctx);
  const { projectMessages } = createProjectMessageRepositories(ctx);

  let inAttempt = false;
  return {
    businessApps: businessApps(ctx),
    retention: retentionRepository(ctx),
    async withSavepoint(attempt) {
      assertActive?.();
      if (inAttempt) throw new Error("Concurrent savepoint attempts are not supported");
      inAttempt = true;
      try {
        await sql`SAVEPOINT prood_attempt`.execute(executor);
        try {
          const result = await attempt();
          await sql`RELEASE SAVEPOINT prood_attempt`.execute(executor);
          return result;
        } catch (error) {
          await sql`ROLLBACK TO SAVEPOINT prood_attempt`.execute(executor);
          await sql`RELEASE SAVEPOINT prood_attempt`.execute(executor);
          throw error;
        }
      } finally {
        inAttempt = false;
      }
    },
    automation,
    schedules,
    publishedRules,
    notifications,
    ai,
    taskTemplates,
    projectTemplates,
    taskRecurrences,
    csvExportJobs,
    customFields,
    portfolios,
    devFlow,
    driver,
    workspaces,
    workspaceSettings,
    users,
    userUiPreferences,
    userFavorites,
    userRecentItems,
    memberships,
    projects,
    statuses,
    sections,
    projectViewTabs,
    tasks,
    taskDependencies,
    taskComments,
    taskTimeline,
    taskApprovals,
    approvalPolicies,
    approvalOperations,
    workflowApprovals,
    workflowDeliveries,
    workflowCommands,
    inboxItems,
    taskFollowers,
    taskReactions,
    projectMessages,
    dashboard,
    issueKeys,
    outbox,
    idempotency,
    realtimeEvents,
    instanceSettings,
    bootstrapTokens,
    workspaceInvitations,
    passwordResetTokens,
    attachments,
    notes,
  };
}
