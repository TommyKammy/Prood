import { DEFAULT_WORKSPACE_TIMEZONE } from "@prood/domain";
import { extractAndValidateMarkdownImageRefsInTx } from "../attachments.js";
import {
  extractRuleCustomFieldRefs,
  matchesTrigger,
  parseRule,
  resolveWorkspaceReferenceDate,
  routeTaskEvent,
  type AutomationCompoundEffectSummary,
  type AutomationCustomFieldChangeSummary,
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
  evaluateRuleConditionsWithDraflow,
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
  addIsoDays,
  analyzeAutomationRuleConflicts,
  areCustomFieldValuesEqual,
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  inspectDraflowRuleCapabilities,
  isRelativeDateActionValue,
  isValidEntityId,
  normalizeSearchText,
  stripMarkdownForSnippet,
  validateConditionGroupAgainstFields,
  validateCustomFieldValue,
  type AuditActorContext,
  type AutomationConflictWarning,
  type CustomFieldActionValue,
  type CustomFieldConditionTraceEntry,
  type CustomFieldId,
  type CustomFieldValue,
  type DraflowRuleCapabilities,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { IdGenerator } from "../id.js";
import type {
  CustomFieldDefinitionRecord,
  OutboxEventRecord,
  ProjectRecord,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  MAX_PARENT_HOPS,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import {
  applyTaskCustomFieldsInTx,
  toCustomFieldDefinitionDto,
} from "./custom-fields-use-cases.js";
import type { TriggerTaskRecurrenceOnCompleteFn } from "./recurrence-use-cases.js";
import type { IssueKeyHelpers } from "./issue-keys-use-cases.js";
import { enqueueEmailNotificationInTx } from "./notification-use-cases.js";
import {
  autoFollowInTx,
  isRecipientInAppKindEnabledInTx,
  notifyTaskFollowersInTx,
  notifyTaskRecipientsInTx,
  notifyTaskTransitionInTx,
} from "./task-followers-use-cases.js";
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

// Use the same finite set for command validation, event emission and the audit inventory.
const RULE_OPERATION_EVENT_MAP = {
  preview: "automation.rule.preview",
  preview_resume: "automation.rule.preview_resume",
  check_grants: "automation.rule.check_grants",
  publish: "automation.rule.publish",
  stop: "automation.rule.stop",
  resume: "automation.rule.resume",
} as const;

function isRuleOperation(value: unknown): value is keyof typeof RULE_OPERATION_EVENT_MAP {
  return typeof value === "string" && Object.hasOwn(RULE_OPERATION_EVENT_MAP, value);
}

const AUTOMATION_RESULT_EVENT_MAP = {
  denied: "automation.denied",
  skipped: "automation.skipped",
  prepared: "automation.prepared",
  applied: "automation.applied",
  undo: "automation.undo",
  keep: "automation.keep",
} as const;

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
  onTaskCompletedInTx: TriggerTaskRecurrenceOnCompleteFn,
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    collectProjectTasksInTx,
    collectSameProjectDescendantsInTx,
    propagateSectionToLockedSameProjectDescendantsInTx,
    rebalanceSiblingsInOwnTx,
    evaluateProjectAuthz,
    checkAuditBackpressure,
  } = runtime;

  function serializeActionDisplay(
    val: CustomFieldValue | null | undefined,
  ): string | null {
    if (val === null || val === undefined) return null;
    if (typeof val === "string") return val;
    return JSON.stringify(val);
  }

  function completionTarget(def: RuleDefinition): boolean | undefined {
    if (def.action.field === "completed") return def.action.value;
    return def.extraActions?.find(action => action.type === "set_completion")?.completed;
  }

  function currentValue(task: TaskRecord, field: TaskField | "completed") {
    return field === "completed" ? String(task.completedAt !== null) : task[field];
  }

  async function sampleTaskUpdate(repos: TransactionRepositories, project: ProjectId, task: TaskRecord) {
    const [latest] = await repos.automation.events(project, task.id, undefined, "task.updated");
    if (latest?.payload.taskVersion === task.version && latest.channel !== "automation") return latest;
    const aggregate = await repos.automation.aggregateTransition(project, task.id, task.version);
    return aggregate ? { eventType: "task.updated", payload: aggregate } : latest;
  }

  async function hasPendingApproval(repos: TransactionRepositories, task: TaskRecord) {
    return (await repos.taskApprovals.listByTask(task.id)).some(item => item.status === "pending");
  }

  function ruleUsesCustomFields(def: RuleDefinition): boolean {
    return (
      def.when === "custom_field.changed" ||
      def.conditions !== undefined ||
      def.action.field === "customField" ||
      Boolean(def.extraActions?.some((a) => a.type === "set_custom_field"))
    );
  }

  async function loadActiveCustomFieldMap(
    repos: TransactionRepositories,
    projectId: ProjectId,
  ) {
    const list = await repos.customFields.listDefinitionsByProject(projectId, {
      includeDeleted: false,
    });
    const byId = new Map<CustomFieldId, CustomFieldDefinitionRecord>(
      list.map((d) => [d.id, d]),
    );
    return { list, byId };
  }

  async function validateCustomFieldActionInTx(
    repos: TransactionRepositories,
    project: ProjectRecord,
    cfById: ReadonlyMap<CustomFieldId, CustomFieldDefinitionRecord>,
    fieldId: CustomFieldId,
    rawValue: CustomFieldActionValue,
  ): Promise<boolean> {
    const def = cfById.get(fieldId);
    if (!def) return false;
    if (isRelativeDateActionValue(rawValue)) {
      return def.fieldType === "date";
    }
    const validated = validateCustomFieldValue({
      fieldType: def.fieldType,
      required: def.required,
      options: def.options,
      rawValue,
    });
    if (!validated.ok) return false;
    if (!validated.cleared && def.fieldType === "user" && validated.userValue) {
      const user = await repos.users.findById(validated.userValue);
      if (
        !user ||
        user.disabledAt !== null ||
        !(await repos.memberships.findByWorkspaceAndUser(
          project.workspaceId,
          validated.userValue,
        ))
      ) {
        return false;
      }
    }
    return true;
  }

  function resolveCustomFieldActionValue(
    actionValue: CustomFieldActionValue,
    referenceDate: string,
    def?: CustomFieldDefinitionRecord,
  ): CustomFieldValue | null {
    const rawValue = isRelativeDateActionValue(actionValue)
      ? addIsoDays(referenceDate, actionValue.relativeDays)
      : actionValue;
    if (def) {
      const validated = validateCustomFieldValue({
        fieldType: def.fieldType,
        required: def.required,
        options: def.options,
        rawValue,
      });
      if (validated.ok) {
        return validated.cleared ? null : (validated.value ?? null);
      }
      return null;
    }
    if (rawValue === null || rawValue === "") return null;
    if (Array.isArray(rawValue) && rawValue.length === 0) return null;
    if (typeof rawValue === "number" && Object.is(rawValue, -0)) return 0;
    return rawValue;
  }

  async function canUndoReceiptInTx(
    repos: TransactionRepositories,
    pr: ProjectRecord,
    task: TaskRecord,
    d: Delivery,
    effect: EffectReceipt,
    currentCfValues: Record<string, CustomFieldValue>,
    cfById?: ReadonlyMap<CustomFieldId, CustomFieldDefinitionRecord>,
  ): Promise<boolean> {
    const primaryChanged =
      effect.field === "customField"
        ? !areCustomFieldValuesEqual(
            effect.beforeValue ?? null,
            effect.afterValue ?? null,
          )
        : effect.before !== effect.after;
    const compoundCfChanges = effect.effects?.customFieldChanges ?? [];
    const compoundStatusChange = effect.effects?.statusChange;
    const compoundAssigneeChange = effect.effects?.assigneeChange;
    const compoundSectionChange = effect.effects?.sectionChange;
    const completion = effect.effects?.completionChange;
    // Never leave a spawned occurrence behind by undoing its source.
    if (completion && (completion.nextRecurringTaskId || task.completedAt !== completion.after ||
        await hasPendingApproval(repos, task))) return false;
    const hasCompoundChanges =
      Boolean(completion) ||
      compoundCfChanges.length > 0 ||
      Boolean(compoundStatusChange) ||
      Boolean(compoundAssigneeChange) ||
      Boolean(compoundSectionChange);
    if (
      !d.proposal.definition.reversible ||
      (!primaryChanged && !hasCompoundChanges) ||
      task.version !== effect.version
    ) {
      return false;
    }

    const undoCfTargets = new Map<
      CustomFieldId,
      { expectedAfter: CustomFieldValue | null; restoreBefore: CustomFieldValue | null }
    >();
    for (const ch of compoundCfChanges) {
      const prev = undoCfTargets.get(ch.fieldId);
      if (prev) prev.expectedAfter = ch.after;
      else
        undoCfTargets.set(ch.fieldId, {
          expectedAfter: ch.after,
          restoreBefore: ch.before,
        });
    }
    if (primaryChanged && effect.field === "customField" && effect.customFieldId) {
      const prev = undoCfTargets.get(effect.customFieldId);
      if (prev) {
        prev.restoreBefore = effect.beforeValue ?? null;
      } else {
        undoCfTargets.set(effect.customFieldId, {
          expectedAfter: effect.afterValue ?? null,
          restoreBefore: effect.beforeValue ?? null,
        });
      }
    }
    if (undoCfTargets.size > 0) {
      const activeCfMap =
        cfById ?? (await loadActiveCustomFieldMap(repos, pr.id)).byId;
      for (const [fid, target] of undoCfTargets) {
        if (
          !areCustomFieldValuesEqual(
            currentCfValues[fid] ?? null,
            target.expectedAfter,
          ) ||
          !(await validateCustomFieldActionInTx(
            repos,
            pr,
            activeCfMap,
            fid,
            target.restoreBefore,
          ))
        ) {
          return false;
        }
      }
    }
    const expectedStatusAfter =
      compoundStatusChange !== undefined
        ? compoundStatusChange.after
        : primaryChanged && effect.field === "statusId"
          ? (effect.after as StatusId | null)
          : undefined;
    const restoreStatusBefore =
      primaryChanged && effect.field === "statusId"
        ? (effect.before as StatusId | null)
        : compoundStatusChange?.before;
    if (
      expectedStatusAfter !== undefined &&
      (task.statusId !== expectedStatusAfter ||
        !(await allowedValue(
          repos,
          pr,
          "statusId",
          restoreStatusBefore ?? null,
        )))
    ) {
      return false;
    }
    const expectedAssigneeAfter =
      compoundAssigneeChange !== undefined
        ? compoundAssigneeChange.after
        : primaryChanged && effect.field === "assigneeId"
          ? (effect.after as UserId | null)
          : undefined;
    const restoreAssigneeBefore =
      primaryChanged && effect.field === "assigneeId"
        ? (effect.before as UserId | null)
        : compoundAssigneeChange?.before;
    if (
      expectedAssigneeAfter !== undefined &&
      (task.assigneeId !== expectedAssigneeAfter ||
        !(await allowedValue(
          repos,
          pr,
          "assigneeId",
          restoreAssigneeBefore ?? null,
        )))
    ) {
      return false;
    }
    if (compoundSectionChange !== undefined) {
      if (task.sectionId !== compoundSectionChange.after) {
        return false;
      }
      if (compoundSectionChange.before !== null) {
        const sec = await repos.sections.findById(compoundSectionChange.before);
        if (!sec || sec.projectId !== pr.id || sec.deletedAt !== null) {
          return false;
        }
      }
      const trackedDescendants = effect.effects?.descendantSectionChanges ?? [];
      const snapshotIds = new Set(
        effect.effects?.sectionDescendantIds ??
          trackedDescendants.map((dc) => dc.taskId),
      );
      const currentDescendants = await collectSameProjectDescendantsInTx(
        repos,
        [task.id],
        pr.id,
      );
      const currentIds = new Set(currentDescendants.map((ch) => ch.id));
      if (
        currentIds.size !== snapshotIds.size ||
        currentDescendants.some((ch) => !snapshotIds.has(ch.id))
      ) {
        return false;
      }
      for (const dc of trackedDescendants) {
        const child = await repos.tasks.findById(dc.taskId);
        if (
          !child ||
          child.sectionId !== compoundSectionChange.after ||
          child.version !== dc.afterVersion
        ) {
          return false;
        }
        if (dc.before !== null) {
          const sec = await repos.sections.findById(dc.before);
          if (!sec || sec.projectId !== pr.id || sec.deletedAt !== null) {
            return false;
          }
        }
      }
    }
    return true;
  }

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
    if (def.when === "status.changed" || def.when === "assignee.changed") {
      const field = def.when === "status.changed" ? "statusId" : "assigneeId";
      for (const value of [def.from, def.to])
        if (value !== undefined && !(await allowedValue(repos, project, field, value)))
          return false;
    }
    return true;
  }
  async function validExtraActions(
    repos: TransactionRepositories,
    project: ProjectRecord,
    delegateUserId: UserId,
    extraActions: readonly CompoundAutomationAction[] | undefined,
    cfById?: ReadonlyMap<CustomFieldId, CustomFieldDefinitionRecord>,
  ): Promise<boolean> {
    if (!extraActions || extraActions.length === 0) return true;
    for (const action of extraActions) {
      if (action.type === "set_custom_field") {
        if (!cfById || !(await validateCustomFieldActionInTx(repos, project, cfById, action.fieldId, action.value))) {
          return false;
        }
      } else if (action.type === "set_status") {
        if (!(await allowedValue(repos, project, "statusId", action.statusId))) {
          return false;
        }
      } else if (action.type === "set_assignee") {
        if (!(await allowedValue(repos, project, "assigneeId", action.assigneeId))) {
          return false;
        }
      } else if (action.type === "move_section") {
        if (action.sectionId !== null) {
          if (!isValidEntityId("sec", action.sectionId)) return false;
          const sec = await repos.sections.findById(action.sectionId);
          if (!sec || sec.projectId !== project.id || sec.deletedAt !== null) {
            return false;
          }
        }
      } else if (action.type === "notify_user") {
        if (action.recipient !== "assignee") {
          if (!isValidEntityId("usr", action.recipient)) return false;
          const targetUser = await repos.users.findById(action.recipient);
          if (
            !targetUser ||
            targetUser.disabledAt !== null ||
            !canReadProject(
              await resolveActorProjectRole(repos, action.recipient, project),
            )
          ) {
            return false;
          }
        }
      } else if (action.type === "create_subtask") {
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
      } else if (action.type === "add_comment") {
        const actorForCheck: AuditActorContext = delegateUserId
          ? { userId: delegateUserId, actorType: "user", channel: "system" }
          : { userId: null, actorType: "system", channel: "system" };
        const mediaViolation = await extractAndValidateMarkdownImageRefsInTx(
          repos,
          actorForCheck,
          project.workspaceId,
          "",
          action.body,
          deps.authzEvaluator,
        );
        if (mediaViolation) {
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
    if (!(await visibleFilters(repos, project, def))) return false;
    const usesCf = ruleUsesCustomFields(def);
    const cfById = usesCf
      ? (await loadActiveCustomFieldMap(repos, project.id)).byId
      : undefined;
    if (
      def.when === "custom_field.changed" &&
      (!def.triggerFieldId || !cfById?.has(def.triggerFieldId))
    ) {
      return false;
    }
    if (
      def.conditions &&
      (!cfById || !validateConditionGroupAgainstFields(def.conditions, cfById))
    ) {
      return false;
    }
    if (def.action.field === "customField") {
      if (
        !cfById ||
        !(await validateCustomFieldActionInTx(
          repos,
          project,
          cfById,
          def.action.fieldId,
          def.action.value,
        ))
      ) {
        return false;
      }
    } else if (
      def.action.field !== "completed" &&
      !(
        typeof def.action.value === "object" && def.action.value !== null
      ) &&
      !(await allowedValue(
        repos,
        project,
        def.action.field,
        def.action.value as string | null,
      ))
    ) {
      return false;
    }
    return delegateUserId
      ? validExtraActions(repos, project, delegateUserId, def.extraActions, cfById)
      : true;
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
    const usesCf = ruleUsesCustomFields(p.definition);
    const cfMap =
      usesCf && resolved
        ? await loadActiveCustomFieldMap(repos, resolved.project.id)
        : null;
    const referenceDate = usesCf
      ? await resolveWorkspaceReferenceDate(
          repos,
          d.organization,
          deps.clock.now().toISOString(),
          p.referenceDate,
        )
      : undefined;
    const currentCfValues: Record<string, CustomFieldValue> =
      usesCf && task && resolved
        ? ((
            await hydrateTasksCustomFieldsInTx(repos, [
              { id: task.id, effectiveProjectId: resolved.project.id },
            ])
          ).get(task.id) ?? {})
        : {};

    let value: string | null = null;
    let customFieldId: CustomFieldId | undefined;
    let customFieldBeforeValue: CustomFieldValue | null = null;
    let customFieldAfterValue: CustomFieldValue | null = null;
    let targetValueAllowed = false;
    let brokenReference = false;

    if (p.definition.action.field === "customField") {
      customFieldId = p.definition.action.fieldId;
      customFieldBeforeValue = currentCfValues[customFieldId] ?? null;
      if (!cfMap || !cfMap.byId.has(customFieldId)) {
        brokenReference = true;
      } else {
        targetValueAllowed = resolved
          ? await validateCustomFieldActionInTx(
              repos,
              resolved.project,
              cfMap.byId,
              customFieldId,
              p.definition.action.value,
            )
          : false;
        customFieldAfterValue = resolveCustomFieldActionValue(
          p.definition.action.value,
          referenceDate!,
          cfMap.byId.get(customFieldId),
        );
        value = serializeActionDisplay(customFieldAfterValue);
      }
    } else if (p.definition.action.field === "completed") {
      // Stable logical values are part of the replay key. Never use the clock here.
      value = String(p.definition.action.value);
      targetValueAllowed = typeof p.definition.action.value === "boolean";
    } else {
      const ref = p.definition.action.value;
      value = ref !== null && typeof ref === "object" ? p.fields[ref.event] : ref;
      targetValueAllowed = resolved
        ? await allowedValue(repos, resolved.project, p.definition.action.field, value)
        : false;
    }

    if (
      cfMap &&
      extractRuleCustomFieldRefs(p.definition).fieldIds.some(
        (id) => !cfMap.byId.has(id),
      )
    ) {
      brokenReference = true;
    }

    let conditionTrace: CustomFieldConditionTraceEntry[] | undefined;
    let conditionsMatched = true;
    if (p.definition.conditions && cfMap && referenceDate) {
      const condEval = evaluateRuleConditionsWithDraflow({
        group: p.definition.conditions,
        values: currentCfValues,
        fieldsById: cfMap.byId,
        referenceDate,
      });
      conditionTrace = condEval.trace;
      if (condEval.brokenReference) {
        brokenReference = true;
        conditionsMatched = false;
      } else {
        conditionsMatched = condEval.matched;
      }
    }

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
      (brokenReference || targetValueAllowed) &&
      (brokenReference ||
        (await validExtraActions(
          repos,
          resolved.project,
          p.delegate,
          p.definition.extraActions,
          cfMap?.byId,
        )))
    );
    const subtaskDepthExceeded = Boolean(
      resolved &&
        p.definition.extraActions?.some((a) => a.type === "create_subtask") &&
        resolved.depth + 1 >= MAX_PARENT_HOPS,
    );
    let skipReason: string | undefined;
    if (brokenReference) skipReason = "broken_field_reference";
    else if (!conditionsMatched) skipReason = "condition";
    else if (task && task.version !== p.version) skipReason = "stale-or-condition";
    else if (task && p.definition.ifUnassigned && task.assigneeId !== null) skipReason = "condition";
    else if (subtaskDepthExceeded) skipReason = "subtask_depth";
    else if (authorized && task && completionTarget(p.definition) !== undefined &&
        await hasPendingApproval(repos, task)) skipReason = "approval_pending";

    const status: "denied" | "skipped" | "prepared" = !authorized
      ? "denied"
      : skipReason
        ? "skipped"
        : "prepared";
    return {
      status,
      field,
      value,
      authorized,
      task,
      resolved,
      delegateRole,
      activeDelegate: delegateUser?.disabledAt === null,
      customFieldId,
      customFieldBeforeValue,
      customFieldAfterValue,
      currentCfValues,
      referenceDate,
      conditionTrace,
      skipReason,
      cfById: cfMap?.byId,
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
    const hasCf = ruleUsesCustomFields(def);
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
      ...(hasCf
        ? [
            def.triggerFieldId ?? null,
            def.triggerChangeKind ?? null,
            def.conditions ?? null,
            def.action.field === "customField" ? def.action.fieldId : null,
            d.proposal.referenceDate ?? null,
          ]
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

  // Keep each write in the audit log, but downstream rules may only observe
  // the transition from the initial task to the committed task.
  function taskTransition(before: TaskRecord, after: TaskRecord) {
    const snapshot = ({ statusId, assigneeId, completedAt }: TaskRecord) =>
      ({ statusId, assigneeId, completedAt });
    return { taskVersion: after.version, before: snapshot(before), after: snapshot(after) };
  }

  async function notifyTransition(
    repos: TransactionRepositories,
    d: Delivery,
    project: ProjectRecord,
    before: TaskRecord,
    after: TaskRecord,
    event: OutboxEventRecord,
    run: string,
  ) {
    const completing = before.completedAt === null && after.completedAt !== null;
    const nextStatusName = (completing || before.statusId !== after.statusId) && after.statusId
      ? (await repos.statuses.findById(after.statusId))?.name : undefined;
    await notifyTaskTransitionInTx(repos, deps, {
      workspaceId: d.organization,
      project, before, after,
      wasCompleted: before.completedAt !== null,
      isNowCompleted: after.completedAt !== null,
      nextStatusName,
      actor: { actorType: "user", userId: d.proposal.delegate, channel: "automation", parentRun: run },
      sourceEventId: event.eventId,
      nowIso: event.occurredAt,
      entryPoint: "system",
      appendOutbox: (r, ev) => appendOutbox(r, ev, undefined, d),
    });
  }

  async function routeCompoundEvents(
    repos: TransactionRepositories,
    delivery: Delivery,
    project: ProjectRecord,
    run: string,
    events: OutboxEventRecord[],
    before: TaskRecord,
    task: TaskRecord,
  ) {
    const transition = taskTransition(before, task);
    const updates = events.filter(e => e.targetId === task.id && e.eventType === "task.updated");
    const custom = events.filter(e => e.targetId === task.id && e.eventType === "task.custom_fields.updated");
    for (const event of events) {
      let payload = event.payload;
      if (updates.includes(event)) {
        if (event !== updates.at(-1)) continue;
        await notifyTransition(repos, delivery, project, before, task, event, run);
        payload = { ...payload, ...transition };
      } else if (custom.includes(event)) {
        if (event !== custom.at(-1)) continue;
        // matchesTrigger checks each candidate against the initial and final values.
        payload = {
          ...payload,
          ...transition.after,
          taskVersion: transition.taskVersion,
          beforeCustomFields: custom[0]!.payload.beforeCustomFields,
          changedFieldIds: [...new Set(custom.flatMap(e => e.payload.changedFieldIds as string[]))],
        };
      }
      await routeTaskEvent(repos, { ...event, payload }, undefined, delivery);
    }
    return updates.length ? transition : undefined;
  }

  async function applyCompoundActionsInTx(
    repos: TransactionRepositories,
    d: Delivery,
    project: ProjectRecord,
    task: TaskRecord,
    run: string,
    extraActions: readonly CompoundAutomationAction[],
    initialCfValues?: Record<string, CustomFieldValue>,
    referenceDate?: string,
    options?: {
      cfById?: ReadonlyMap<CustomFieldId, CustomFieldDefinitionRecord>;
      deferRoute?: OutboxEventRecord[];
      didRebalance?: boolean;
    },
  ): Promise<{ summary: AutomationCompoundEffectSummary; finalTask: TaskRecord }> {
    const summary: AutomationCompoundEffectSummary = {
      commentIds: [],
      subtaskIds: [],
      approvalIds: [],
      noteIds: [],
      ...(referenceDate ? { referenceDate } : {}),
    };
    const nowIso = deps.clock.now().toISOString();
    const autoActor: AuditActorContext = {
      actorType: "user",
      userId: d.proposal.delegate,
      channel: "automation",
      parentRun: run,
    };
    let currentTask = task;
    const cfWorking: Record<string, CustomFieldValue> = initialCfValues
      ? { ...initialCfValues }
      : {};
    let cfHydrated = initialCfValues !== undefined;
    let activeCfById = options?.cfById;
    const deferOpt = options?.deferRoute
      ? { deferRoute: options.deferRoute }
      : undefined;
    const target = completionTarget(d.proposal.definition);
    const seenCommentBodies = new Set<string>();
    const seenNotifications = new Set<string>();

    for (const action of extraActions) {
      if (action.type === "set_custom_field") {
        if (!cfHydrated) {
          const hyd = await hydrateTasksCustomFieldsInTx(repos, [
            { id: currentTask.id, effectiveProjectId: project.id },
          ]);
          Object.assign(cfWorking, hyd.get(currentTask.id) ?? {});
          cfHydrated = true;
        }
        if (!activeCfById) {
          activeCfById = (await loadActiveCustomFieldMap(repos, project.id)).byId;
        }
        const beforeVal = cfWorking[action.fieldId] ?? null;
        const resolvedRefDate =
          referenceDate ??
          (await resolveWorkspaceReferenceDate(repos, d.organization, nowIso));
        const afterVal = resolveCustomFieldActionValue(
          action.value,
          resolvedRefDate,
          activeCfById.get(action.fieldId),
        );
        if (areCustomFieldValuesEqual(beforeVal, afterVal)) continue;
        const applied = await applyTaskCustomFieldsInTx(repos, {
          workspaceId: d.organization,
          projectId: project.id,
          taskId: currentTask.id,
          updatedBy: d.proposal.delegate,
          values: { [action.fieldId]: afterVal },
          enforceAllRequired: false,
          nowIso,
        });
        if (!applied.ok) {
          throw new RollbackWorkResultError(applied.failure);
        }
        const updatedTask = await repos.tasks.update(currentTask.id, {
          updatedAt: nowIso,
        });
        if (updatedTask) currentTask = updatedTask;
        const nextCf = { ...cfWorking };
        if (afterVal === null) delete nextCf[action.fieldId];
        else nextCf[action.fieldId] = afterVal;
        await appendOutbox(
          repos,
          {
            workspaceId: d.organization,
            projectId: d.project,
            eventType: "task.custom_fields.updated",
            action: "task.custom_fields.update",
            outcome: "succeeded",
            actor: autoActor,
            targetType: "task",
            targetId: currentTask.id,
            reasonCode: null,
            payload: {
              taskId: currentTask.id,
              projectId: d.project,
              taskVersion: currentTask.version,
              statusId: currentTask.statusId,
              assigneeId: currentTask.assigneeId,
              fieldIds: [action.fieldId],
              changedFieldIds: [action.fieldId],
              beforeCustomFields: { ...cfWorking },
              afterCustomFields: nextCf,
              referenceDate: resolvedRefDate,
              rule: d.rule,
              revision: d.revision,
              run,
              origin: d.proposal.origin,
            },
          },
          undefined,
          d,
          deferOpt,
        );
        if (afterVal === null) delete cfWorking[action.fieldId];
        else cfWorking[action.fieldId] = afterVal;
        if (!summary.customFieldChanges) summary.customFieldChanges = [];
        summary.customFieldChanges.push({
          fieldId: action.fieldId,
          before: beforeVal,
          after: afterVal,
        });
      } else if (action.type === "set_status") {
        if (currentTask.statusId === action.statusId) continue;
        const prevTask = currentTask;
        const prevStatus = prevTask.statusId;
        const updated = await repos.tasks.update(prevTask.id, {
          statusId: action.statusId,
          updatedAt: nowIso,
        });
        if (!updated) throw Error("Task disappeared during operation");
        await appendOutbox(
          repos,
          {
            workspaceId: d.organization,
            projectId: d.project,
            eventType: "task.updated",
            action: "task.update",
            outcome: "succeeded",
            actor: autoActor,
            targetType: "task",
            targetId: updated.id,
            reasonCode: null,
            payload: {
              taskId: updated.id,
              projectId: d.project,
              taskVersion: updated.version,
              before: { statusId: prevStatus, assigneeId: prevTask.assigneeId },
              after: { statusId: updated.statusId, assigneeId: updated.assigneeId },
              changes: { statusId: action.statusId },
              rule: d.rule,
              revision: d.revision,
              run,
              origin: d.proposal.origin,
            },
          },
          undefined,
          d,
          deferOpt,
        );
        currentTask = updated;
        summary.statusChange = {
          before: summary.statusChange ? summary.statusChange.before : prevStatus,
          after: updated.statusId,
        };
      } else if (action.type === "set_assignee") {
        if (currentTask.assigneeId === action.assigneeId) continue;
        const prevAssignee = currentTask.assigneeId;
        const updated = await repos.tasks.update(currentTask.id, {
          assigneeId: action.assigneeId,
          updatedAt: nowIso,
        });
        if (!updated) throw Error("Task disappeared during operation");
        await appendOutbox(
          repos,
          {
            workspaceId: d.organization,
            projectId: d.project,
            eventType: "task.updated",
            action: "task.update",
            outcome: "succeeded",
            actor: autoActor,
            targetType: "task",
            targetId: updated.id,
            reasonCode: null,
            payload: {
              taskId: updated.id,
              projectId: d.project,
              taskVersion: updated.version,
              before: { statusId: currentTask.statusId, assigneeId: prevAssignee },
              after: { statusId: updated.statusId, assigneeId: updated.assigneeId },
              changes: { assigneeId: action.assigneeId },
              rule: d.rule,
              revision: d.revision,
              run,
              origin: d.proposal.origin,
            },
          },
          undefined,
          d,
          deferOpt,
        );
        currentTask = updated;
        summary.assigneeChange = {
          before: summary.assigneeChange ? summary.assigneeChange.before : prevAssignee,
          after: updated.assigneeId,
        };
      } else if (action.type === "move_section") {
        if (currentTask.sectionId === action.sectionId) continue;
        const prevSection = currentTask.sectionId;
        const descendants = await collectSameProjectDescendantsInTx(
          repos,
          [currentTask.id],
          project.id,
        );
        const idsToLock = Array.from(
          new Set([currentTask.id, ...descendants.map((ch) => ch.id)]),
        );
        const lockedRows = await repos.tasks.lockByIdsForUpdate(idsToLock);
        summary.sectionDescendantIds = Array.from(
          new Set([
            ...(summary.sectionDescendantIds ?? []),
            ...descendants.map((ch) => ch.id),
          ]),
        );
        const lockedById = new Map(lockedRows.map((row) => [row.id, row]));
        const beforeDescSection = new Map<TaskPublicId, SectionId | null>(
          descendants.map((ch) => [
            ch.id,
            lockedById.has(ch.id) ? lockedById.get(ch.id)!.sectionId : ch.sectionId,
          ]),
        );
        const updated = await repos.tasks.update(currentTask.id, {
          sectionId: action.sectionId,
          updatedAt: nowIso,
        });
        if (!updated) throw Error("Task disappeared during operation");
        lockedById.set(updated.id, updated);
        const movedDescendants =
          await propagateSectionToLockedSameProjectDescendantsInTx(
            repos,
            [updated.id],
            project.id,
            updated.sectionId,
            nowIso,
            lockedById,
          );
        await appendOutbox(
          repos,
          {
            workspaceId: d.organization,
            projectId: d.project,
            eventType: "task.updated",
            action: "task.update",
            outcome: "succeeded",
            actor: autoActor,
            targetType: "task",
            targetId: updated.id,
            reasonCode: null,
            payload: {
              taskId: updated.id,
              projectId: d.project,
              taskVersion: updated.version,
              before: { statusId: currentTask.statusId, assigneeId: currentTask.assigneeId },
              after: { statusId: updated.statusId, assigneeId: updated.assigneeId },
              changes: { sectionId: action.sectionId },
              ...(movedDescendants.length > 0
                ? { propagatedTaskIds: movedDescendants.map((m) => m.taskId) }
                : {}),
              rule: d.rule,
              revision: d.revision,
              run,
              origin: d.proposal.origin,
            },
          },
          undefined,
          d,
          deferOpt,
        );
        if (movedDescendants.length > 0) {
          const prevTracked = new Map(
            (summary.descendantSectionChanges ?? []).map((entry) => [
              entry.taskId,
              entry,
            ]),
          );
          for (const moved of movedDescendants) {
            const existing = prevTracked.get(moved.taskId);
            const origBefore =
              existing !== undefined
                ? existing.before
                : (beforeDescSection.get(moved.taskId) ?? null);
            prevTracked.set(moved.taskId, {
              taskId: moved.taskId,
              before: origBefore,
              afterVersion: moved.taskVersion,
            });
            const childRow = lockedById.get(moved.taskId);
            await appendOutbox(
              repos,
              {
                workspaceId: d.organization,
                projectId: d.project,
                eventType: "task.updated",
                action: "task.update",
                outcome: "succeeded",
                actor: autoActor,
                targetType: "task",
                targetId: moved.taskId,
                reasonCode: null,
                payload: {
                  taskId: moved.taskId,
                  projectId: d.project,
                  taskVersion: moved.taskVersion,
                  before: {
                    statusId: childRow?.statusId ?? null,
                    assigneeId: childRow?.assigneeId ?? null,
                  },
                  after: {
                    statusId: childRow?.statusId ?? null,
                    assigneeId: childRow?.assigneeId ?? null,
                  },
                  changes: { sectionId: updated.sectionId },
                  propagatedFromTaskId: updated.id,
                  rule: d.rule,
                  revision: d.revision,
                  run,
                  origin: d.proposal.origin,
                },
              },
              undefined,
              d,
              deferOpt,
            );
          }
          summary.descendantSectionChanges = Array.from(prevTracked.values());
        }
        currentTask = updated;
        summary.sectionChange = {
          before: summary.sectionChange ? summary.sectionChange.before : prevSection,
          after: updated.sectionId,
        };
      } else if (action.type === "notify_user") {
        const recipientUserId =
          action.recipient === "assignee"
            ? currentTask.assigneeId
            : action.recipient;
        if (!recipientUserId) {
          summary.skippedNotificationCount =
            (summary.skippedNotificationCount ?? 0) + 1;
          continue;
        }
        const trimmedMsg = action.message.trim();
        const dedupeKey = `${recipientUserId}\0${trimmedMsg}`;
        if (seenNotifications.has(dedupeKey)) {
          summary.skippedNotificationCount =
            (summary.skippedNotificationCount ?? 0) + 1;
          continue;
        }
        const targetUser = await repos.users.findById(recipientUserId);
        if (
          !targetUser ||
          targetUser.disabledAt !== null ||
          !canReadProject(
            await resolveActorProjectRole(repos, recipientUserId, project),
          )
        ) {
          summary.skippedNotificationCount =
            (summary.skippedNotificationCount ?? 0) + 1;
          continue;
        }
        seenNotifications.add(dedupeKey);
        const notifyInAppEnabled = await isRecipientInAppKindEnabledInTx(
          repos,
          d.organization,
          recipientUserId,
          "mention",
        );
        if (notifyInAppEnabled) {
          const inboxItemId = deps.idGenerator.next("ibx");
          await repos.inboxItems.create({
            id: inboxItemId,
            workspaceId: d.organization,
            recipientUserId,
            kind: "mention",
            actorUserId: d.proposal.delegate,
            projectId: d.project,
            taskId: currentTask.id,
            commentId: null,
            approvalId: null,
            title: `[${d.rule}] ${currentTask.title}`.slice(0, 200),
            bodyPreview: trimmedMsg.slice(0, 200),
            createdAt: nowIso,
          });
          await appendOutbox(repos, {
            workspaceId: d.organization,
            projectId: d.project,
            eventType: "inbox.created",
            action: "inbox.create",
            outcome: "succeeded",
            actor: autoActor,
            targetType: "inbox_item",
            targetId: inboxItemId,
            reasonCode: null,
            payload: {
              recipientUserId,
              kind: "mention",
              taskId: currentTask.id,
              rule: d.rule,
              revision: d.revision,
              run,
            },
          });
        }
        const notifEv = await appendOutbox(repos, {
          workspaceId: d.organization,
          projectId: d.project,
          eventType: "automation.notification.sent",
          action: "automation.notify",
          outcome: "succeeded",
          actor: autoActor,
          targetType: "task",
          targetId: currentTask.id,
          reasonCode: null,
          payload: {
            taskId: currentTask.id,
            projectId: d.project,
            recipientUserId,
            message: trimmedMsg.slice(0, 200),
            rule: d.rule,
            revision: d.revision,
            run,
            origin: d.proposal.origin,
          },
        });
        await enqueueEmailNotificationInTx(repos, deps, {
          workspaceId: d.organization,
          projectId: d.project,
          recipientUserId,
          kind: "mention",
          sourceEventId: notifEv.eventId,
          taskId: currentTask.id,
        });
        if (!summary.notifiedUserIds) summary.notifiedUserIds = [];
        summary.notifiedUserIds.push(recipientUserId);
      } else if (action.type === "add_comment") {
        const normalizedBody = action.body.trim();
        if (seenCommentBodies.has(normalizedBody)) {
          summary.skippedDuplicateCommentCount =
            (summary.skippedDuplicateCommentCount ?? 0) + 1;
          continue;
        }
        seenCommentBodies.add(normalizedBody);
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
        const commentOutbox = await appendOutbox(repos, {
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
        await notifyTaskFollowersInTx(repos, deps, {
          workspaceId: d.organization,
          project,
          task: {
            id: task.id,
            version: task.version,
            title: task.title,
            dueOn: task.dueOn,
          },
          actor: autoActor,
          kind: "comment",
          emailKind: null,
          commentId,
          title: `New comment on ${task.title}`,
          bodyPreview: stripMarkdownForSnippet(action.body).slice(0, 200),
          sourceEventId: commentOutbox.eventId,
          entryPoint: "worker",
          appendOutbox,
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
        await autoFollowInTx(repos, {
          taskId: subtask.id,
          workspaceId: d.organization,
          userId: subtask.createdBy ?? d.proposal.delegate,
          source: "creator",
          addedByUserId: d.proposal.delegate,
          nowIso: subtask.createdAt,
        });
        if (subtask.assigneeId) {
          await autoFollowInTx(repos, {
            taskId: subtask.id,
            workspaceId: d.organization,
            userId: subtask.assigneeId,
            source: "assignee",
            addedByUserId: d.proposal.delegate,
            nowIso: subtask.createdAt,
          });
        }
        if (subtask.assigneeId && subtask.assigneeId !== d.proposal.delegate) {
          await notifyTaskRecipientsInTx(repos, deps, {
            workspaceId: d.organization,
            project,
            task: {
              id: subtask.id,
              version: subtask.version,
              title: subtask.title,
              dueOn: subtask.dueOn,
            },
            actor: autoActor,
            kind: "task_assigned",
            emailKind: "task_assigned",
            recipientUserIds: [subtask.assigneeId],
            title: `Assigned: ${subtask.title}`,
            bodyPreview: subtask.title,
            sourceEventId: subtaskEvent.eventId,
            entryPoint: "system",
            appendOutbox: (r, outEv) => appendOutbox(r, outEv, undefined, d, deferOpt),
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
        await autoFollowInTx(repos, {
          taskId: task.id,
          workspaceId: d.organization,
          userId: action.approverUserId,
          source: "approval",
          addedByUserId: d.proposal.delegate,
          nowIso,
        });
        const approvalInAppEnabled = await isRecipientInAppKindEnabledInTx(
          repos,
          d.organization,
          action.approverUserId,
          "approval_requested",
        );
        if (approvalInAppEnabled) {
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
        }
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
    // Apply completion once, after all other edits, so a recurring task inherits
    // the final values and downstream rules see the committed version.
    if (target !== undefined && target !== (currentTask.completedAt !== null)) {
      const before = currentTask.completedAt;
      await change(repos, d, project, currentTask, "completedAt",
        target ? nowIso : null, run, false, undefined, options?.deferRoute);
      const updated = await repos.tasks.findById(currentTask.id);
      if (!updated) throw Error("Task disappeared during completion");
      currentTask = updated;
      const next = target
        ? await onTaskCompletedInTx(repos, autoActor, project, updated, nowIso, options?.didRebalance, d)
        : null;
      summary.completionChange = {
        before, after: updated.completedAt,
        ...(next && { nextRecurringTaskId: next.id }),
      };
    }
    if (summary.sectionChange !== undefined && summary.subtaskIds.length > 0) {
      summary.sectionDescendantIds = Array.from(
        new Set([
          ...(summary.sectionDescendantIds ?? []),
          ...(summary.subtaskIds as TaskPublicId[]),
        ]),
      );
    }
    return { summary, finalTask: currentTask };
  }

  async function change(
    repos: TransactionRepositories,
    d: Delivery,
    project: ProjectRecord,
    task: TaskRecord,
    field: TaskField | "customField" | "completedAt",
    value: string | null,
    run: string,
    undo: boolean,
    cfMeta?: {
      fieldId: CustomFieldId;
      cfValue: CustomFieldValue | null;
      beforeCustomFields: Record<string, CustomFieldValue>;
      referenceDate?: string;
    },
    deferRoute?: OutboxEventRecord[],
  ) {
    const nowIso = deps.clock.now().toISOString();
    const automationActor: AuditActorContext = {
      actorType: "user",
      userId: d.proposal.delegate,
      channel: "automation",
      parentRun: run,
    };
    const deferOpt = deferRoute ? { deferRoute } : undefined;
    if (field === "customField") {
      if (!cfMeta) throw Error("Missing custom field metadata");
      const applied = await applyTaskCustomFieldsInTx(repos, {
        workspaceId: d.organization,
        projectId: d.project,
        taskId: task.id,
        updatedBy: d.proposal.delegate,
        values: { [cfMeta.fieldId]: cfMeta.cfValue },
        enforceAllRequired: false,
        nowIso,
      });
      if (!applied.ok) {
        throw new RollbackWorkResultError(applied.failure);
      }
      const updated = await repos.tasks.update(task.id, { updatedAt: nowIso });
      if (!updated) throw Error("Task disappeared during operation");
      const afterCustomFields = { ...cfMeta.beforeCustomFields };
      if (cfMeta.cfValue === null) delete afterCustomFields[cfMeta.fieldId];
      else afterCustomFields[cfMeta.fieldId] = cfMeta.cfValue;
      await appendOutbox(
        repos,
        {
          workspaceId: d.organization,
          projectId: d.project,
          eventType: "task.custom_fields.updated",
          action: "task.custom_fields.update",
          outcome: "succeeded",
          actor: automationActor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            projectId: d.project,
            taskVersion: updated.version,
            statusId: updated.statusId,
            assigneeId: updated.assigneeId,
            fieldIds: [cfMeta.fieldId],
            changedFieldIds: [cfMeta.fieldId],
            beforeCustomFields: cfMeta.beforeCustomFields,
            afterCustomFields,
            ...(cfMeta.referenceDate ? { referenceDate: cfMeta.referenceDate } : {}),
            rule: d.rule,
            revision: d.revision,
            run,
            origin: d.proposal.origin,
            compensation: undo,
          },
        },
        undefined,
        d,
        deferOpt,
      );
      return updated.version;
    }
    const updated = await repos.tasks.update(task.id, {
      ...(field === "completedAt" ? { completedAt: value }
        : field === "assigneeId" ? { assigneeId: value as UserId | null }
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
          before: { statusId: task.statusId, assigneeId: task.assigneeId, completedAt: task.completedAt },
          after: { statusId: updated.statusId, assigneeId: updated.assigneeId, completedAt: updated.completedAt },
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
      deferOpt,
    );
    if (!undo && !deferRoute) {
      await notifyTransition(repos, d, project, task, updated, updateEvent, run);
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
        conflicts?: AutomationConflictWarning[];
        draflowCapabilities?: DraflowRuleCapabilities;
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
        !isRuleOperation(op) ||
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
      const resume = op === "resume";
      const previewResume = op === "preview_resume";
      const checkGrants = op === "check_grants";
      const preview = op === "preview";
      if (op === "publish" || op === "resume") {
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
      const isReadOnlyManageOp = preview || previewResume || checkGrants;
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
        const projectRules = await repos.automation.rules(projectId);
        const prior = projectRules.find((r) => r.rule === rule);
        const expected = prior?.revision ?? 0;
        if ((!checkGrants || command.revision !== undefined) &&
            (typeof command.revision !== "number" || !Number.isSafeInteger(command.revision) || command.revision < 0)) {
          return fail<never>(400, "VALIDATION_ERROR", "error.validation");
        }
        if (
          (!checkGrants || command.revision !== undefined) &&
          command.revision !== expected
        ) {
          if (op === "publish" || op === "stop" || op === "resume") {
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
          return fail<never>(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: expected,
            details: {
              driftKind: "revision_conflict",
              currentRevision: expected,
            },
          });
        }
        if ((stop || resume || previewResume) && !prior) {
          return fail<never>(404, "NOT_FOUND", "error.notFound");
        }
        if ((resume || previewResume) && prior!.enabled) {
          return fail<never>(409, "CONFLICT", "error.conflict", {
            currentVersion: expected,
          });
        }
        const definition =
          stop || resume || previewResume
            ? prior!.definition
            : parseRule(command.definition);
        if (resume || previewResume) {
          const priorDelegateUser = await repos.users.findById(prior!.actor);
          const priorDelegateRole = await resolveActorProjectRole(
            repos,
            prior!.actor,
            project,
          );
          if (
            !priorDelegateUser ||
            priorDelegateUser.disabledAt !== null ||
            !canWriteProjectTasks(priorDelegateRole) ||
            !definition ||
            !(await validCandidates(repos, project, definition, prior!.actor))
          ) {
            return fail<never>(400, "VALIDATION_ERROR", "error.validation");
          }
        } else if (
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

        const delegate = stop || resume || previewResume ? prior!.actor : actor.userId;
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
            definition.action.field === "customField"
              ? definition.action.value
              : definition.action.value,
          ];
          for (const extra of definition.extraActions ?? []) {
            if (extra.type === "create_subtask") {
              labelIds.push(extra.assigneeId, extra.statusId);
            } else if (extra.type === "request_approval") {
              labelIds.push(extra.approverUserId);
            } else if (extra.type === "set_status") {
              labelIds.push(extra.statusId);
            } else if (extra.type === "set_assignee") {
              labelIds.push(extra.assigneeId);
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
        const conflicts =
          preview || previewResume
            ? analyzeAutomationRuleConflicts(
              {
                rule,
                revision: expected + 1,
                enabled: true,
                when: definition.when,
                ...(definition.from !== undefined ? { from: definition.from } : {}),
                ...(definition.to !== undefined ? { to: definition.to } : {}),
                ...(definition.triggerFieldId !== undefined
                  ? { triggerFieldId: definition.triggerFieldId }
                  : {}),
                ...(definition.triggerChangeKind !== undefined
                  ? { triggerChangeKind: definition.triggerChangeKind }
                  : {}),
                ...(definition.dueTriggerKind !== undefined
                  ? { dueTriggerKind: definition.dueTriggerKind }
                  : {}),
                ...(definition.conditions !== undefined
                  ? { conditions: definition.conditions }
                  : {}),
                action:
                  definition.action.field === "customField"
                    ? {
                        field: "customField" as const,
                        fieldId: definition.action.fieldId,
                        value: definition.action.value,
                      }
                    : {
                        field: definition.action.field,
                        value: definition.action.value,
                      },
                extraActions: definition.extraActions,
                httpRequest: definition.httpRequest,
              },
              projectRules.map((r) => ({
                rule: r.rule,
                revision: r.revision,
                enabled: r.enabled,
                when: r.definition.when,
                ...(r.definition.from !== undefined ? { from: r.definition.from } : {}),
                ...(r.definition.to !== undefined ? { to: r.definition.to } : {}),
                ...(r.definition.triggerFieldId !== undefined
                  ? { triggerFieldId: r.definition.triggerFieldId }
                  : {}),
                ...(r.definition.triggerChangeKind !== undefined
                  ? { triggerChangeKind: r.definition.triggerChangeKind }
                  : {}),
                ...(r.definition.dueTriggerKind !== undefined
                  ? { dueTriggerKind: r.definition.dueTriggerKind }
                  : {}),
                ...(r.definition.conditions !== undefined
                  ? { conditions: r.definition.conditions }
                  : {}),
                action:
                  r.definition.action.field === "customField"
                    ? {
                        field: "customField" as const,
                        fieldId: r.definition.action.fieldId,
                        value: r.definition.action.value,
                      }
                    : {
                        field: r.definition.action.field,
                        value: r.definition.action.value,
                      },
                extraActions: r.definition.extraActions,
                httpRequest: r.definition.httpRequest,
              })),
            )
          : undefined;
        const draflowCapabilities =
          preview || previewResume
            ? inspectDraflowRuleCapabilities({
              rule,
              revision: expected + 1,
              enabled: true,
              when: definition.when,
              ...(definition.dueTriggerKind !== undefined
                ? { dueTriggerKind: definition.dueTriggerKind }
                : {}),
              ...(definition.conditions !== undefined
                ? { conditions: definition.conditions }
                : {}),
              action:
                definition.action.field === "customField"
                  ? {
                      field: "customField" as const,
                      fieldId: definition.action.fieldId,
                      value: definition.action.value,
                    }
                  : {
                      field: definition.action.field,
                      value: definition.action.value,
                    },
              extraActions: definition.extraActions,
              httpRequest: definition.httpRequest,
            })
          : undefined;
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
            ...(conflicts ? { conflicts } : {}),
            ...(draflowCapabilities ? { draflowCapabilities } : {}),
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
        conflicts,
        draflowCapabilities,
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
      if (preview || previewResume || checkGrants) {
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
              ...(conflicts ? { conflicts } : {}),
              ...(draflowCapabilities ? { draflowCapabilities } : {}),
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
              ...(conflicts ? { conflicts } : {}),
              ...(draflowCapabilities ? { draflowCapabilities } : {}),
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
                return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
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
          return fail<never>(409, "VERSION_CONFLICT", "error.versionConflict", {
            details: { driftKind: "revision_conflict" },
          });
        }
        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId,
          eventType: RULE_OPERATION_EVENT_MAP[op],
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
            eventType: AUTOMATION_RESULT_EVENT_MAP[status],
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
            const {
              task,
              resolved,
              authorized,
              field,
              value,
              status,
              customFieldId,
              customFieldBeforeValue,
              customFieldAfterValue,
              currentCfValues,
              referenceDate,
              skipReason,
            } = evaluation;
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
            const primaryChanges = Boolean(
              task &&
                (field === "customField"
                  ? !areCustomFieldValuesEqual(
                      customFieldBeforeValue,
                      customFieldAfterValue,
                    )
                  : currentValue(task, field) !== value),
            );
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
            const deferredTaskEvents: OutboxEventRecord[] | undefined =
              outcome === "applied" && hasExtraActions ? [] : undefined;
            let version =
              outcome === "applied" && primaryChanges && field !== "completed"
                ? await change(
                    repos,
                    d,
                    resolved!.project,
                    task!,
                    field,
                    value,
                    run,
                    false,
                    field === "customField" && customFieldId
                      ? {
                          fieldId: customFieldId,
                          cfValue: customFieldAfterValue,
                          beforeCustomFields: currentCfValues,
                          referenceDate,
                        }
                      : undefined,
                    deferredTaskEvents,
                  )
                : (task?.version ?? 0);
            const postPrimaryCfValues: Record<string, CustomFieldValue> = {
              ...currentCfValues,
            };
            if (outcome === "applied" && primaryChanges && field === "customField" && customFieldId) {
              if (customFieldAfterValue === null) {
                delete postPrimaryCfValues[customFieldId];
              } else {
                postPrimaryCfValues[customFieldId] = customFieldAfterValue;
              }
            }
            let taskForExtras = task;
            if (outcome === "applied" && primaryChanges && field !== "completed" && task) {
              const refreshed = await repos.tasks.findById(task.id);
              if (refreshed) taskForExtras = refreshed;
            }
            let effects: AutomationCompoundEffectSummary | undefined;
            let transition: ReturnType<typeof taskTransition> | undefined;
            let httpDispatchPlan: HttpDispatchPlan | null = null;
            if (outcome === "applied" && (hasExtraActions || hasHttpRequest || field === "completed")) {
              if (hasExtraActions || field === "completed") {
                const extraResult = await applyCompoundActionsInTx(
                  repos,
                  d,
                  resolved!.project,
                  taskForExtras!,
                  run,
                  def.extraActions ?? [],
                  ruleUsesCustomFields(def) ? postPrimaryCfValues : undefined,
                  referenceDate,
                  {
                    cfById: evaluation.cfById,
                    deferRoute: deferredTaskEvents,
                    didRebalance: attempt > 0,
                  },
                );
                effects = extraResult.summary;
                version = extraResult.finalTask.version;
                if (deferredTaskEvents?.length) {
                  transition = await routeCompoundEvents(
                    repos, d, resolved!.project, run, deferredTaskEvents, task!, extraResult.finalTask,
                  );
                }
              } else {
                effects = {
                  commentIds: [],
                  subtaskIds: [],
                  approvalIds: [],
                  noteIds: [],
                  ...(referenceDate ? { referenceDate } : {}),
                };
              }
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
                effects.noteIds.length === 0 &&
                !(effects.customFieldChanges && effects.customFieldChanges.length > 0) &&
                !effects.completionChange &&
                !effects.statusChange &&
                !effects.assigneeChange &&
                !effects.sectionChange &&
                !(effects.notifiedUserIds && effects.notifiedUserIds.length > 0)
              ) {
                // Match simulateAutomation: when neither the primary field nor any
                // compound action mutated state (e.g. only skipped duplicate approvals),
                // classify the execution as skipped/unchanged.
                outcome = "skipped";
              }
            }
            const beforeDisplay = authorized
              ? field === "customField"
                ? serializeActionDisplay(customFieldBeforeValue)
                : currentValue(task!, field)
              : null;
            const afterDisplay = authorized ? value : null;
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
              ...(field === "customField" && customFieldId
                ? {
                    customFieldId,
                    beforeValue: authorized ? customFieldBeforeValue : null,
                    afterValue: authorized ? customFieldAfterValue : null,
                  }
                : {}),
              before: beforeDisplay,
              after: afterDisplay,
              version,
              status: outcome,
              decision: null,
              reason:
                outcome === "denied"
                  ? "permission"
                  : status === "skipped"
                    ? (skipReason ?? "stale-or-condition")
                    : outcome === "skipped"
                      ? "unchanged"
                      : "applied",
              ...(effects ? { effects } : {}),
            };
            await repos.automation.record(receipt);
            await appendOutbox(repos, {
              workspaceId: workspace,
              projectId,
              eventType: AUTOMATION_RESULT_EVENT_MAP[outcome],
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
                ...(transition && {
                  taskTransitions: { [d.proposal.task]: transition },
                }),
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
        const activeCfDefs = await repos.customFields.listDefinitionsByProject(
          projectId,
          { includeDeleted: false },
        );
        const wsSettings = await repos.workspaceSettings.findByWorkspaceId(
          project.workspaceId,
        );
        const activeSections = (
          await repos.sections.listByProject(projectId, {
            includeUnsectioned: false,
          })
        )
          .filter((s) => s.deletedAt === null)
          .map((s) => ({ id: s.id, name: s.name }));
        const projectSchedules = (
          await repos.schedules.listByProject(projectId)
        ).map((job) => {
          let triggerKinds: string[] | undefined;
          if (job.kind === "due_reminder") {
            try {
              const parsed = JSON.parse(job.configJson) as {
                triggerKinds?: unknown;
              };
              if (Array.isArray(parsed.triggerKinds)) {
                triggerKinds = parsed.triggerKinds.filter(
                  (k): k is string => typeof k === "string",
                );
              }
            } catch {
              triggerKinds = undefined;
            }
          }
          return {
            id: job.id,
            name: job.name,
            kind: job.kind,
            enabled: job.enabled,
            version: job.version,
            cronExpr: job.cronExpr,
            nextRunAt: job.nextRunAt,
            lastRunAt: job.lastRunAt,
            ...(triggerKinds ? { triggerKinds } : {}),
          };
        });
        return {
          ok: true as const,
          data: {
            project: project.name,
            workspaceId: project.workspaceId,
            workspaceTimezone: wsSettings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE,
            manage: canManage,
            draflowConnected: Boolean(deps.draflowPublication),
            ...(operatorConsoleUrl ? { operatorConsole: operatorConsoleUrl } : {}),
            members,
            rules,
            statuses: (await repos.statuses.listByProject(projectId)).map((s) => ({
              id: s.id,
              name: s.name,
            })),
            sections: activeSections,
            schedules: projectSchedules,
            customFields: activeCfDefs.map(toCustomFieldDefinitionDto),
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
        const simUsesCf = ruleUsesCustomFields(def);
        const simRefDate = simUsesCf
          ? await resolveWorkspaceReferenceDate(
              repos,
              pr.workspaceId,
              deps.clock.now().toISOString(),
            )
          : undefined;
        const simCurrentCf: Record<string, CustomFieldValue> = simUsesCf
          ? ((
              await hydrateTasksCustomFieldsInTx(repos, [
                { id: task.id, effectiveProjectId: pr.id },
              ])
            ).get(task.id) ?? {})
          : {};
        const sample =
          def.when === "manual"
            ? {
                eventType: "task.manual",
                payload: { rule, ...fields, taskVersion: task.version },
              }
            : def.when === "due.approaching"
              ? task.dueOn
                ? {
                    eventType:
                      def.dueTriggerKind === "due_before_1h"
                        ? "task.due.before_1h"
                        : def.dueTriggerKind === "due_overdue"
                          ? "task.due.overdue"
                          : "task.due.today",
                    payload: {
                      ...fields,
                      taskVersion: task.version,
                      dueOn: task.dueOn,
                    },
                  }
                : undefined
              : def.when === "custom_field.changed" && def.triggerFieldId
                ? {
                    eventType: "task.custom_fields.updated",
                    payload: {
                      ...fields,
                      taskVersion: task.version,
                      changedFieldIds: [def.triggerFieldId],
                    },
                  }
                : def.when === "task.created"
                  ? (await repos.automation.events(projectId, id, undefined, "task.created"))[0]
                  : await sampleTaskUpdate(repos, projectId, task);
        if (!sample || !matchesTrigger(def, rule, sample.eventType, sample.payload)) {
          const skipBefore =
            def.action.field === "customField"
              ? serializeActionDisplay(simCurrentCf[def.action.fieldId] ?? null)
              : currentValue(task, def.action.field);
          return {
            ok: true as const,
            data: {
              dryRun: true as const,
              task: task.title,
              field: def.action.field,
              ...(def.action.field === "customField"
                ? { customFieldId: def.action.fieldId }
                : {}),
              before: skipBefore,
              after: skipBefore,
              status: "skipped" as const,
              reason:
                def.when === "due.approaching" && !task.dueOn
                  ? "no_due_date"
                  : "trigger-or-condition",
              ...(simRefDate ? { referenceDate: simRefDate } : {}),
              actions: [] as SimulatedAutomationAction[],
              beforeAfterDiff: [],
              plannedNotifications: 0,
            },
          };
        }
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
          ...(simRefDate ? { referenceDate: simRefDate } : {}),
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
              ...(result.referenceDate ? { referenceDate: result.referenceDate } : {}),
              ...(result.conditionTrace ? { conditionTrace: result.conditionTrace } : {}),
              actions: [
                {
                  type: "update_task",
                  status: "denied",
                  summary: `Denied update to ${field}`,
                },
              ] as SimulatedAutomationAction[],
            },
          };
        const before =
          field === "customField"
            ? serializeActionDisplay(result.customFieldBeforeValue)
            : currentValue(task, field);
        const after = result.value;
        const actions: SimulatedAutomationAction[] = [];
        const isPrepared = result.status === "prepared";
        const primaryChanges =
          field === "customField"
            ? !areCustomFieldValuesEqual(
                result.customFieldBeforeValue,
                result.customFieldAfterValue,
              )
            : before !== after;
        const fieldDisplay =
          field === "customField" && result.customFieldId
            ? (result.cfById?.get(result.customFieldId)?.name ?? result.customFieldId)
            : field;
        actions.push({
          type: "update_task",
          status: !isPrepared
            ? "would_skip"
            : primaryChanges
              ? "would_apply"
              : "unchanged",
          summary: `${fieldDisplay}: ${before ?? "none"} -> ${isPrepared ? (after ?? "none") : (before ?? "none")}`,
          details: {
            field,
            ...(result.customFieldId ? { customFieldId: result.customFieldId } : {}),
            before,
            after: isPrepared ? after : before,
          },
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
        const simCfWorking: Record<string, CustomFieldValue> = {
          ...result.currentCfValues,
        };
        let simStatusId: StatusId | null = task.statusId;
        let simAssigneeId: UserId | null = task.assigneeId;
        let simSectionId: SectionId | null = task.sectionId;
        const simSeenComments = new Set<string>();
        const simSeenNotifications = new Set<string>();
        let plannedNotifications = 0;
        const beforeAfterDiff: Array<{
          target: string;
          label: string;
          before: string | null;
          after: string | null;
          changed: boolean;
        }> = [
          {
            target:
              field === "customField" && result.customFieldId
                ? `customField:${result.customFieldId}`
                : field,
            label: fieldDisplay,
            before: before ?? null,
            after: isPrepared ? (after ?? null) : (before ?? null),
            changed: isPrepared && primaryChanges,
          },
        ];
        if (isPrepared && primaryChanges) {
          if (field === "customField" && result.customFieldId) {
            if (result.customFieldAfterValue === null) {
              delete simCfWorking[result.customFieldId];
            } else {
              simCfWorking[result.customFieldId] = result.customFieldAfterValue;
            }
          } else if (field === "statusId") {
            simStatusId = result.value as StatusId | null;
          } else if (field === "assigneeId") {
            simAssigneeId = result.value as UserId | null;
          }
        }
        for (const extra of def.extraActions ?? []) {
          if (extra.type === "set_custom_field") {
            const cfDef = result.cfById?.get(extra.fieldId);
            const curVal = simCfWorking[extra.fieldId] ?? null;
            const nextVal = result.referenceDate
              ? resolveCustomFieldActionValue(extra.value, result.referenceDate, cfDef)
              : null;
            const changes = !areCustomFieldValuesEqual(curVal, nextVal);
            actions.push({
              type: "set_custom_field",
              status: !isPrepared
                ? "would_skip"
                : changes
                  ? "would_apply"
                  : "unchanged",
              summary: `${cfDef?.name ?? extra.fieldId}: ${serializeActionDisplay(curVal) ?? "none"} -> ${serializeActionDisplay(isPrepared ? nextVal : curVal) ?? "none"}`,
              details: {
                fieldId: extra.fieldId,
                before: curVal,
                after: isPrepared ? nextVal : curVal,
              },
            });
            if (isPrepared && changes) {
              if (nextVal === null) delete simCfWorking[extra.fieldId];
              else simCfWorking[extra.fieldId] = nextVal;
            }
            beforeAfterDiff.push({
              target: `customField:${extra.fieldId}`,
              label: cfDef?.name ?? extra.fieldId,
              before: serializeActionDisplay(curVal),
              after: serializeActionDisplay(isPrepared ? nextVal : curVal),
              changed: isPrepared && changes,
            });
          } else if (extra.type === "set_completion") {
            const before = currentValue(task, "completed");
            const after = isPrepared ? String(extra.completed) : before;
            actions.push({
              type: "set_completion",
              status: !isPrepared ? "would_skip" : before === after ? "unchanged" : "would_apply",
              summary: "completed: " + before + " -> " + after,
              details: { before, after },
            });
            beforeAfterDiff.push({
              target: "completed", label: "completed", before, after, changed: before !== after,
            });
          } else if (extra.type === "set_status") {
            const changes = simStatusId !== extra.statusId;
            actions.push({
              type: "set_status",
              status: !isPrepared
                ? "would_skip"
                : changes
                  ? "would_apply"
                  : "unchanged",
              summary: `statusId: ${simStatusId ?? "none"} -> ${isPrepared ? (extra.statusId ?? "none") : (simStatusId ?? "none")}`,
              details: {
                before: simStatusId,
                after: isPrepared ? extra.statusId : simStatusId,
              },
            });
            beforeAfterDiff.push({
              target: "statusId",
              label: "statusId",
              before: simStatusId,
              after: isPrepared ? extra.statusId : simStatusId,
              changed: isPrepared && changes,
            });
            if (isPrepared && changes) {
              simStatusId = extra.statusId;
            }
          } else if (extra.type === "set_assignee") {
            const changes = simAssigneeId !== extra.assigneeId;
            actions.push({
              type: "set_assignee",
              status: !isPrepared
                ? "would_skip"
                : changes
                  ? "would_apply"
                  : "unchanged",
              summary: `assigneeId: ${simAssigneeId ?? "none"} -> ${isPrepared ? (extra.assigneeId ?? "none") : (simAssigneeId ?? "none")}`,
              details: {
                before: simAssigneeId,
                after: isPrepared ? extra.assigneeId : simAssigneeId,
              },
            });
            beforeAfterDiff.push({
              target: "assigneeId",
              label: "assigneeId",
              before: simAssigneeId,
              after: isPrepared ? extra.assigneeId : simAssigneeId,
              changed: isPrepared && changes,
            });
            if (isPrepared && changes) {
              simAssigneeId = extra.assigneeId;
            }
          } else if (extra.type === "move_section") {
            const changes = simSectionId !== extra.sectionId;
            actions.push({
              type: "move_section",
              status: !isPrepared
                ? "would_skip"
                : changes
                  ? "would_apply"
                  : "unchanged",
              summary: `sectionId: ${simSectionId ?? "none"} -> ${isPrepared ? (extra.sectionId ?? "none") : (simSectionId ?? "none")}`,
              details: {
                before: simSectionId,
                after: isPrepared ? extra.sectionId : simSectionId,
              },
            });
            beforeAfterDiff.push({
              target: "sectionId",
              label: "sectionId",
              before: simSectionId,
              after: isPrepared ? extra.sectionId : simSectionId,
              changed: isPrepared && changes,
            });
            if (isPrepared && changes) {
              simSectionId = extra.sectionId;
            }
          } else if (extra.type === "notify_user") {
            const resolvedRecipient =
              extra.recipient === "assignee" ? simAssigneeId : extra.recipient;
            const trimmedMsg = extra.message.trim();
            const dedupeKey = resolvedRecipient
              ? `${resolvedRecipient}\0${trimmedMsg}`
              : null;
            const isDuplicate =
              dedupeKey !== null && simSeenNotifications.has(dedupeKey);
            let recipientEligible = false;
            if (resolvedRecipient !== null && !isDuplicate) {
              const targetUser = await repos.users.findById(resolvedRecipient);
              recipientEligible = Boolean(
                targetUser &&
                  targetUser.disabledAt === null &&
                  canReadProject(
                    await resolveActorProjectRole(repos, resolvedRecipient, pr),
                  ),
              );
            }
            const willApply =
              isPrepared && resolvedRecipient !== null && !isDuplicate && recipientEligible;
            if (willApply && dedupeKey) {
              simSeenNotifications.add(dedupeKey);
              plannedNotifications += 1;
            }
            actions.push({
              type: "notify_user",
              status: willApply ? "would_apply" : "would_skip",
              summary: !resolvedRecipient
                ? "Skipped (no assignee)"
                : !isDuplicate && !recipientEligible
                  ? `Skipped (ineligible recipient ${resolvedRecipient})`
                  : `Notify ${resolvedRecipient}: ${trimmedMsg.slice(0, 80)}`,
              details: {
                recipient: resolvedRecipient,
                duplicate: isDuplicate,
                eligible: recipientEligible,
              },
            });
          } else if (extra.type === "add_comment") {
            const normalizedBody = extra.body.trim();
            const isDuplicate = simSeenComments.has(normalizedBody);
            const willApply = isPrepared && !isDuplicate;
            if (willApply) simSeenComments.add(normalizedBody);
            actions.push({
              type: "add_comment",
              status: willApply ? "would_apply" : "would_skip",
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
            ...(result.customFieldId ? { customFieldId: result.customFieldId } : {}),
            before,
            after: isPrepared && !httpExecutorMissing ? after : before,
            status: overallStatus,
            reason:
              isPrepared && httpExecutorMissing
                ? "http_executor_unconfigured"
                : result.status === "skipped"
                  ? (result.skipReason ?? "stale-or-condition")
                  : overallStatus === "skipped"
                    ? "unchanged"
                    : "eligible",
            ...(result.referenceDate ? { referenceDate: result.referenceDate } : {}),
            ...(result.conditionTrace ? { conditionTrace: result.conditionTrace } : {}),
            actions,
            beforeAfterDiff,
            plannedNotifications,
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
                  current.task &&
                  (await canUndoReceiptInTx(
                    repos,
                    pr,
                    current.task,
                    d,
                    receipt,
                    current.currentCfValues,
                    current.cfById,
                  ))
                ) {
                  actions.push("undo");
                }
              }
            }
          }
          const diagnostic =
            e.eventType === "automation.skipped" ||
            e.eventType === "automation.denied" ||
            e.eventType === "automation.rule.publish.denied" ||
            e.eventType === "automation.http.failed"
              ? {
                  category:
                    e.reasonCode === "cycle" ||
                    e.reasonCode === "cycle_depth_exceeded"
                      ? "cycle"
                      : e.reasonCode === "broken_field_reference"
                        ? "broken_reference"
                        : e.reasonCode === "stale-or-condition"
                          ? "stale"
                          : e.reasonCode === "permission"
                            ? "permission"
                            : e.reasonCode === "condition"
                              ? "condition"
                              : e.eventType === "automation.http.failed"
                                ? "http"
                                : "other",
                  safeNextAction:
                    e.reasonCode === "cycle" ||
                    e.reasonCode === "cycle_depth_exceeded"
                      ? "automation.diag.fixCycle"
                      : e.reasonCode === "broken_field_reference"
                        ? "automation.diag.fixFieldRef"
                        : e.reasonCode === "stale-or-condition"
                          ? "automation.diag.reviewTask"
                          : e.reasonCode === "permission"
                            ? "automation.diag.checkPermission"
                            : e.reasonCode === "condition"
                              ? "automation.diag.checkCondition"
                              : e.eventType === "automation.http.failed"
                                ? "automation.diag.checkHttp"
                                : "automation.diag.inspectRule",
                }
              : undefined;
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
            ...(diagnostic ? { diagnostic } : {}),
            decision: receipt ? receipt.decision : null,
            actions,
            ...(receipt
              ? {
                  field: receipt.field,
                  ...(receipt.customFieldId
                    ? { customFieldId: receipt.customFieldId }
                    : {}),
                  before: receipt.before,
                  after: receipt.after,
                  ...(receipt.beforeValue !== undefined
                    ? { beforeValue: receipt.beforeValue }
                    : {}),
                  ...(receipt.afterValue !== undefined
                    ? { afterValue: receipt.afterValue }
                    : {}),
                }
              : {}),
            ...(receipt && receipt.effects ? { effects: receipt.effects } : {}),
          });
        }
        for (const { delivery: d, run, reason, at } of await repos.automation.routed(
          projectId,
          taskId,
          rule,
        )) {
          if ((!d.proposal.definition.apply && !reason?.startsWith("dispatch_")) || entries.some((e) => run && e.run === run))
            continue;
          const task = await repos.tasks.findById(d.proposal.task);
          if (
            !task ||
            (await resolveTaskEffectiveProject(repos, task))?.project.id !== projectId
          )
            continue;
          const dispatchStatus = reason?.startsWith("dispatch_unknown:") ? "automation.dispatch_unknown"
            : reason?.startsWith("dispatch_failed:") ? "automation.dispatch_failed" : null;
          entries.push({
            event: dispatchStatus ?? (reason ? "automation.skipped" : "automation.pending"),
            task: task.id,
            rule: d.rule,
            revision: d.revision,
            at,
            channel: "automation",
            actor: d.proposal.delegate,
            origin: d.proposal.origin,
            run,
            reason: dispatchStatus ? null : reason ?? "pending",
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
        const { task, authorized, currentCfValues, cfById } = await evaluate(repos, d);
        const denyDecision = async () => {
          await appendOutbox(repos, {
            workspaceId: pr.workspaceId, projectId: project, actor,
            eventType: "automation.decide.denied", action: "automation.decide", outcome: "denied",
            targetType: "project", targetId: project, reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        };
        if (!authorized || !task) return denyDecision();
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
            return denyDecision();
          }
        }
        const current = await repos.automation.receipt(pr.workspaceId, run);
        if (current?.decision === decision) return { ok: true as const, data: { decision } };

        const primaryChanged =
          effect.field === "customField"
            ? !areCustomFieldValuesEqual(
                effect.beforeValue ?? null,
                effect.afterValue ?? null,
              )
            : effect.before !== effect.after;
        const compoundCfChanges = effect.effects?.customFieldChanges ?? [];
        const compoundStatusChange = effect.effects?.statusChange;
        const compoundAssigneeChange = effect.effects?.assigneeChange;

        let undoTask = task;
        if (decision === "undo" && effect.effects?.sectionChange !== undefined) {
          const trackedIds = (effect.effects.descendantSectionChanges ?? []).map(
            (dc) => dc.taskId,
          );
          const liveDesc = await collectSameProjectDescendantsInTx(
            repos,
            [task.id],
            pr.id,
          );
          const idsToLock = Array.from(
            new Set([
              task.id,
              ...(effect.effects.sectionDescendantIds ?? []),
              ...trackedIds,
              ...liveDesc.map((ch) => ch.id),
            ]),
          );
          const lockedRows = await repos.tasks.lockByIdsForUpdate(idsToLock);
          const lockedParent = lockedRows.find((r) => r.id === task.id);
          if (lockedParent) {
            undoTask = lockedParent;
          }
        }
        const undoValid =
          decision === "undo"
            ? await canUndoReceiptInTx(
                repos,
                pr,
                undoTask,
                d,
                effect,
                currentCfValues,
                cfById,
              )
            : true;

        if (current?.decision || (decision === "undo" && !undoValid))
          return fail(409, "CONFLICT", "error.conflict");
        if (!(await repos.automation.decide(pr.workspaceId, run, decision)))
          return fail(409, "CONFLICT", "error.conflict");
        if (decision === "undo") {
          const nowIso = deps.clock.now().toISOString();
          let currentTask = undoTask;
          // Revert custom field values (compound + primary) in one atomic map
          const restoreCfPatch: Record<string, CustomFieldValue | null> = {};
          for (const ch of [...compoundCfChanges].reverse()) {
            restoreCfPatch[ch.fieldId] = ch.before;
          }
          if (primaryChanged && effect.field === "customField" && effect.customFieldId) {
            restoreCfPatch[effect.customFieldId] = effect.beforeValue ?? null;
          }
          if (Object.keys(restoreCfPatch).length > 0) {
            const applied = await applyTaskCustomFieldsInTx(repos, {
              workspaceId: pr.workspaceId,
              projectId: project,
              taskId: currentTask.id,
              updatedBy: d.proposal.delegate,
              values: restoreCfPatch,
              enforceAllRequired: false,
              nowIso,
            });
            if (!applied.ok) {
              throw new RollbackWorkResultError(applied.failure);
            }
            const nextTask = await repos.tasks.update(currentTask.id, {
              updatedAt: nowIso,
            });
            if (nextTask) currentTask = nextTask;
            const afterCf: Record<string, CustomFieldValue> = { ...currentCfValues };
            for (const [fid, val] of Object.entries(restoreCfPatch)) {
              if (val === null) delete afterCf[fid];
              else afterCf[fid] = val;
            }
            await appendOutbox(
              repos,
              {
                workspaceId: pr.workspaceId,
                projectId: project,
                eventType: "task.custom_fields.updated",
                action: "task.custom_fields.update",
                outcome: "succeeded",
                actor: {
                  actorType: "user",
                  userId: d.proposal.delegate,
                  channel: "automation",
                  parentRun: run,
                },
                targetType: "task",
                targetId: currentTask.id,
                reasonCode: null,
                payload: {
                  taskId: currentTask.id,
                  projectId: project,
                  taskVersion: currentTask.version,
                  statusId: currentTask.statusId,
                  assigneeId: currentTask.assigneeId,
                  fieldIds: Object.keys(restoreCfPatch),
                  changedFieldIds: Object.keys(restoreCfPatch),
                  beforeCustomFields: currentCfValues,
                  afterCustomFields: afterCf,
                  rule,
                  revision: d.revision,
                  run,
                  origin: d.proposal.origin,
                  compensation: true,
                },
              },
              undefined,
              d,
            );
          }
          if (effect.effects?.completionChange) {
            await change(repos, d, pr, currentTask, "completedAt",
              effect.effects.completionChange.before, run, true);
            const refreshed = await repos.tasks.findById(currentTask.id);
            if (refreshed) currentTask = refreshed;
          }
          const restoreStatusBefore =
            primaryChanged && effect.field === "statusId"
              ? (effect.before as StatusId | null)
              : compoundStatusChange?.before;
          if (restoreStatusBefore !== undefined) {
            await change(
              repos,
              d,
              pr,
              currentTask,
              "statusId",
              restoreStatusBefore,
              run,
              true,
            );
            const refreshed = await repos.tasks.findById(currentTask.id);
            if (refreshed) currentTask = refreshed;
          }
          const restoreAssigneeBefore =
            primaryChanged && effect.field === "assigneeId"
              ? (effect.before as UserId | null)
              : compoundAssigneeChange?.before;
          if (restoreAssigneeBefore !== undefined) {
            await change(
              repos,
              d,
              pr,
              currentTask,
              "assigneeId",
              restoreAssigneeBefore,
              run,
              true,
            );
            const refreshed = await repos.tasks.findById(currentTask.id);
            if (refreshed) currentTask = refreshed;
          }
          const compoundSectionChange = effect.effects?.sectionChange;
          if (compoundSectionChange !== undefined) {
            const updatedSec = await repos.tasks.update(currentTask.id, {
              sectionId: compoundSectionChange.before,
              updatedAt: nowIso,
            });
            if (updatedSec) {
              await appendOutbox(
                repos,
                {
                  workspaceId: pr.workspaceId,
                  projectId: project,
                  eventType: "task.updated",
                  action: "task.update",
                  outcome: "succeeded",
                  actor: {
                    actorType: "user",
                    userId: d.proposal.delegate,
                    channel: "automation",
                    parentRun: run,
                  },
                  targetType: "task",
                  targetId: updatedSec.id,
                  reasonCode: null,
                  payload: {
                    taskId: updatedSec.id,
                    projectId: project,
                    taskVersion: updatedSec.version,
                    before: {
                      statusId: currentTask.statusId,
                      assigneeId: currentTask.assigneeId,
                    },
                    after: {
                      statusId: updatedSec.statusId,
                      assigneeId: updatedSec.assigneeId,
                    },
                    changes: { sectionId: compoundSectionChange.before },
                    rule,
                    revision: d.revision,
                    run,
                    origin: d.proposal.origin,
                    compensation: true,
                  },
                },
                undefined,
                d,
              );
              currentTask = updatedSec;
            }
            for (const dc of effect.effects?.descendantSectionChanges ?? []) {
              const restoredChild = await repos.tasks.update(dc.taskId, {
                sectionId: dc.before,
                updatedAt: nowIso,
              });
              if (restoredChild) {
                await appendOutbox(
                  repos,
                  {
                    workspaceId: pr.workspaceId,
                    projectId: project,
                    eventType: "task.updated",
                    action: "task.update",
                    outcome: "succeeded",
                    actor: {
                      actorType: "user",
                      userId: d.proposal.delegate,
                      channel: "automation",
                      parentRun: run,
                    },
                    targetType: "task",
                    targetId: restoredChild.id,
                    reasonCode: null,
                    payload: {
                      taskId: restoredChild.id,
                      projectId: project,
                      taskVersion: restoredChild.version,
                      before: {
                        statusId: restoredChild.statusId,
                        assigneeId: restoredChild.assigneeId,
                      },
                      after: {
                        statusId: restoredChild.statusId,
                        assigneeId: restoredChild.assigneeId,
                      },
                      changes: { sectionId: dc.before },
                      rule,
                      revision: d.revision,
                      run,
                      origin: d.proposal.origin,
                      compensation: true,
                    },
                  },
                  undefined,
                  d,
                );
              }
            }
          }
        }
        await appendOutbox(repos, {
          workspaceId: pr.workspaceId,
          projectId: project,
          eventType: AUTOMATION_RESULT_EVENT_MAP[decision],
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
