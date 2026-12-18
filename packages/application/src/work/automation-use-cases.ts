import {
  matchesTrigger,
  parseRule,
  type AutomationCompoundEffectSummary,
  type CompoundAutomationAction,
  type Delivery,
  type EffectReceipt,
  type RuleDefinition,
  type RuleHttpRequestAction,
  type SimulatedAutomationAction,
  type Subscription,
  type TaskField,
} from "../automation.js";
import {
  compileRuleToDraflowWorkflow,
  inspectDraflowWorkflowConstraints,
  type DraflowWorkflowDocument,
} from "../automation-compiler.js";
import {
  isDraflowPublicationError,
  type DraflowHttpGrantIssue,
  type DraflowHttpGrantReport,
  type DraflowPublicationChange,
} from "../draflow-publication.js";
import {
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  isValidEntityId,
  normalizeSearchText,
  type AuditActorContext,
  type ProjectId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { IdGenerator } from "../id.js";
import type {
  ProjectRecord,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  MAX_PARENT_HOPS,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import type { IssueKeyHelpers } from "./issue-keys-use-cases.js";
import { enqueueEmailNotificationInTx } from "./notification-use-cases.js";
import type { TriggerTaskRecurrenceOnCompleteFn } from "./recurrence-use-cases.js";
import {
  fail,
  RebalanceRequiredRetryError,
  RollbackWorkResultError,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

async function buildDraflowReleaseIdempotencyKey(
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  rule: string,
  expectedRevision: number,
  review: string,
): Promise<string> {
  const payload = `${workspaceId}:${projectId}:${rule}:${expectedRevision}:${review}`;
  const digest = await globalThis.crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(payload),
  );
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return `prood_rel_${hex.slice(0, 32)}`;
}

function buildAutomationNoteDocJson(
  idGenerator: IdGenerator,
  title: string,
  body: string,
): string {
  const docId = `doc_${idGenerator.next("not").slice(4)}`;
  const lines = body.replace(/\r\n?/g, "\n").split("\n");
  const blocks = (lines.length > 0 ? lines : [""]).map((line) => ({
    id: `blk_${idGenerator.next("out").slice(4)}`,
    type: "paragraph",
    text: line.length > 0 ? [{ text: line }] : [],
    props: {},
    children: [],
  }));
  return JSON.stringify({
    version: 1,
    id: docId,
    title,
    blocks,
  });
}

export function createAutomationUseCases(
  runtime: WorkRuntime,
  issueKeys: IssueKeyHelpers,
  triggerTaskRecurrenceOnCompleteInTx?: TriggerTaskRecurrenceOnCompleteFn,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    collectProjectTasksInTx,
    rebalanceSiblingsInOwnTx,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  async function allowedValue(
    repos: TransactionRepositories,
    project: ProjectRecord,
    field: TaskField,
    value: string | null,
  ) {
    if (value === null) return true;
    if (field === "statusId")
      return (
        isValidEntityId("sts", value) &&
        (await repos.statuses.findById(value))?.projectId === project.id
      );
    return (
      isValidEntityId("usr", value) &&
      canReadProject(await resolveActorProjectRole(repos, value, project))
    );
  }
  async function visibleFilters(
    repos: TransactionRepositories,
    project: ProjectRecord,
    def: RuleDefinition,
  ) {
    const field = def.when === "status.changed" ? "statusId" : "assigneeId";
    for (const value of [def.from, def.to])
      if (value !== undefined && !(await allowedValue(repos, project, field, value)))
        return false;
    return true;
  }
  async function validExtraActions(
    repos: TransactionRepositories,
    project: ProjectRecord,
    delegateUserId: UserId,
    extraActions: readonly CompoundAutomationAction[] | undefined,
  ): Promise<boolean> {
    if (!extraActions || extraActions.length === 0) return true;
    for (const action of extraActions) {
      if (action.type === "create_subtask") {
        if (
          action.statusId !== undefined &&
          action.statusId !== null &&
          !(await allowedValue(repos, project, "statusId", action.statusId))
        ) {
          return false;
        }
        if (
          action.assigneeId !== undefined &&
          action.assigneeId !== null &&
          !(await allowedValue(repos, project, "assigneeId", action.assigneeId))
        ) {
          return false;
        }
      } else if (action.type === "request_approval") {
        if (
          action.approverUserId === delegateUserId ||
          !isValidEntityId("usr", action.approverUserId) ||
          !canWriteProjectTasks(
            await resolveActorProjectRole(repos, action.approverUserId, project),
          )
        ) {
          return false;
        }
      }
    }
    return true;
  }

  async function validCandidates(
    repos: TransactionRepositories,
    project: ProjectRecord,
    def: RuleDefinition,
    delegateUserId?: UserId,
  ) {
    return (
      (await visibleFilters(repos, project, def)) &&
      ((typeof def.action.value === "object" && def.action.value !== null) ||
        (await allowedValue(
          repos,
          project,
          def.action.field,
          def.action.value as string | null,
        ))) &&
      (delegateUserId
        ? await validExtraActions(repos, project, delegateUserId, def.extraActions)
        : true)
    );
  }

  async function evaluate(
    repos: TransactionRepositories,
    d: Delivery,
    draft?: Subscription,
    options?: { lockForWrite?: boolean },
  ) {
    const lockForWrite = options?.lockForWrite !== false;
    if (lockForWrite) {
      await repos.projects.lockForTaskWrite(d.project);
    }
    const p = d.proposal;
    const task = await repos.tasks.findById(p.task, lockForWrite);
    const resolved = task && (await resolveTaskEffectiveProject(repos, task));
    const sub =
      draft ?? (await repos.automation.rules(d.project)).find((r) => r.rule === d.rule);
    const field = p.definition.action.field;
    const ref = p.definition.action.value;
    const value = ref !== null && typeof ref === "object" ? p.fields[ref.event] : ref;
    const delegateUser = await repos.users.findById(p.delegate);
    const delegateRole = resolved
      ? await resolveActorProjectRole(repos, p.delegate, resolved.project)
      : null;
    const delegateAuthz =
      task && resolved
        ? await evaluateProjectAuthz(
            repos,
            { userId: p.delegate, actorType: "user", channel: "automation" },
            resolved.project,
            {
              resourceType: "task",
              resourceId: task.id,
              resourceVersion: task.version,
              action: "write",
              legacyAllowed: canWriteProjectTasks(delegateRole),
              ...(lockForWrite ? { entryPoint: "worker" as const } : {}),
            },
          )
        : null;
    const hasCreateNote = Boolean(
      p.definition.extraActions?.some((a) => a.type === "create_note"),
    );
    const noteWriteAuthz =
      hasCreateNote && task && resolved
        ? await evaluateProjectAuthz(
            repos,
            { userId: p.delegate, actorType: "user", channel: "automation" },
            resolved.project,
            {
              resourceType: "note",
              resourceId: resolved.project.id,
              resourceVersion: resolved.project.version,
              action: "write",
              legacyAllowed: canWriteProjectTasks(delegateRole),
              ...(lockForWrite ? { entryPoint: "worker" as const } : {}),
            },
          )
        : null;
    const authorized = !!(
      task &&
      resolved &&
      task.workspaceId === d.organization &&
      resolved.project.id === d.project &&
      sub?.enabled &&
      sub.delegation === p.delegation &&
      sub.actor === p.delegate &&
      delegateUser &&
      delegateUser.disabledAt === null &&
      delegateAuthz?.allowed &&
      (!hasCreateNote || noteWriteAuthz?.allowed) &&
      (await visibleFilters(repos, resolved.project, p.definition)) &&
      (await allowedValue(repos, resolved.project, field, value)) &&
      (await validExtraActions(
        repos,
        resolved.project,
        p.delegate,
        p.definition.extraActions,
      ))
    );
    const subtaskDepthExceeded = Boolean(
      resolved &&
        p.definition.extraActions?.some((a) => a.type === "create_subtask") &&
        resolved.depth + 1 >= MAX_PARENT_HOPS,
    );
    const status = !authorized
      ? "denied"
      : task!.version !== p.version ||
          (p.definition.ifUnassigned && task!.assigneeId !== null) ||
          subtaskDepthExceeded
        ? "skipped"
        : "prepared";
    return {
      status, field, value, authorized, task, resolved, delegateRole,
      activeDelegate: delegateUser?.disabledAt === null,
    };
  }

  // Shared by dispatch retries and the read-only receipt port. Both hold
  // lockOperation(workspace, run) until the surrounding transaction ends.
  async function checkBusinessReceipt(
    repos: TransactionRepositories,
    d: Delivery,
    run: string,
    evaluation: Awaited<ReturnType<typeof evaluate>>,
  ) {
    const { organization: workspace, project: projectId, event, rule, revision } = d;
    const { task, resolved, field, value } = evaluation;
    const def = d.proposal.definition;
    const hasExtraActions = Boolean(def.extraActions?.length);
    const hasHttpRequest = Boolean(def.httpRequest);
    const input = JSON.stringify([
      workspace,
      projectId,
      event,
      rule,
      revision,
      d.proposal.task,
      d.proposal.version,
      d.proposal.delegate,
      d.proposal.delegation,
      field,
      value,
      def.apply === true,
      def.reversible === true,
      def.ifUnassigned === true,
      ...(hasExtraActions || hasHttpRequest
        ? [def.extraActions ?? [], def.httpRequest ?? null]
        : []),
    ]);
    const prior = await repos.automation.receipt(workspace, run);
    if (!prior) return { input, response: null };
    if (prior.input !== input) return { input, response: { status: "conflict" as const } };
    if (!evaluation.activeDelegate) {
      return { input, response: { status: "denied" as const } };
    }
    const replayReadAuthz =
      task && resolved && resolved.project.id === projectId
        ? await evaluateProjectAuthz(
            repos,
            {
              userId: d.proposal.delegate,
              actorType: "user",
              channel: "automation",
            },
            resolved.project,
            {
              resourceType: "task",
              resourceId: task.id,
              resourceVersion: task.version,
              action: "read",
              legacyAllowed: canReadProject(evaluation.delegateRole),
              entryPoint: "worker",
            },
          )
        : null;
    if (!replayReadAuthz?.allowed) return { input, response: { status: "denied" as const } };
    return {
      input,
      response: { status: prior.status, ...(prior.effects ? { effects: prior.effects } : {}) },
    };
  }

  async function applyCompoundActionsInTx(
    repos: TransactionRepositories,
    d: Delivery,
    project: ProjectRecord,
    task: TaskRecord,
    run: string,
    extraActions: readonly CompoundAutomationAction[],
  ): Promise<AutomationCompoundEffectSummary> {
    const summary: AutomationCompoundEffectSummary = {
      commentIds: [],
      subtaskIds: [],
      approvalIds: [],
      noteIds: [],
    };
    const nowIso = deps.clock.now().toISOString();
    const autoActor: AuditActorContext = {
      actorType: "user",
      userId: d.proposal.delegate,
      channel: "automation",
      parentRun: run,
    };

    for (const action of extraActions) {
      if (action.type === "add_comment") {
        const commentId = deps.idGenerator.next("cmt");
        await repos.taskComments.create({
          id: commentId,
          workspaceId: d.organization,
          taskId: task.id,
          authorUserId: d.proposal.delegate,
          body: action.body,
          mentionedUserIds: [],
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId: d.organization,
          projectId: d.project,
          eventType: "task.comment.created",
          action: "task.comment.create",
          outcome: "succeeded",
          actor: autoActor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            projectId: d.project,
            commentId,
            rule: d.rule,
            revision: d.revision,
            run,
            origin: d.proposal.origin,
          },
        });
        summary.commentIds.push(commentId);
      } else if (action.type === "create_subtask") {
        const { task: subtask, event: subtaskEvent } =
          await issueKeys.insertTaskAndIssueKeyInTx(
          repos,
          {
            actor: autoActor,
            effectiveProject: project,
            storedProjectId: null,
            parentTaskId: task.id,
            statusId: action.statusId ?? null,
            title: action.title,
            description: "",
            assigneeId: action.assigneeId ?? null,
            dueOn: null,
            creationKind: "subtask",
            automationCause: d,
            extraPayload: {
              rule: d.rule,
              revision: d.revision,
              run,
              origin: d.proposal.origin,
            },
          },
        );
        if (subtask.assigneeId && subtask.assigneeId !== d.proposal.delegate) {
          await enqueueEmailNotificationInTx(repos, deps, {
            workspaceId: d.organization,
            projectId: d.project,
            recipientUserId: subtask.assigneeId,
            kind: "task_assigned",
            sourceEventId: subtaskEvent.eventId,
            taskId: subtask.id,
          });
        }
        summary.subtaskIds.push(subtask.id);
      } else if (action.type === "request_approval") {
        const existingApprovals = await repos.taskApprovals.listByTask(task.id);
        const alreadyPending = existingApprovals.some(
          (item) =>
            item.status === "pending" &&
            item.approverUserId === action.approverUserId &&
            (item.source === undefined || item.source === "manual"),
        );
        if (alreadyPending) {
          summary.skippedApprovalCount = (summary.skippedApprovalCount ?? 0) + 1;
          continue;
        }
        const approvalId = deps.idGenerator.next("apr");
        const requestNote = action.note ?? "";
        await repos.taskApprovals.create({
          id: approvalId,
          workspaceId: d.organization,
          taskId: task.id,
          requestedBy: d.proposal.delegate,
          approverUserId: action.approverUserId,
          requestNote,
          createdAt: nowIso,
        });
        await repos.inboxItems.create({
          id: deps.idGenerator.next("ibx"),
          workspaceId: d.organization,
          recipientUserId: action.approverUserId,
          kind: "approval_requested",
          actorUserId: d.proposal.delegate,
          projectId: d.project,
          taskId: task.id,
          commentId: null,
          approvalId,
          title: task.title,
          bodyPreview: requestNote.slice(0, 200),
          createdAt: nowIso,
        });
        const approvalEv = await appendOutbox(repos, {
          workspaceId: d.organization,
          projectId: d.project,
          eventType: "task.approval.requested",
          action: "task.approval.request",
          outcome: "succeeded",
          actor: autoActor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            projectId: d.project,
            approvalId,
            approverUserId: action.approverUserId,
            rule: d.rule,
            revision: d.revision,
            run,
            origin: d.proposal.origin,
          },
        });
        await enqueueEmailNotificationInTx(repos, deps, {
          workspaceId: d.organization,
          projectId: d.project,
          recipientUserId: action.approverUserId,
          kind: "approval_requested",
          sourceEventId: approvalEv.eventId,
          taskId: task.id,
          approvalId,
        });
        summary.approvalIds.push(approvalId);
      } else if (action.type === "create_note") {
        const noteId = deps.idGenerator.next("not");
        const docJson = buildAutomationNoteDocJson(
          deps.idGenerator,
          action.title,
          action.body,
        );
        const searchText = normalizeSearchText(`${action.title}\n${action.body}`);
        const createdNote = await repos.notes.create({
          id: noteId,
          workspaceId: d.organization,
          projectId: d.project,
          title: action.title,
          icon: null,
          docJson,
          searchText,
          createdBy: d.proposal.delegate,
          createdAt: nowIso,
        });
        await repos.notes.createRevision({
          id: deps.idGenerator.next("nrv"),
          noteId: createdNote.id,
          workspaceId: d.organization,
          version: createdNote.version,
          title: createdNote.title,
          docJson: createdNote.docJson,
          createdBy: d.proposal.delegate,
          createdAt: nowIso,
        });
        await appendOutbox(repos, {
          workspaceId: d.organization,
          projectId: d.project,
          eventType: "note.created",
          action: "note.create",
          outcome: "succeeded",
          actor: autoActor,
          targetType: "note",
          targetId: createdNote.id,
          reasonCode: null,
          payload: {
            noteId: createdNote.id,
            projectId: d.project,
            taskId: task.id,
            title: createdNote.title,
            rule: d.rule,
            revision: d.revision,
            run,
            origin: d.proposal.origin,
          },
        });
        summary.noteIds.push(createdNote.id);
      }
    }
    return summary;
  }

  async function change(
    repos: TransactionRepositories,
    d: Delivery,
    project: ProjectRecord,
    task: TaskRecord,
    field: TaskField,
    value: string | null,
    run: string,
    undo: boolean,
    didRebalance = false,
  ) {
    const nowIso = deps.clock.now().toISOString();
    const automationActor: AuditActorContext = {
      actorType: "user",
      userId: d.proposal.delegate,
      channel: "automation",
      parentRun: run,
    };
    const updated = await repos.tasks.update(task.id, {
      ...(field === "assigneeId"
        ? { assigneeId: value as UserId | null }
        : { statusId: value as StatusId | null }),
      updatedAt: nowIso,
    });
    if (!updated) throw Error("Task disappeared during operation");
    const updateEvent = await appendOutbox(
      repos,
      {
        workspaceId: d.organization,
        projectId: d.project,
        eventType: "task.updated",
        action: "task.update",
        outcome: "succeeded",
        actor: automationActor,
        targetType: "task",
        targetId: task.id,
        reasonCode: null,
        payload: {
          taskId: task.id,
          projectId: d.project,
          taskVersion: updated.version,
          before: { statusId: task.statusId, assigneeId: task.assigneeId },
          after: { statusId: updated.statusId, assigneeId: updated.assigneeId },
          changes: { [field]: value },
          rule: d.rule,
          revision: d.revision,
          run,
          origin: d.proposal.origin,
          compensation: undo,
        },
      },
      undefined,
      d,
    );
    if (
      !undo &&
      field === "assigneeId" &&
      updated.assigneeId !== null &&
      updated.assigneeId !== task.assigneeId &&
      updated.assigneeId !== d.proposal.delegate
    ) {
      await enqueueEmailNotificationInTx(repos, deps, {
        workspaceId: d.organization,
        projectId: d.project,
        recipientUserId: updated.assigneeId,
        kind: "task_assigned",
        sourceEventId: updateEvent.eventId,
        taskId: task.id,
      });
    }
    if (
      !undo &&
      field === "statusId" &&
      task.deletedAt === null &&
      updated.deletedAt === null &&
      task.completedAt === null &&
      updated.statusId !== null &&
      updated.statusId !== task.statusId &&
      triggerTaskRecurrenceOnCompleteInTx
    ) {
      const nextStatus = await repos.statuses.findById(updated.statusId);
      if (nextStatus?.category === "done") {
        const prevStatus =
          task.statusId !== null
            ? await repos.statuses.findById(task.statusId)
            : null;
        if (prevStatus?.category !== "done") {
          await triggerTaskRecurrenceOnCompleteInTx(
            repos,
            automationActor,
            project,
            updated,
            nowIso,
            didRebalance,
            d,
          );
        }
      }
    }
    return updated.version;
  }

  return {
    async manageAutomation(
      actor: AuditActorContext,
      projectId: ProjectId,
      rule: string,
      command: Record<string, unknown>,
    ): Promise<
      WorkUseCaseResult<{
        rule: string;
        revision: number;
        project: ProjectId;
        delegate: UserId;
        delegateName: string;
        projectName: string;
        labels: Record<string, string>;
        enabled: boolean;
        definition: RuleDefinition;
        draflowWorkflowId?: string | null;
        draflowRevision?: number | null;
        draflowReviewDigest?: string | null;
        httpGrantCheckedAt?: string | null;
        workflow?: DraflowWorkflowDocument;
        draflow?: {
          connected: boolean;
          workflowId: string;
          activeRevision?: number | null;
          review?: string;
          changes?: readonly DraflowPublicationChange[];
          httpGrants?: DraflowHttpGrantReport;
        };
      }>
    > {
      const op = command.op;
      if (
        !/^[A-Za-z0-9_-]{1,80}$/.test(rule) ||
        typeof op !== "string" ||
        !["preview", "check_grants", "publish", "stop"].includes(op) ||
        Object.keys(command).some(
          (k) =>
            ![
              "op",
              "revision",
              "definition",
              "delegate",
              "review",
              "requireHttpGrants",
              "compareActive",
            ].includes(k),
        ) ||
        (command.review !== undefined &&
          (typeof command.review !== "string" ||
            !/^[a-f0-9]{64}$/.test(command.review))) ||
        (command.requireHttpGrants !== undefined &&
          typeof command.requireHttpGrants !== "boolean") ||
        (command.compareActive !== undefined &&
          typeof command.compareActive !== "boolean")
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const stop = op === "stop";
      const checkGrants = op === "check_grants";
      const preview = op === "preview";
      if (op === "publish") {
        const blocked = await checkAuditBackpressure<never>(
          "automation.rule.manage",
        );
        if (blocked) return blocked;
      }

      const recordPublishDenial = async (
        workspaceId: WorkspaceId,
        reasonCode: string,
        payload: Record<string, unknown>,
      ) => {
        await trackedUow.run(async (repos) => {
          await appendOutbox(repos, {
            workspaceId,
            projectId,
            eventType: "automation.rule.publish.denied",
            action: "automation." + op,
            outcome: "denied",
            actor,
            targetType: "rule",
            targetId: rule,
            reasonCode,
            payload: { rule, ...payload },
          });
        });
      };

      // Tx 1: Authorize, validate inputs & revision, and compile Draflow workflow
      // graph without holding a DB transaction across external Draflow HTTP I/O.
      const isReadOnlyManageOp = preview || checkGrants;
      const runManagePrep = isReadOnlyManageOp
        ? trackedUow.runReadOnly
        : trackedUow.run;
      const prepared = await runManagePrep(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project || !actor.userId) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        const manageRole = await resolveActorProjectRole(
          repos,
          actor.userId,
          project,
        );
        const manageAdminAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          project,
          {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "admin",
            legacyAllowed: canManageProject(manageRole),
          },
        );
        if (!manageAdminAuthz.allowed) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        if (
          !isReadOnlyManageOp &&
          !(await repos.projects.lockForTaskWrite(projectId))
        ) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        const prior = (await repos.automation.rules(projectId)).find(
          (r) => r.rule === rule,
        );
        const expected = prior?.revision ?? 0;
        if (
          (!checkGrants || command.revision !== undefined) &&
          command.revision !== expected
        ) {
          if (op === "publish" || op === "stop") {
            await appendOutbox(repos, {
              workspaceId: project.workspaceId,
              projectId,
              eventType: "automation.rule.publish.denied",
              action: "automation." + op,
              outcome: "denied",
              actor,
              targetType: "rule",
              targetId: rule,
              reasonCode: "revision_conflict",
              payload: {
                rule,
                revision: expected,
                requestedRevision: command.revision,
                driftKind: "revision_conflict",
              },
            });
          }
          return fail<never>(409, "CONFLICT", "error.conflict", {
            currentVersion: expected,
            details: {
              driftKind: "revision_conflict",
              currentRevision: expected,
            },
          });
        }
        if (stop && !prior) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        const definition = stop ? prior!.definition : parseRule(command.definition);
        if (
          !definition ||
          (!stop &&
            (command.delegate !== actor.userId ||
              !(await validCandidates(repos, project, definition, actor.userId))))
        ) {
          return fail<never>(400, "VALIDATION_ERROR", "error.validation");
        }
        let workflow: DraflowWorkflowDocument;
        try {
          workflow = compileRuleToDraflowWorkflow({
            workspaceId: project.workspaceId,
            projectId,
            ruleId: rule,
            definition,
          });
        } catch {
          return fail<never>(400, "VALIDATION_ERROR", "error.validation");
        }
        const constraints = inspectDraflowWorkflowConstraints(workflow);
        if (!constraints.valid) {
          return fail<never>(400, "VALIDATION_ERROR", "error.validation");
        }

        const delegate = stop ? prior!.actor : actor.userId;
        const visibleDelegate =
          !stop ||
          canReadProject(
            await resolveActorProjectRole(repos, delegate, project),
          );
        const delegateName = visibleDelegate
          ? ((await repos.users.findById(delegate))?.displayName ?? delegate)
          : delegate;
        const labels: Record<string, string> = {};
        if (!stop) {
          const labelIds: unknown[] = [
            definition.from,
            definition.to,
            definition.action.value,
          ];
          for (const extra of definition.extraActions ?? []) {
            if (extra.type === "create_subtask") {
              labelIds.push(extra.assigneeId, extra.statusId);
            } else if (extra.type === "request_approval") {
              labelIds.push(extra.approverUserId);
            }
          }
          for (const id of labelIds) {
            if (typeof id !== "string" || labels[id]) continue;
            if (isValidEntityId("usr", id)) {
              labels[id] = (await repos.users.findById(id))?.displayName ?? id;
            }
            if (isValidEntityId("sts", id)) {
              labels[id] = (await repos.statuses.findById(id))?.name ?? id;
            }
          }
        }
        return {
          ok: true as const,
          data: {
            workspaceId: project.workspaceId,
            projectName: project.name,
            prior,
            expected,
            definition,
            workflow,
            delegate,
            delegateName,
            labels,
          },
        };
      });

      if (!prepared.ok) {
        return prepared;
      }

      const {
        workspaceId,
        projectName,
        prior,
        expected,
        definition,
        workflow,
        delegate,
        delegateName,
        labels,
      } = prepared.data;
      const baseData = {
        project: projectId,
        projectName,
        labels,
        rule,
        revision: expected + 1,
        delegate,
        delegateName,
        definition,
        enabled: !stop,
      };
      const draflowPort = deps.draflowPublication;
      const hasHttpRequest = Boolean(definition.httpRequest);

      // Read-only Phase 9–10 preview / HTTP grant inspection (outside DB tx)
      if (preview || checkGrants) {
        if (!draflowPort) {
          const unconfiguredIssues: DraflowHttpGrantIssue[] = hasHttpRequest
            ? [
                {
                  workflowId: workflow.id,
                  nodeId: "http_effect",
                  method: definition.httpRequest!.method,
                  destination: definition.httpRequest!.url,
                  credentialRefs: definition.httpRequest!.credentialRef
                    ? [definition.httpRequest!.credentialRef]
                    : [],
                  grantStatus: "unavailable",
                },
              ]
            : [];
          if (checkGrants && hasHttpRequest) {
            return fail(422, "HTTP_GRANT_DRIFT", "error.httpGrantDrift", {
              details: {
                workflowId: workflow.id,
                driftKind: "draflow_unconfigured",
                issues: unconfiguredIssues,
              },
            });
          }
          return {
            ok: true,
            data: {
              ...baseData,
              workflow,
              draflow: {
                connected: false,
                workflowId: workflow.id,
                httpGrants: {
                  workflowId: workflow.id,
                  blocked: unconfiguredIssues.length > 0,
                  issues: unconfiguredIssues,
                },
              },
            },
          };
        }

        try {
          const compareActive =
            command.compareActive !== undefined ? command.compareActive : true;
          if (checkGrants) {
            const httpGrants = await draflowPort.checkHttpGrants({
              workspaceId,
              workflow,
              compareActive,
            });
            return {
              ok: true,
              data: {
                ...baseData,
                workflow,
                draflow: {
                  connected: true,
                  workflowId: workflow.id,
                  activeRevision: httpGrants.activeRevision ?? null,
                  httpGrants,
                },
              },
            };
          }
          const [comparison, httpGrants] = await Promise.all([
            draflowPort.previewPublication({
              workspaceId,
              workflow,
              compareActive,
            }),
            draflowPort.checkHttpGrants({
              workspaceId,
              workflow,
              compareActive,
            }),
          ]);
          return {
            ok: true,
            data: {
              ...baseData,
              workflow,
              draflow: {
                connected: true,
                workflowId: comparison.workflowId,
                activeRevision: comparison.activeRevision,
                review: comparison.review,
                changes: comparison.changes,
                httpGrants,
              },
            },
          };
        } catch (error) {
          if (isDraflowPublicationError(error)) {
            if (error.kind === "unauthorized" || error.kind === "forbidden") {
              return fail(403, "FORBIDDEN", "error.forbidden");
            }
            if (error.kind === "invalid_workflow") {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
          }
          throw error;
        }
      }

      // Phase 9–10 checked release against Draflow before switching production rule
      let draflowWorkflowId: string | null =
        stop ? (prior?.draflowWorkflowId ?? workflow.id) : workflow.id;
      let draflowRevision: number | null = prior?.draflowRevision ?? null;
      let draflowReviewDigest: string | null = prior?.draflowReviewDigest ?? null;
      let httpGrantCheckedAt: string | null = prior?.httpGrantCheckedAt ?? null;
      let grantStatusAudit = "not_checked";

      if (!stop) {
        if (!draflowPort) {
          if (hasHttpRequest || command.requireHttpGrants === true) {
            const issues: DraflowHttpGrantIssue[] = hasHttpRequest
              ? [
                  {
                    workflowId: workflow.id,
                    nodeId: "http_effect",
                    method: definition.httpRequest!.method,
                    destination: definition.httpRequest!.url,
                    credentialRefs: definition.httpRequest!.credentialRef
                      ? [definition.httpRequest!.credentialRef]
                      : [],
                    grantStatus: "unavailable",
                  },
                ]
              : [];
            await recordPublishDenial(workspaceId, "http_grant_drift", {
              revision: expected,
              workflowId: workflow.id,
              driftKind: "draflow_unconfigured",
              grantStatus: "unavailable",
              issues,
            });
            return fail(422, "HTTP_GRANT_DRIFT", "error.httpGrantDrift", {
              details: {
                workflowId: workflow.id,
                driftKind: "draflow_unconfigured",
                issues,
              },
            });
          }
        } else {
          if (typeof command.review !== "string") {
            await recordPublishDenial(workspaceId, "review_required", {
              revision: expected,
              workflowId: workflow.id,
              driftKind: "review_required",
            });
            return fail(400, "VALIDATION_ERROR", "error.validation", {
              details: {
                workflowId: workflow.id,
                driftKind: "review_required",
              },
            });
          }
          if (hasHttpRequest && command.requireHttpGrants === false) {
            await recordPublishDenial(workspaceId, "http_grant_drift", {
              revision: expected,
              workflowId: workflow.id,
              reviewDigest: command.review,
              driftKind: "http_grants_required",
              grantStatus: "blocked",
            });
            return fail(400, "VALIDATION_ERROR", "error.validation", {
              details: {
                workflowId: workflow.id,
                driftKind: "http_grants_required",
              },
            });
          }
          const requireHttpGrants =
            hasHttpRequest || command.requireHttpGrants !== false;
          const idempotencyKey = await buildDraflowReleaseIdempotencyKey(
            workspaceId,
            projectId,
            rule,
            expected,
            command.review,
          );
          try {
            const release = await draflowPort.releaseWorkflow({
              workspaceId,
              workflow,
              review: command.review,
              idempotencyKey,
              requireHttpGrants,
            });
            draflowWorkflowId = release.workflowId;
            draflowRevision = release.draflowRevision;
            draflowReviewDigest = release.review;
            if (requireHttpGrants) {
              httpGrantCheckedAt = deps.clock.now().toISOString();
              grantStatusAudit = "matched";
            } else {
              httpGrantCheckedAt = null;
              grantStatusAudit = "skipped";
            }
          } catch (error) {
            if (isDraflowPublicationError(error)) {
              if (error.kind === "http_grant_drift") {
                await recordPublishDenial(workspaceId, "http_grant_drift", {
                  revision: expected,
                  workflowId: workflow.id,
                  reviewDigest: command.review,
                  driftKind: "http_grant_drift",
                  grantStatus: error.issues[0]?.grantStatus ?? "blocked",
                  issues: error.issues,
                });
                return fail(422, "HTTP_GRANT_DRIFT", "error.httpGrantDrift", {
                  details: {
                    workflowId: workflow.id,
                    driftKind: "http_grant_drift",
                    issues: error.issues,
                  },
                });
              }
              if (error.kind === "revision_conflict") {
                await recordPublishDenial(workspaceId, "revision_conflict", {
                  revision: expected,
                  workflowId: workflow.id,
                  reviewDigest: command.review,
                  driftKind: "revision_conflict",
                });
                return fail(409, "CONFLICT", "error.conflict", {
                  currentVersion: expected,
                  details: {
                    workflowId: workflow.id,
                    driftKind: "revision_conflict",
                  },
                });
              }
              if (error.kind === "unauthorized" || error.kind === "forbidden") {
                await recordPublishDenial(workspaceId, "draflow_forbidden", {
                  revision: expected,
                  workflowId: workflow.id,
                  reviewDigest: command.review,
                });
                return fail(403, "FORBIDDEN", "error.forbidden");
              }
              if (error.kind === "invalid_workflow") {
                await recordPublishDenial(workspaceId, "invalid_workflow", {
                  revision: expected,
                  workflowId: workflow.id,
                });
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
              await recordPublishDenial(workspaceId, "draflow_unavailable", {
                revision: expected,
                workflowId: workflow.id,
              });
              return fail(503, "SERVICE_UNAVAILABLE", "error.serviceUnavailable");
            }
            throw error;
          }
        }
      }

      // Tx 2: Re-verify project management permission and commit production rule atomically.
      const committed = await trackedUow.run(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project || !actor.userId) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        const commitRole = await resolveActorProjectRole(
          repos,
          actor.userId,
          project,
        );
        const commitAdminAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          project,
          {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "admin",
            legacyAllowed: canManageProject(commitRole),
          },
        );
        if (!commitAdminAuthz.allowed) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        if (!(await repos.projects.lockForTaskWrite(projectId))) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        const nowIso = deps.clock.now().toISOString();
        const saved = await repos.automation.save(
          {
            ...baseData,
            workspaceId: project.workspaceId,
            actor: delegate,
            delegation:
              !prior || !prior.enabled || stop || prior.actor !== delegate
                ? baseData.revision
                : prior.delegation,
            draflowWorkflowId,
            draflowRevision,
            draflowReviewDigest,
            httpGrantCheckedAt,
            createdAt: prior?.createdAt ?? nowIso,
            updatedAt: nowIso,
          },
          expected,
        );
        if (!saved) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId,
            eventType: "automation.rule.publish.denied",
            action: "automation." + op,
            outcome: "denied",
            actor,
            targetType: "rule",
            targetId: rule,
            reasonCode: "revision_conflict",
            payload: {
              rule,
              revision: expected,
              workflowId: draflowWorkflowId,
              draflowRevision,
              reviewDigest: draflowReviewDigest,
              driftKind: "revision_conflict",
            },
          });
          return fail<never>(409, "CONFLICT", "error.conflict", {
            details: { driftKind: "revision_conflict" },
          });
        }
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: "automation.rule." + op,
          action: "automation." + op,
          outcome: "succeeded",
          actor,
          targetType: "rule",
          targetId: rule,
          reasonCode: null,
          payload: {
            rule,
            delegate,
            revision: baseData.revision,
            enabled: baseData.enabled,
            ...(draflowWorkflowId ? { workflowId: draflowWorkflowId } : {}),
            ...(draflowRevision !== null ? { draflowRevision } : {}),
            ...(draflowReviewDigest ? { reviewDigest: draflowReviewDigest } : {}),
            ...(stop ? {} : { grantStatus: grantStatusAudit }),
          },
        });
        return {
          ok: true as const,
          data: {
            ...baseData,
            draflowWorkflowId,
            draflowRevision,
            draflowReviewDigest,
            httpGrantCheckedAt,
          },
        };
      });

      return committed;
    },

    async manualAutomation(
      actor: AuditActorContext,
      projectId: ProjectId,
      rule: string,
      id: TaskPublicId,
    ): Promise<WorkUseCaseResult<{ event: string }>> {
      return trackedUow.run(async (repos) => {
        if (!(await repos.projects.lockForTaskWrite(projectId)))
          return fail(404, "NOT_FOUND", "error.notFound");
        const task = await repos.tasks.findById(id, true);
        const resolved = task && (await resolveTaskEffectiveProject(repos, task));
        if (!task || !resolved || resolved.project.id !== projectId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const manualRole = await resolveActorProjectRole(
          repos,
          actor.userId,
          resolved.project,
        );
        const manualWriteAuthz = await evaluateProjectAuthz(
          repos,
          actor,
          resolved.project,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(manualRole),
          },
        );
        if (!manualWriteAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const sub = (await repos.automation.rules(projectId)).find(
          (r) => r.rule === rule && r.enabled && r.definition.when === "manual",
        );
        if (!sub) return fail(404, "NOT_FOUND", "error.notFound");
        const e = await appendOutbox(
          repos,
          {
            workspaceId: task.workspaceId,
            projectId,
            eventType: "task.manual",
            action: "automation.start",
            outcome: "succeeded",
            actor,
            targetType: "task",
            targetId: id,
            reasonCode: null,
            payload: {
              rule,
              taskVersion: task.version,
              statusId: task.statusId,
              assigneeId: task.assigneeId,
            },
          },
          sub,
        );
        return { ok: true, data: { event: e.eventId } };
      });
    },

    // Internal worker port; the queue's stored intent is authoritative. Stage 8.2 only prepares changes.
    async prepareAutomation(
      workspace: WorkspaceId,
      event: string,
      rule: string,
      run: string,
      projectId: ProjectId,
      revision: number,
    ) {
      return trackedUow.run(async (repos) => {
        const d = await repos.automation.intent(workspace, event, rule);
        if (!d || d.project !== projectId || d.revision !== revision)
          return { status: "denied" } as const;
        const { status, field, value, authorized } = await evaluate(repos, d);
        const p = d.proposal;
        if (await repos.automation.firstCheck(d, run, status))
          await appendOutbox(repos, {
            workspaceId: workspace,
            projectId: d.project,
            eventType: "automation." + status,
            action: "automation.prepare",
            outcome: authorized ? "succeeded" : "denied",
            actor: { userId: p.delegate, actorType: "user", channel: "automation" },
            targetType: "rule",
            targetId: rule,
            reasonCode: status === "prepared" ? null : status,
            payload: {
              origin: p.origin,
              delegate: p.delegate,
              rule,
              revision: d.revision,
              run,
              cause: event,
              ...(authorized && { taskId: p.task, field }),
            },
          });
        return status === "prepared"
          ? ({ status, field, value } as const)
          : ({ status } as const);
      });
    },

    /** Draflow NodeHost.lookupBusinessReceipt. Never dispatch, create a
     * review event, or infer absence from a missing row after retention. */
    async lookupBusinessReceipt(request: {
      organization: string;
      project: string;
      event: string;
      rule: string;
      revision: number;
      run: string;
    }) {
      const { organization, project, event, rule, revision, run } = request;
      if (!isValidEntityId("wks", organization) || !isValidEntityId("prj", project) || !run) {
        return { status: "conflict" as const };
      }
      return deps.uow.run(async (repos) => {
        await repos.automation.lockOperation(organization, run);
        const d = await repos.automation.intent(organization, event, rule);
        if (!d) {
          const prior = await repos.automation.receipt(organization, run);
          return { status: prior ? "conflict" as const : "review" as const };
        }
        if (d.organization !== organization || d.project !== project || d.revision !== revision ||
            d.event !== event || d.rule !== rule || !d.proposal.definition.apply) {
          return { status: "conflict" as const };
        }
        const known = (await repos.automation.confirmed(organization, event, rule)) ??
          (await repos.automation.operationRun(event, rule));
        if (known && known !== run) return { status: "conflict" as const };
        const evaluation = await evaluate(repos, d, undefined, { lockForWrite: false });
        const { response } = await checkBusinessReceipt(repos, d, run, evaluation);
        return { status: response?.status ?? ("review" as const) };
      });
    },

    async executeAutomation(
      workspace: WorkspaceId,
      event: string,
      rule: string,
      run: string,
      projectId: ProjectId,
      revision: number,
      probe = false,
      canStart: () => boolean = () => true,
    ) {
      type HttpDispatchPlan = {
        taskId: TaskPublicId;
        delegateUserId: UserId;
        origin: UserId | null;
        request: RuleHttpRequestAction;
        effects: AutomationCompoundEffectSummary;
      };
      type ExecuteTxOutcome = {
        response:
          | { status: "conflict" | "denied" | "canceled" | "review" }
          | {
              status: "prepared" | "skipped" | "denied" | "applied";
              effects?: AutomationCompoundEffectSummary;
            };
        httpDispatchPlan: HttpDispatchPlan | null;
      };

      let committedOutcome!: ExecuteTxOutcome;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          committedOutcome = await trackedUow.run<ExecuteTxOutcome>(async (repos) => {
            await repos.automation.lockOperation(workspace, run);
            const d = await repos.automation.intent(workspace, event, rule);
            if (!d || d.project !== projectId || d.revision !== revision ||
                d.organization !== workspace || d.event !== event || d.rule !== rule)
              return { response: { status: "conflict" } as const, httpDispatchPlan: null };
            const evaluation = await evaluate(repos, d);
            const { task, resolved, authorized, field, value, status } = evaluation;
            const def = d.proposal.definition;
            const hasExtraActions = Boolean(def.extraActions?.length);
            const hasHttpRequest = Boolean(def.httpRequest);
            const { input, response } = await checkBusinessReceipt(repos, d, run, evaluation);
            if (response) return { response, httpDispatchPlan: null };
            if (!def.apply)
              return {
                response: { status } as { status: "prepared" | "skipped" | "denied" },
                httpDispatchPlan: null,
              };
            const known =
              (await repos.automation.confirmed(workspace, event, rule)) ??
              (await repos.automation.operationRun(event, rule));
            if (known && known !== run)
              return { response: { status: "conflict" } as const, httpDispatchPlan: null };
            if (!canStart())
              return { response: { status: "canceled" } as const, httpDispatchPlan: null };
            if (probe) {
              if (await repos.automation.firstCheck(d, run, "review"))
                await appendOutbox(repos, {
                  workspaceId: workspace,
                  projectId,
                  eventType: "automation.review",
                  action: "automation.lookup",
                  outcome: "succeeded",
                  actor: {
                    userId: d.proposal.delegate,
                    actorType: "user",
                    channel: "automation",
                  },
                  targetType: "task",
                  targetId: d.proposal.task,
                  reasonCode: "receipt-unconfirmed",
                  payload: { rule, run, revision, cause: event, origin: d.proposal.origin },
                });
              return { response: { status: "review" } as const, httpDispatchPlan: null };
            }
            const primaryChanges = Boolean(task && task[field] !== value);
            if (
              authorized &&
              task &&
              resolved &&
              status !== "skipped" &&
              hasHttpRequest &&
              !deps.automationHttpExecutor
            ) {
              if (await repos.automation.firstCheck(d, run, "http_executor_unconfigured")) {
                await appendOutbox(repos, {
                  workspaceId: workspace,
                  projectId,
                  eventType: "automation.denied",
                  action: "automation.execute",
                  outcome: "denied",
                  actor: {
                    userId: d.proposal.delegate,
                    actorType: "user",
                    channel: "automation",
                  },
                  targetType: "task",
                  targetId: d.proposal.task,
                  reasonCode: "http_executor_unconfigured",
                  payload: {
                    rule,
                    run,
                    revision,
                    cause: event,
                    origin: d.proposal.origin,
                  },
                });
              }
              return {
                response: { status: "denied" } as const,
                httpDispatchPlan: null,
              };
            }
            let outcome: "denied" | "skipped" | "applied" =
              !authorized || !task || !resolved
                ? "denied"
                : status === "skipped" ||
                    (!primaryChanges && !hasExtraActions && !hasHttpRequest)
                  ? "skipped"
                  : "applied";
            const version =
              outcome === "applied" && primaryChanges
                ? await change(
                    repos,
                    d,
                    resolved!.project,
                    task!,
                    field,
                    value,
                    run,
                    false,
                    attempt > 0,
                  )
                : (task?.version ?? 0);
            let effects: AutomationCompoundEffectSummary | undefined;
            let httpDispatchPlan: HttpDispatchPlan | null = null;
            if (outcome === "applied" && (hasExtraActions || hasHttpRequest)) {
              effects = hasExtraActions
                ? await applyCompoundActionsInTx(
                    repos,
                    d,
                    resolved!.project,
                    task!,
                    run,
                    def.extraActions!,
                  )
                : { commentIds: [], subtaskIds: [], approvalIds: [], noteIds: [] };
              if (hasHttpRequest) {
                // Record httpDispatched=false in Tx 1; Tx 2 updates it to true after
                // external execution completes so crashes prior to dispatch never
                // record a false-positive delivery.
                effects.httpDispatched = false;
                effects.httpOk = null;
                effects.httpStatus = null;
                effects.httpErrorCode = null;
                httpDispatchPlan = {
                  taskId: task!.id,
                  delegateUserId: d.proposal.delegate,
                  origin: d.proposal.origin,
                  request: def.httpRequest!,
                  effects,
                };
              } else if (
                !primaryChanges &&
                effects.commentIds.length === 0 &&
                effects.subtaskIds.length === 0 &&
                effects.approvalIds.length === 0 &&
                effects.noteIds.length === 0
              ) {
                // Match simulateAutomation: when neither the primary field nor any
                // compound action mutated state (e.g. only skipped duplicate approvals),
                // classify the execution as skipped/unchanged.
                outcome = "skipped";
              }
            }
            const receipt: EffectReceipt = {
              input,
              workspace,
              project: projectId,
              run,
              event,
              rule,
              revision,
              task: d.proposal.task,
              field,
              before: authorized ? task![field] : null,
              after: authorized ? value : null,
              version,
              status: outcome,
              decision: null,
              reason:
                outcome === "denied"
                  ? "permission"
                  : status === "skipped"
                    ? "stale-or-condition"
                    : outcome === "skipped"
                      ? "unchanged"
                      : "applied",
              ...(effects ? { effects } : {}),
            };
            await repos.automation.record(receipt);
            await appendOutbox(repos, {
              workspaceId: workspace,
              projectId,
              eventType: "automation." + outcome,
              action: "automation.execute",
              outcome: outcome === "denied" ? "denied" : "succeeded",
              actor: {
                userId: d.proposal.delegate,
                actorType: "user",
                channel: "automation",
              },
              targetType: "task",
              targetId: d.proposal.task,
              reasonCode: receipt.reason,
              payload: {
                rule,
                run,
                revision,
                cause: event,
                origin: d.proposal.origin,
                ...(effects ? { effects } : {}),
              },
            });
            return {
              response: { status: outcome, ...(effects ? { effects } : {}) },
              httpDispatchPlan,
            };
          });
          break;
        } catch (error) {
          if (error instanceof RebalanceRequiredRetryError && attempt < 2) {
            await rebalanceSiblingsInOwnTx(error.projectId, error.parentTaskId);
            continue;
          }
          if (error instanceof RollbackWorkResultError) {
            return {
              status:
                !error.result.ok && error.result.status === 403
                  ? "denied"
                  : "skipped",
            };
          }
          throw error;
        }
      }

      // Controlled external HTTP dispatch MUST happen strictly outside DB transactions
      // and only from the successfully committed transaction's plan (never on replay,
      // dry-run, or rolled-back retry attempts).
      if (committedOutcome.httpDispatchPlan !== null && deps.automationHttpExecutor) {
        const plan = committedOutcome.httpDispatchPlan;
        const operationKey = `prood_http:${workspace}:${run}`;
        let httpResult: { ok: boolean; status: number | null; errorCode?: string };
        try {
          httpResult = await deps.automationHttpExecutor.execute({
            workspaceId: workspace,
            projectId,
            rule,
            revision,
            run,
            operationKey,
            taskId: plan.taskId,
            delegateUserId: plan.delegateUserId,
            request: plan.request,
          });
        } catch {
          httpResult = { ok: false, status: null, errorCode: "executor_error" };
        }
        const completedEffects: AutomationCompoundEffectSummary = {
          ...plan.effects,
          httpDispatched: true,
          httpOk: httpResult.ok,
          httpStatus: httpResult.status,
          httpErrorCode: httpResult.ok
            ? null
            : (httpResult.errorCode ?? "http_error"),
        };
        await trackedUow.run(async (repos) => {
          await repos.automation.updateEffects?.(workspace, run, completedEffects);
          await appendOutbox(repos, {
            workspaceId: workspace,
            projectId,
            eventType: httpResult.ok
              ? "automation.http.succeeded"
              : "automation.http.failed",
            action: "automation.http",
            outcome: httpResult.ok ? "succeeded" : "denied",
            actor: {
              userId: plan.delegateUserId,
              actorType: "user",
              channel: "automation",
              parentRun: run,
            },
            targetType: "task",
            targetId: plan.taskId,
            reasonCode: httpResult.ok ? null : (httpResult.errorCode ?? "http_error"),
            payload: {
              rule,
              run,
              revision,
              cause: event,
              origin: plan.origin,
              operationKey,
              method: plan.request.method,
              url: plan.request.url,
              ...(plan.request.credentialRef
                ? { credentialRef: plan.request.credentialRef }
                : {}),
              httpStatus: httpResult.status,
            },
          });
        });
        return {
          ...committedOutcome.response,
          effects: completedEffects,
        };
      }

      return committedOutcome.response;
    },

    async automationOptions(actor: AuditActorContext, projectId: ProjectId) {
      return trackedUow.runReadOnly(async (repos) => {
        const project = await repos.projects.findById(projectId);
        if (!project) return fail(404, "NOT_FOUND", "error.notFound");
        const role = await resolveActorProjectRole(repos, actor.userId, project);
        const readAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        });
        if (!readAuthz.allowed) return fail(404, "NOT_FOUND", "error.notFound");
        const members = [];
        for (const u of await repos.automation.members(project.workspaceId))
          if (canReadProject(await resolveActorProjectRole(repos, u.id, project)))
            members.push(u);
        const rules = (await repos.automation.rules(projectId)).map((r) => ({
          rule: r.rule,
          revision: r.revision,
          enabled: r.enabled,
          definition: r.definition,
          ...(r.draflowWorkflowId !== undefined
            ? { draflowWorkflowId: r.draflowWorkflowId }
            : {}),
          ...(r.draflowRevision !== undefined
            ? { draflowRevision: r.draflowRevision }
            : {}),
          ...(r.httpGrantCheckedAt !== undefined
            ? { httpGrantCheckedAt: r.httpGrantCheckedAt }
            : {}),
        }));
        const adminAuthz = await evaluateProjectAuthz(repos, actor, project, {
          resourceType: "project",
          resourceId: project.id,
          resourceVersion: project.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
          entryPoint: "list",
        });
        const canManage = adminAuthz.allowed;
        const operatorConsoleUrl =
          canManage && deps.draflowPublication?.buildOperatorConsoleUrl
            ? deps.draflowPublication.buildOperatorConsoleUrl({
                workspaceId: project.workspaceId,
              })
            : undefined;
        return {
          ok: true as const,
          data: {
            project: project.name,
            workspaceId: project.workspaceId,
            manage: canManage,
            draflowConnected: Boolean(deps.draflowPublication),
            ...(operatorConsoleUrl ? { operatorConsole: operatorConsoleUrl } : {}),
            members,
            rules,
            statuses: (await repos.statuses.listByProject(projectId)).map((s) => ({
              id: s.id,
              name: s.name,
            })),
            tasks: (await collectProjectTasksInTx(repos, projectId)).map((t) => ({
              id: t.id,
              name: t.title,
            })),
          },
        };
      });
    },
    async simulateAutomation(
      actor: AuditActorContext,
      projectId: ProjectId,
      rule: string,
      id: TaskPublicId,
      input: unknown,
    ) {
      return trackedUow.runReadOnly(async (repos) => {
        const task = await repos.tasks.findById(id, false),
          pr = task && (await resolveTaskEffectiveProject(repos, task))?.project;
        if (!task || !pr || pr.id !== projectId || !actor.userId)
          return fail(404, "NOT_FOUND", "error.notFound");
        const simRole = await resolveActorProjectRole(repos, actor.userId, pr);
        const simAdminAuthz = await evaluateProjectAuthz(repos, actor, pr, {
          resourceType: "project",
          resourceId: pr.id,
          resourceVersion: pr.version,
          action: "admin",
          legacyAllowed: canManageProject(simRole),
        });
        if (!simAdminAuthz.allowed)
          return fail(404, "NOT_FOUND", "error.notFound");
        const def = parseRule(input);
        if (!def || !(await validCandidates(repos, pr, def, actor.userId)))
          return fail(400, "VALIDATION_ERROR", "error.validation");
        let compiledWorkflow: DraflowWorkflowDocument;
        try {
          compiledWorkflow = compileRuleToDraflowWorkflow({
            workspaceId: pr.workspaceId,
            projectId,
            ruleId: rule,
            definition: def,
          });
        } catch {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (!inspectDraflowWorkflowConstraints(compiledWorkflow).valid)
          return fail(400, "VALIDATION_ERROR", "error.validation");
        const fields = { statusId: task.statusId, assigneeId: task.assigneeId };
        const sample =
          def.when === "manual"
            ? {
                eventType: "task.manual",
                payload: { rule, ...fields, taskVersion: task.version },
              }
            : (
                await repos.automation.events(
                  projectId,
                  id,
                  undefined,
                  def.when === "task.created" ? "task.created" : "task.updated",
                )
              )[0];
        if (!sample || !matchesTrigger(def, rule, sample.eventType, sample.payload))
          return {
            ok: true as const,
            data: {
              dryRun: true as const,
              task: task.title,
              field: def.action.field,
              before: task[def.action.field],
              after: task[def.action.field],
              status: "skipped" as const,
              reason: "trigger-or-condition",
              actions: [] as SimulatedAutomationAction[],
            },
          };
        const sub: Subscription = {
          project: projectId,
          rule,
          enabled: true,
          revision: 1,
          delegation: 1,
          actor: actor.userId,
          definition: def,
        };
        const sampleFields = (("after" in sample.payload ? sample.payload.after : null) ??
          sample.payload) as typeof fields;
        const proposal = {
          task: id,
          version: Number(sample.payload.taskVersion),
          fields: sampleFields,
          origin: actor.userId,
          delegate: actor.userId,
          delegation: 1,
          definition: def,
          ancestry: [],
          cause: null,
        };
        const result = await evaluate(
          repos,
          {
            organization: pr.workspaceId,
            project: projectId,
            event: "sample",
            rule,
            revision: 1,
            proposal,
          },
          sub,
          { lockForWrite: false },
        );
        const field = result.field;
        if (!result.authorized)
          return {
            ok: true as const,
            data: {
              dryRun: true as const,
              task: task.title,
              status: "denied" as const,
              reason: "permission",
              actions: [
                {
                  type: "update_task",
                  status: "denied",
                  summary: `Denied update to ${field}`,
                },
              ] as SimulatedAutomationAction[],
            },
          };
        const before = task[field],
          after = result.value;
        const actions: SimulatedAutomationAction[] = [];
        const isPrepared = result.status === "prepared";
        const primaryChanges = before !== after;
        actions.push({
          type: "update_task",
          status: !isPrepared
            ? "would_skip"
            : primaryChanges
              ? "would_apply"
              : "unchanged",
          summary: `${field}: ${before ?? "none"} -> ${isPrepared ? (after ?? "none") : (before ?? "none")}`,
          details: { field, before, after: isPrepared ? after : before },
        });
        const existingApprovals = def.extraActions?.some(
          (a) => a.type === "request_approval",
        )
          ? await repos.taskApprovals.listByTask(task.id)
          : [];
        const pendingApprovers = new Set<UserId>();
        for (const item of existingApprovals) {
          if (
            item.status === "pending" &&
            item.approverUserId &&
            (item.source === undefined || item.source === "manual")
          ) {
            pendingApprovers.add(item.approverUserId);
          }
        }
        for (const extra of def.extraActions ?? []) {
          if (extra.type === "add_comment") {
            actions.push({
              type: "add_comment",
              status: isPrepared ? "would_apply" : "would_skip",
              summary: extra.body.slice(0, 120),
            });
          } else if (extra.type === "create_subtask") {
            actions.push({
              type: "create_subtask",
              status: isPrepared ? "would_apply" : "would_skip",
              summary: extra.title,
              details: {
                assigneeId: extra.assigneeId ?? null,
                statusId: extra.statusId ?? null,
              },
            });
          } else if (extra.type === "request_approval") {
            const alreadyPending = pendingApprovers.has(extra.approverUserId);
            const willApply = isPrepared && !alreadyPending;
            if (willApply) {
              pendingApprovers.add(extra.approverUserId);
            }
            actions.push({
              type: "request_approval",
              status: willApply ? "would_apply" : "would_skip",
              summary: alreadyPending
                ? `Approval already pending for ${extra.approverUserId}`
                : `Request approval from ${extra.approverUserId}`,
              details: {
                approverUserId: extra.approverUserId,
                alreadyPending,
              },
            });
          } else if (extra.type === "create_note") {
            actions.push({
              type: "create_note",
              status: isPrepared ? "would_apply" : "would_skip",
              summary: extra.title,
            });
          }
        }
        const httpExecutorMissing = Boolean(
          def.httpRequest && !deps.automationHttpExecutor,
        );
        if (def.httpRequest) {
          actions.push({
            type: "http_request",
            status: !isPrepared
              ? "would_skip"
              : httpExecutorMissing
                ? "denied"
                : "would_apply",
            summary: `${def.httpRequest.method} ${def.httpRequest.url}`,
            details: {
              method: def.httpRequest.method,
              url: def.httpRequest.url,
              ...(def.httpRequest.credentialRef
                ? { credentialRef: def.httpRequest.credentialRef }
                : {}),
              ...(httpExecutorMissing
                ? { reasonCode: "http_executor_unconfigured" }
                : {}),
            },
          });
        }
        const hasAnyApplicableAction = actions.some((a) => a.status === "would_apply");
        const hasCompoundOrHttp = Boolean(
          (def.extraActions && def.extraActions.length > 0) || def.httpRequest,
        );
        const overallStatus =
          isPrepared && httpExecutorMissing
            ? "denied"
            : result.status === "prepared" && !primaryChanges && !hasCompoundOrHttp
              ? "skipped"
              : result.status === "prepared" && !hasAnyApplicableAction
                ? "skipped"
                : result.status;
        return {
          ok: true as const,
          data: {
            dryRun: true as const,
            task: task.title,
            field,
            before,
            after: isPrepared && !httpExecutorMissing ? after : before,
            status: overallStatus,
            reason:
              isPrepared && httpExecutorMissing
                ? "http_executor_unconfigured"
                : result.status === "skipped"
                  ? "stale-or-condition"
                  : overallStatus === "skipped"
                    ? "unchanged"
                    : "eligible",
            actions,
          },
        };
      });
    },
    async automationHistory(
      actor: AuditActorContext,
      projectId: ProjectId,
      taskId?: TaskPublicId,
      rule?: string,
    ) {
      return trackedUow.runReadOnly(async (repos) => {
        const pr = await repos.projects.findById(projectId);
        if (!pr) return fail(404, "NOT_FOUND", "error.notFound");
        const role = await resolveActorProjectRole(repos, actor.userId, pr);
        const readAuthz = await evaluateProjectAuthz(repos, actor, pr, {
          resourceType: "project",
          resourceId: pr.id,
          resourceVersion: pr.version,
          action: "read",
          legacyAllowed: canReadProject(role),
          entryPoint: "list",
        });
        if (!readAuthz.allowed) return fail(404, "NOT_FOUND", "error.notFound");
        const adminAuthz = await evaluateProjectAuthz(repos, actor, pr, {
          resourceType: "project",
          resourceId: pr.id,
          resourceVersion: pr.version,
          action: "admin",
          legacyAllowed: canManageProject(role),
          entryPoint: "list",
        });
        const accessKitActive = Boolean(
          deps.authzEvaluator && deps.authzEvaluator.getMode() !== "off",
        );
        const entries = [];
        for (const e of await repos.automation.events(projectId, taskId, rule)) {
          if (e.targetType === "task") {
            const t = await repos.tasks.findById(e.targetId as TaskPublicId);
            if (!t || (await resolveTaskEffectiveProject(repos, t))?.project.id !== projectId)
              continue;
            if (accessKitActive) {
              const taskReadAuthz = await evaluateProjectAuthz(repos, actor, pr, {
                resourceType: "task",
                resourceId: t.id,
                resourceVersion: t.version,
                action: "read",
                legacyAllowed: true,
                entryPoint: "list",
              });
              if (!taskReadAuthz.allowed) continue;
            }
          }
          const run = typeof e.payload.run === "string" ? e.payload.run : null;
          const receipt = run && (await repos.automation.receipt(pr.workspaceId, run));
          let actions: string[] = [];
          if (
            adminAuthz.allowed &&
            receipt &&
            receipt.status === "applied" &&
            !receipt.decision &&
            e.eventType === "automation.applied"
          ) {
            const d = await repos.automation.intent(
              pr.workspaceId,
              receipt.event,
              receipt.rule,
            );
            if (d) {
              const current = await evaluate(repos, d, undefined, {
                lockForWrite: false,
              });
              if (current.authorized) {
                actions = ["keep"];
                if (
                  d.proposal.definition.reversible &&
                  receipt.before !== receipt.after &&
                  current.task?.version === receipt.version &&
                  (await allowedValue(repos, pr, receipt.field, receipt.before))
                )
                  actions.push("undo");
              }
            }
          }
          entries.push({
            event: e.eventType,
            task: e.targetType === "task" ? e.targetId : null,
            rule: e.payload.rule ?? (e.targetType === "rule" ? e.targetId : null),
            revision: e.payload.revision ?? null,
            at: e.occurredAt,
            channel: e.channel,
            actor: e.actorUserId,
            origin: e.payload.origin ?? null,
            run,
            reason: e.reasonCode,
            decision: receipt ? receipt.decision : null,
            actions,
            ...(receipt && receipt.effects ? { effects: receipt.effects } : {}),
          });
        }
        for (const { delivery: d, run, reason, at } of await repos.automation.routed(
          projectId,
          taskId,
          rule,
        )) {
          if (!d.proposal.definition.apply || entries.some((e) => run && e.run === run))
            continue;
          const task = await repos.tasks.findById(d.proposal.task);
          if (
            !task ||
            (await resolveTaskEffectiveProject(repos, task))?.project.id !== projectId
          )
            continue;
          entries.push({
            event: reason ? "automation.skipped" : "automation.pending",
            task: task.id,
            rule: d.rule,
            revision: d.revision,
            at,
            channel: "automation",
            actor: d.proposal.delegate,
            origin: d.proposal.origin,
            run,
            reason: reason ?? "pending",
            decision: null,
            actions: [],
          });
        }
        entries.sort((a, b) => b.at.localeCompare(a.at));
        return { ok: true as const, data: { entries } };
      });
    },

    async decideAutomation(
      actor: AuditActorContext,
      project: ProjectId,
      rule: string,
      run: string,
      decision: "keep" | "undo",
    ) {
      return trackedUow.run(async (repos) => {
        const pr = await repos.projects.findById(project);
        if (!pr) return fail(404, "NOT_FOUND", "error.notFound");
        const adminRole = await resolveActorProjectRole(repos, actor.userId, pr);
        const adminAuthz = await evaluateProjectAuthz(repos, actor, pr, {
          resourceType: "project",
          resourceId: pr.id,
          resourceVersion: pr.version,
          action: "admin",
          legacyAllowed: canManageProject(adminRole),
        });
        if (!adminAuthz.allowed) return fail(404, "NOT_FOUND", "error.notFound");
        const effect = await repos.automation.receipt(pr.workspaceId, run);
        if (
          !effect ||
          effect.project !== project ||
          effect.rule !== rule ||
          effect.status !== "applied"
        )
          return fail(404, "NOT_FOUND", "error.notFound");
        const d = await repos.automation.intent(pr.workspaceId, effect.event, rule);
        if (!d) return fail(404, "NOT_FOUND", "error.notFound");
        const { task, authorized } = await evaluate(repos, d);
        if (!authorized || !task) return fail(403, "FORBIDDEN", "error.forbidden");
        if (decision === "undo") {
          const actorUndoWriteAuthz = await evaluateProjectAuthz(
            repos,
            actor,
            pr,
            {
              resourceType: "task",
              resourceId: task.id,
              resourceVersion: task.version,
              action: "write",
              legacyAllowed: canWriteProjectTasks(adminRole),
            },
          );
          if (!actorUndoWriteAuthz.allowed) {
            return fail(403, "FORBIDDEN", "error.forbidden");
          }
        }
        const current = await repos.automation.receipt(pr.workspaceId, run);
        if (current?.decision === decision) return { ok: true as const, data: { decision } };
        if (
          current?.decision ||
          (decision === "undo" &&
            (!d.proposal.definition.reversible ||
              effect.before === effect.after ||
              task.version !== effect.version ||
              task[effect.field] !== effect.after ||
              !(await allowedValue(repos, pr, effect.field, effect.before))))
        )
          return fail(409, "CONFLICT", "error.conflict");
        if (!(await repos.automation.decide(pr.workspaceId, run, decision)))
          return fail(409, "CONFLICT", "error.conflict");
        if (decision === "undo")
          await change(
            repos,
            d,
            pr,
            task,
            effect.field,
            effect.before,
            run,
            true,
            false,
          );
        await appendOutbox(repos, {
          workspaceId: pr.workspaceId,
          projectId: project,
          eventType: "automation." + decision,
          action: "automation.decide",
          outcome: "succeeded",
          actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: { rule, run, revision: d.revision, decision },
        });
        return { ok: true as const, data: { decision } };
      });
    },
  };
}
