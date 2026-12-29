import { integrationTasks } from "./work/integration-tasks.js";
import { createOverviewUseCases } from "./work/overview-use-cases.js";
import { createPlanningUseCases } from "./work/planning.js";
import { createAdminUseCases } from "./work/admin-use-cases.js";
import { createAutomationUseCases } from "./work/automation-use-cases.js";
import { createCollaborationUseCases } from "./work/collaboration-use-cases.js";
import { createCustomFieldUseCases } from "./work/custom-fields-use-cases.js";
import { createTaskDependencyUseCases } from "./work/dependencies-use-cases.js";
import { createDevFlowUseCases } from "./work/dev-flow-use-cases.js";
import {
  createIssueKeyHelpers,
  createIssueKeyUseCases,
} from "./work/issue-keys-use-cases.js";
import { createNotificationUseCases } from "./work/notification-use-cases.js";
import { createPortfolioUseCases } from "./work/portfolios-use-cases.js";
import { createProfileUseCases } from "./work/profile-use-cases.js";
import { createProjectMessagesUseCases } from "./work/project-messages-use-cases.js";
import { createProjectUseCases } from "./work/projects-use-cases.js";
import { createSectionUseCases } from "./work/sections-use-cases.js";
import { createScheduleUseCases } from "./work/schedule-use-cases.js";
import { createSearchUseCases } from "./work/search-use-cases.js";
import {
  createWorkRuntime,
  toOutboxEventDto,
  type WorkUseCaseDeps,
  type WorkUseCaseResult,
} from "./work/shared.js";
import { createTaskStartUseCase } from "./work/task-start-use-case.js";
import { createTaskFollowersUseCases } from "./work/task-followers-use-cases.js";
import { createTaskReactionsUseCases } from "./work/task-reactions-use-cases.js";
import { createTaskUseCases } from "./work/tasks-use-cases.js";
import { createBulkTaskUseCases } from "./work/bulk-tasks-use-cases.js";
import { createCsvUseCases } from "./work/csv-use-cases.js";
import {
  createRecurrenceUseCases,
  type TriggerTaskRecurrenceOnCompleteFn,
} from "./work/recurrence-use-cases.js";
import { createTemplateUseCases } from "./work/templates-use-cases.js";
import { createUiPreferencesUseCases } from "./work/ui-preferences-use-cases.js";
import { createUserNavigationUseCases } from "./work/user-navigation-use-cases.js";

export { toOutboxEventDto, type WorkUseCaseDeps, type WorkUseCaseResult };
export type { SignUpDecision } from "./work/admin-use-cases.js";
export { compareWorkspaceSearchItems } from "./work/search-use-cases.js";
export type {
  RunDueScheduledJobInput,
  RunDueScheduledJobResult,
} from "./work/schedule-use-cases.js";
export {
  runDueSoonNotifications,
  type DueSoonSweepResult,
} from "./work/task-followers-use-cases.js";
export {
  enqueueEmailNotificationInTx,
  type EmailSendResult,
  type EmailTransportPort,
  type OutboundEmailMessage,
  type ProcessEmailNotificationsInput,
  type ProcessEmailNotificationsResult,
} from "./work/notification-use-cases.js";

/**
 * Work-item CRUD, effective permission resolution (including inherited subtask visibility),
 * issue-key & dev-project settings, automation, and versioned transactional outbox recording.
 */
export function createWorkUseCases(deps: WorkUseCaseDeps) {
  const runtime = createWorkRuntime(deps);
  const issueKeyHelpers = createIssueKeyHelpers(runtime);

  const recurrenceHooks: {
    onTaskCompletedInTx?: TriggerTaskRecurrenceOnCompleteFn;
  } = {};

  const { createTaskInTx, ...taskUseCases } = createTaskUseCases(
    runtime,
    issueKeyHelpers,
    recurrenceHooks,
  );

  const { triggerTaskRecurrenceOnCompleteInTx, ...recurrenceUseCases } =
    createRecurrenceUseCases(runtime, createTaskInTx);
  recurrenceHooks.onTaskCompletedInTx = triggerTaskRecurrenceOnCompleteInTx;

  const csvUseCases = createCsvUseCases(runtime, createTaskInTx);

  return {
    ...createAutomationUseCases(runtime, issueKeyHelpers, triggerTaskRecurrenceOnCompleteInTx),
    ...createScheduleUseCases(runtime, issueKeyHelpers),
    ...createNotificationUseCases(runtime),
    ...createAdminUseCases(runtime),
    ...integrationTasks(runtime, issueKeyHelpers),
    ...createProjectUseCases(runtime),
    ...createSectionUseCases(runtime),
    ...createSearchUseCases(runtime),
    ...taskUseCases,
    ...createTemplateUseCases(runtime, createTaskInTx),
    ...recurrenceUseCases,
    ...csvUseCases,
    ...createBulkTaskUseCases(runtime, triggerTaskRecurrenceOnCompleteInTx),
    ...createTaskDependencyUseCases(runtime),
    ...createIssueKeyUseCases(runtime),
    ...createTaskStartUseCase(runtime),
    ...createTaskFollowersUseCases(runtime),
    ...createTaskReactionsUseCases(runtime),
    ...createCollaborationUseCases(runtime, issueKeyHelpers),
    ...createUiPreferencesUseCases(runtime),
    ...createUserNavigationUseCases(runtime),
    ...createCustomFieldUseCases(runtime, taskUseCases.updateTask),
    ...createPortfolioUseCases(runtime),
    ...createOverviewUseCases(runtime),
    ...createPlanningUseCases(runtime, createTaskInTx),
    ...createProjectMessagesUseCases(runtime, createTaskInTx),
    ...createProfileUseCases(runtime),
    ...createDevFlowUseCases(
      runtime,
      issueKeyHelpers,
      triggerTaskRecurrenceOnCompleteInTx,
    ),
  };
}
