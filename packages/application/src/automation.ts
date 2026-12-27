import {
  evaluateRule,
  RULE_SCHEMA,
  SEMANTICS_STRICT_1,
  validateRuleDefinition,
  type Condition as DraflowCondition,
  type DecisionTrace,
  type FieldSchema as DraflowFieldSchema,
  type JsonObject,
  type ResolvedRuleDefinition,
} from "@draflow/rules";
import {
  areCustomFieldValuesEqual,
  DEFAULT_WORKSPACE_TIMEZONE,
  evaluateCustomFieldConditionGroup,
  extractConditionFieldRefs,
  formatDateInTimezone,
  isAutomationDueTriggerKind,
  isConditionGroup,
  isCustomFieldTriggerChangeKind,
  isCustomFieldValueEmpty,
  isRelativeDateActionValue,
  isValidEntityId,
  isValidIsoDate,
  isValidIsoTimestamp,
  MAX_AUTOMATION_CASCADE_DEPTH,
  MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH,
  MAX_CUSTOM_FIELD_MULTI_SELECT_VALUES,
  MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH,
  parseCustomFieldConditionGroup,
  type AutomationDueTriggerKind,
  type CustomFieldActionValue,
  type CustomFieldConditionGroup,
  type CustomFieldConditionNode,
  type CustomFieldConditionTraceEntry,
  type CustomFieldId,
  type CustomFieldOptionId,
  type CustomFieldTriggerChangeKind,
  type CustomFieldType,
  type CustomFieldValue,
  type ProjectId,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  Clock,
  IdGenerator,
  OutboxEventRecord,
  TransactionRepositories,
  UnitOfWork,
} from "./index.js";

export type TaskField = "statusId" | "assigneeId";
export type RuleHttpMethod = "GET" | "HEAD" | "POST" | "PUT" | "PATCH" | "DELETE";
export interface RuleHttpRequestAction {
  method: RuleHttpMethod;
  url: string;
  credentialRef?: string;
}

export type CompoundAutomationAction =
  | { type: "set_completion"; completed: boolean }
  | {
      type: "add_comment";
      body: string;
    }
  | {
      type: "create_subtask";
      title: string;
      assigneeId?: UserId | null;
      statusId?: StatusId | null;
    }
  | {
      type: "request_approval";
      approverUserId: UserId;
      note?: string;
    }
  | {
      type: "create_note";
      title: string;
      body: string;
    }
  | {
      type: "set_custom_field";
      fieldId: CustomFieldId;
      value: CustomFieldActionValue;
    }
  | {
      type: "set_status";
      statusId: StatusId | null;
    }
  | {
      type: "set_assignee";
      assigneeId: UserId | null;
    }
  | {
      type: "move_section";
      sectionId: SectionId | null;
    }
  | {
      type: "notify_user";
      recipient: "assignee" | UserId;
      message: string;
    };

export const MAX_COMPOUND_AUTOMATION_ACTIONS = 5;

export interface AutomationCustomFieldChangeSummary {
  fieldId: CustomFieldId;
  before: CustomFieldValue | null;
  after: CustomFieldValue | null;
}

export interface AutomationCompoundEffectSummary {
  commentIds: string[];
  subtaskIds: string[];
  approvalIds: string[];
  noteIds: string[];
  skippedApprovalCount?: number;
  httpDispatched?: boolean;
  httpOk?: boolean | null;
  httpStatus?: number | null;
  httpErrorCode?: string | null;
  customFieldChanges?: AutomationCustomFieldChangeSummary[];
  completionChange?: {
    before: string | null;
    after: string | null;
    nextRecurringTaskId?: TaskPublicId;
  };
  statusChange?: { before: StatusId | null; after: StatusId | null };
  assigneeChange?: { before: UserId | null; after: UserId | null };
  sectionChange?: { before: SectionId | null; after: SectionId | null };
  sectionDescendantIds?: TaskPublicId[];
  descendantSectionChanges?: Array<{
    taskId: TaskPublicId;
    before: SectionId | null;
    afterVersion: number;
  }>;
  notifiedUserIds?: UserId[];
  skippedNotificationCount?: number;
  skippedDuplicateCommentCount?: number;
  referenceDate?: string;
}

export interface SimulatedAutomationAction {
  type:
    | "update_task"
    | "add_comment"
    | "create_subtask"
    | "request_approval"
    | "create_note"
    | "http_request"
    | "set_custom_field"
    | "set_completion"
    | "set_status"
    | "set_assignee"
    | "move_section"
    | "notify_user";
  status: "would_apply" | "unchanged" | "would_skip" | "denied";
  summary: string;
  details?: Record<string, unknown>;
}

export interface AutomationHttpExecutionInput {
  workspaceId: WorkspaceId;
  projectId: ProjectId;
  rule: string;
  revision: number;
  run: string;
  operationKey: string;
  taskId: TaskPublicId;
  delegateUserId: UserId;
  request: RuleHttpRequestAction;
}

export interface AutomationHttpExecutionResult {
  ok: boolean;
  status: number | null;
  errorCode?: string;
}

/**
 * Pure port for controlled external HTTP dispatch during automation execution
 * (Stage 4 PR 23b). Implementations MUST run outside Prood database
 * transactions and MUST NEVER be called during dry-run (`simulateAutomation`).
 */
export interface AutomationHttpExecutorPort {
  execute(
    input: AutomationHttpExecutionInput,
  ): Promise<AutomationHttpExecutionResult>;
}

export type RuleAction =
  | { field: "completed"; value: boolean }
  | { field: TaskField; value: string | null | { event: TaskField } }
  | {
      field: "customField";
      fieldId: CustomFieldId;
      value: CustomFieldActionValue;
    };

export interface RuleDefinition {
  displayName?: string;
  when:
    | "task.created"
    | "task.completed"
    | "task.reopened"
    | "status.changed"
    | "assignee.changed"
    | "custom_field.changed"
    | "due.approaching"
    | "manual";
  from?: string | null;
  to?: string | null;
  triggerFieldId?: CustomFieldId;
  triggerChangeKind?: CustomFieldTriggerChangeKind;
  dueTriggerKind?: AutomationDueTriggerKind;
  conditions?: CustomFieldConditionGroup;
  ifUnassigned?: boolean;
  apply?: boolean;
  reversible?: boolean;
  action: RuleAction;
  extraActions?: CompoundAutomationAction[];
  httpRequest?: RuleHttpRequestAction;
}
export interface Subscription {
  workspaceId?: WorkspaceId;
  project: ProjectId;
  rule: string;
  revision: number;
  actor: UserId;
  delegation: number;
  enabled: boolean;
  definition: RuleDefinition;
  draflowWorkflowId?: string | null;
  draflowRevision?: number | null;
  draflowReviewDigest?: string | null;
  httpGrantCheckedAt?: string | null;
  createdAt?: string;
  updatedAt?: string;
}
export interface Proposal {
  task: TaskPublicId;
  version: number | null;
  fields: Record<TaskField, string | null>;
  origin: UserId | null;
  delegate: UserId;
  delegation: number;
  definition: RuleDefinition;
  ancestry: string[];
  cause: string | null;
  referenceDate?: string;
  customFields?: Record<string, CustomFieldValue>;
  changedFieldIds?: CustomFieldId[];
}
export interface Delivery {
  organization: WorkspaceId;
  project: ProjectId;
  event: string;
  rule: string;
  revision: number;
  proposal: Proposal;
}
export type EffectStatus = "applied" | "skipped" | "denied";
export interface EffectReceipt {
  input: string;
  workspace: string;
  project: string;
  event: string;
  rule: string;
  run: string;
  revision: number;
  task: TaskPublicId;
  field: RuleAction["field"];
  customFieldId?: CustomFieldId;
  beforeValue?: CustomFieldValue | null;
  afterValue?: CustomFieldValue | null;
  before: string | null;
  after: string | null;
  version: number;
  status: EffectStatus;
  decision: "keep" | "undo" | null;
  reason: string;
  effects?: AutomationCompoundEffectSummary;
}
export interface AutomationDeliveryStats {
  /** Seconds since the oldest currently claimable item became eligible; null if none. */
  oldestDueAgeSeconds: number | null;
  /** Unconfirmed deliveries held for operator reconciliation. */
  unknown?: number;
  pending: number;
  leased: number;
  expiredLeases: number;
  confirmed: number;
  failed?: number;
}

export interface AutomationReceiptPurgeResult {
  deletedReceipts: number;
  deletedChecks: number;
  deletedDeliveries: number;
}

export interface AutomationRepository {
  lockOperation(workspace: string, run: string): Promise<void>;
  routed(
    project: ProjectId,
    task?: TaskPublicId,
    rule?: string,
  ): Promise<{ delivery: Delivery; run: string | null; reason: string | null; at: string }[]>;
  members(workspace: WorkspaceId): Promise<{ id: UserId; name: string }[]>;
  events(
    project: ProjectId,
    task?: TaskPublicId,
    rule?: string,
    sampleType?: "task.created" | "task.updated",
  ): Promise<OutboxEventRecord[]>;
  aggregateTransition(
    project: ProjectId,
    task: TaskPublicId,
    version: number,
  ): Promise<Record<string, unknown> | null>;
  operationRun(event: string, rule: string): Promise<string | null>;
  receipt(workspace: string, run: string): Promise<EffectReceipt | null>;
  record(effect: EffectReceipt, createdAt?: string): Promise<void>;
  updateEffects?(
    workspace: string,
    run: string,
    effects: AutomationCompoundEffectSummary,
  ): Promise<void>;
  decide(workspace: string, run: string, decision: "keep" | "undo"): Promise<boolean>;
  confirmed(workspace: string, event: string, rule: string): Promise<string | null>;

  rules(project: ProjectId): Promise<Subscription[]>;
  save(rule: Subscription, expected: number): Promise<boolean>;
  enqueue(d: Delivery, reason: string | null, createdAt?: string): Promise<void>;
  claim(
    workspace: WorkspaceId,
    token: string,
    now: string,
    expires: string,
  ): Promise<Delivery | null>;
  confirm(d: Delivery, token: string, run: string, now: string): Promise<boolean>;
  intent(workspace: WorkspaceId, event: string, rule: string): Promise<Delivery | null>;
  firstCheck(d: Delivery, run: string, status: string): Promise<boolean>;
  lookup(workspace: WorkspaceId, run: string): Promise<Delivery | null>;
  claimAny?(token: string, now: string, expires: string): Promise<Delivery | null>;
  releaseLease?(
    d: Delivery,
    token: string,
    nextAttemptAt?: string | null,
    uncertain?: boolean,
    now?: string,
  ): Promise<boolean>;
  failLease?(d: Delivery, token: string, reason: string, now?: string): Promise<boolean>;
  getDeliveryStats?(nowIso: string): Promise<AutomationDeliveryStats>;
  purgeUnconfirmedBefore?(
    beforeIso: string,
    limit?: number,
    nowIso?: string,
  ): Promise<number>;
  purgeReceiptsBefore?(
    beforeIso: string,
    limit?: number,
  ): Promise<AutomationReceiptPurgeResult>;
}

export function extractRuleCustomFieldRefs(def: RuleDefinition): {
  fieldIds: CustomFieldId[];
  optionRefs: Array<{ fieldId: CustomFieldId; optionId: CustomFieldOptionId }>;
} {
  const fieldIdSet = new Set<CustomFieldId>();
  const optionRefMap = new Map<
    string,
    { fieldId: CustomFieldId; optionId: CustomFieldOptionId }
  >();
  const addOptionRef = (fieldId: CustomFieldId, value: CustomFieldActionValue) => {
    if (typeof value === "string" && isValidEntityId("cfo", value)) {
      optionRefMap.set(`${fieldId}:${value}`, {
        fieldId,
        optionId: value as CustomFieldOptionId,
      });
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (typeof item === "string" && isValidEntityId("cfo", item)) {
          optionRefMap.set(`${fieldId}:${item}`, {
            fieldId,
            optionId: item as CustomFieldOptionId,
          });
        }
      }
    }
  };

  if (def.when === "custom_field.changed" && def.triggerFieldId) {
    fieldIdSet.add(def.triggerFieldId);
  }
  const condRefs = extractConditionFieldRefs(def.conditions);
  for (const id of condRefs.fieldIds) fieldIdSet.add(id);
  for (const ref of condRefs.optionRefs) {
    optionRefMap.set(`${ref.fieldId}:${ref.optionId}`, ref);
  }
  if (def.action.field === "customField") {
    fieldIdSet.add(def.action.fieldId);
    addOptionRef(def.action.fieldId, def.action.value);
  }
  for (const extra of def.extraActions ?? []) {
    if (extra.type === "set_custom_field") {
      fieldIdSet.add(extra.fieldId);
      addOptionRef(extra.fieldId, extra.value);
    }
  }
  return {
    fieldIds: Array.from(fieldIdSet),
    optionRefs: Array.from(optionRefMap.values()),
  };
}

/**
 * Evaluates nested custom-field conditions by computing deterministic per-clause
 * facts at `referenceDate` and passing the AND/OR boolean tree to `@draflow/rules`
 * (`semanticsVersion: "strict/1"`).
 */
export function evaluateRuleConditionsWithDraflow(input: {
  group: CustomFieldConditionGroup;
  values: Readonly<Record<string, CustomFieldValue | null | undefined>>;
  fieldsById: ReadonlyMap<
    CustomFieldId,
    { fieldType: CustomFieldType; name?: string }
  >;
  referenceDate: string;
}): {
  matched: boolean;
  brokenReference: boolean;
  trace: CustomFieldConditionTraceEntry[];
  draflowTrace?: DecisionTrace;
} {
  const leafResult = evaluateCustomFieldConditionGroup(input);
  if (leafResult.brokenReference) {
    return {
      matched: false,
      brokenReference: true,
      trace: leafResult.trace,
    };
  }

  let seq = 0;
  const schemaFields: Record<string, DraflowFieldSchema> = {};
  const facts: JsonObject = {};

  function toDraflowCondition(node: CustomFieldConditionNode): DraflowCondition {
    if (isConditionGroup(node)) {
      const children = node.conditions.map(toDraflowCondition);
      return node.combinator === "and" ? { all: children } : { any: children };
    }
    seq += 1;
    const entry = leafResult.trace[seq - 1];
    const clauseId = entry?.clauseId ?? `c_${seq}`;
    schemaFields[clauseId] = {
      type: "boolean",
      required: true,
      nullable: false,
    };
    facts[clauseId] = entry?.matched === true;
    return { field: clauseId, op: "eq", value: true };
  }

  const resolved: ResolvedRuleDefinition = {
    definition: {
      schema: RULE_SCHEMA,
      schemaVersion: 1,
      id: "prood.cf-conditions",
      revision: 1,
      semanticsVersion: SEMANTICS_STRICT_1,
      inputSchema: {
        id: "prood.cf-facts",
        revision: 1,
        fields: schemaFields,
      },
      when: toDraflowCondition(input.group),
    },
    contentDigest: "sha256:prood-cf-conditions",
    dependencies: [],
  };

  const validation = validateRuleDefinition(resolved);
  if (!validation.ok) {
    return {
      matched: false,
      brokenReference: false,
      trace: leafResult.trace,
    };
  }

  const evaluated = evaluateRule(resolved, facts, { trace: "conditions" });
  if (evaluated.status === "invalid") {
    return {
      matched: false,
      brokenReference: false,
      trace: leafResult.trace,
    };
  }
  return {
    matched: evaluated.status === "matched",
    brokenReference: false,
    trace: leafResult.trace,
    ...(evaluated.trace ? { draflowTrace: evaluated.trace } : {}),
  };
}

export async function resolveWorkspaceReferenceDate(
  repos: TransactionRepositories,
  workspaceId: WorkspaceId,
  occurredAtIso: string,
  pinned?: unknown,
): Promise<string> {
  if (typeof pinned === "string" && isValidIsoDate(pinned)) {
    return pinned;
  }
  const settings = await repos.workspaceSettings.findByWorkspaceId(workspaceId);
  const tz = settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE;
  const dt = new Date(occurredAtIso);
  return formatDateInTimezone(Number.isNaN(dt.getTime()) ? new Date() : dt, tz);
}

export function matchesTrigger(
  def: RuleDefinition,
  rule: string,
  eventType: string,
  p: Record<string, unknown>,
) {
  if (p.compensation === true) return false;
  type Snapshot = Record<TaskField, string | null> & { completedAt?: unknown };
  const before = p.before as Snapshot | undefined;
  const after = p.after as Snapshot | undefined;

  if (def.when === "manual") {
    if (eventType !== "task.manual" || p.rule !== rule) return false;
  } else if (def.when === "task.created") {
    if (eventType !== "task.created") return false;
  } else if (def.when === "task.completed" || def.when === "task.reopened") {
    if (eventType !== "task.updated" && eventType !== "task.started") return false;
    // Older events and unrelated edits may omit both snapshots. Only a
    // transition, never an initial value or timestamp correction, qualifies.
    const [open, done] = def.when === "task.completed" ? [before, after] : [after, before];
    if (open?.completedAt !== null || typeof done?.completedAt !== "string" ||
        !isValidIsoTimestamp(done.completedAt)) return false;
  } else if (def.when === "due.approaching") {
    const map: Record<string, AutomationDueTriggerKind | undefined> = {
      "task.due.before_1h": "due_before_1h",
      "task.due.today": "due_today",
      "task.due.overdue": "due_overdue",
    };
    const actualKind = map[eventType];
    if (!actualKind) return false;
    if (def.dueTriggerKind && def.dueTriggerKind !== actualKind) return false;
  } else if (def.when === "custom_field.changed") {
    if (!def.triggerFieldId) return false;
    if (eventType !== "task.custom_fields.updated" && eventType !== "task.updated") {
      return false;
    }
    const changedFieldIds = Array.isArray(p.changedFieldIds)
      ? (p.changedFieldIds as unknown[])
      : [];
    if (!changedFieldIds.includes(def.triggerFieldId)) return false;
    const beforeMap = (p.beforeCustomFields ?? undefined) as
      | Record<string, CustomFieldValue | null | undefined>
      | undefined;
    const afterMap = (p.afterCustomFields ?? undefined) as
      | Record<string, CustomFieldValue | null | undefined>
      | undefined;
    if (beforeMap && afterMap) {
      const beforeVal = beforeMap[def.triggerFieldId] ?? null;
      const afterVal = afterMap[def.triggerFieldId] ?? null;
      // Same-value re-save MUST NEVER trigger custom_field.changed.
      if (areCustomFieldValuesEqual(beforeVal, afterVal)) return false;
      const kind = def.triggerChangeKind ?? "any";
      if (kind === "set" && isCustomFieldValueEmpty(afterVal)) return false;
      if (
        kind === "cleared" &&
        (isCustomFieldValueEmpty(beforeVal) || !isCustomFieldValueEmpty(afterVal))
      ) {
        return false;
      }
    }
  } else {
    if ((eventType !== "task.updated" && eventType !== "task.started") || !before || !after)
      return false;
    const field = def.when === "status.changed" ? "statusId" : "assigneeId";
    if (
      before[field] === after[field] ||
      (def.from !== undefined && def.from !== before[field]) ||
      (def.to !== undefined && def.to !== after[field])
    )
      return false;
  }
  if (def.ifUnassigned && (after ? after.assigneeId : p.assigneeId) !== null) return false;
  return true;
}
export async function routeTaskEvent(
  repos: TransactionRepositories,
  e: OutboxEventRecord,
  manualSubscription?: Subscription,
  parentDelivery?: Delivery,
) {
  if (
    !e.projectId ||
    !e.workspaceId ||
    !e.targetId ||
    e.outcome !== "succeeded" ||
    ![
      "task.created",
      "task.updated",
      "task.started",
      "task.manual",
      "task.custom_fields.updated",
      "task.due.before_1h",
      "task.due.today",
      "task.due.overdue",
    ].includes(e.eventType)
  )
    return;
  const p = e.payload;
  // Undo compensation updates must never trigger cascading automation rules.
  if (p.compensation === true) return;
  const before = p.before as Record<TaskField, string | null> | undefined;
  const after = p.after as Record<TaskField, string | null> | undefined;
  // Only committed automation runs may extend a causal chain. Ordinary Web/MCP events start fresh.
  let ancestry: string[] = [];
  let cause: string | null = null;
  let origin = e.actorUserId;
  if (e.channel === "automation") {
    if (typeof p.parentRun !== "string") throw Error("Missing automation parent");
    const parent =
      parentDelivery ?? (await repos.automation.lookup(e.workspaceId, p.parentRun));
    if (
      !parent ||
      parent.organization !== e.workspaceId ||
      parent.project !== e.projectId ||
      parent.proposal.delegate !== e.actorUserId
    )
      throw Error("Unknown automation parent");
    ancestry = parent.proposal.ancestry;
    cause = p.parentRun;
    origin = parent.proposal.origin;
  }
  // A manual start has already selected a revision. A second read under READ COMMITTED
  // could silently drop it or route it to a revision published in between.
  const subscriptions = manualSubscription
    ? [manualSubscription]
    : await repos.automation.rules(e.projectId);

  const needsCustomFieldContext = subscriptions.some(
    (r) =>
      r.enabled &&
      r.project === e.projectId &&
      (r.definition.when === "custom_field.changed" ||
        r.definition.conditions !== undefined ||
        r.definition.action.field === "customField" ||
        Boolean(
          r.definition.extraActions?.some((a) => a.type === "set_custom_field"),
        )),
  );

  let referenceDate: string | undefined;
  let activeFieldsById: Map<
    CustomFieldId,
    { fieldType: CustomFieldType; name?: string }
  > | null = null;
  let customFieldValues: Record<string, CustomFieldValue> | undefined;

  if (needsCustomFieldContext) {
    referenceDate = await resolveWorkspaceReferenceDate(
      repos,
      e.workspaceId,
      e.occurredAt,
      p.referenceDate,
    );
    const defs = await repos.customFields.listDefinitionsByProject(e.projectId, {
      includeDeleted: false,
    });
    activeFieldsById = new Map(
      defs.map((d) => [d.id, { fieldType: d.fieldType, name: d.name }]),
    );
    if (p.afterCustomFields && typeof p.afterCustomFields === "object") {
      customFieldValues = { ...(p.afterCustomFields as Record<string, CustomFieldValue>) };
    } else {
      const rows = await repos.customFields.listValuesByTaskIds([
        e.targetId as TaskPublicId,
      ]);
      const hydrated: Record<string, CustomFieldValue> = {};
      for (const row of rows) {
        if (row.projectId !== e.projectId) continue;
        if (row.textValue !== null) hydrated[row.fieldId] = row.textValue;
        else if (row.numberValue !== null) hydrated[row.fieldId] = row.numberValue;
        else if (row.dateValue !== null) hydrated[row.fieldId] = row.dateValue;
        else if (row.userValue !== null) hydrated[row.fieldId] = row.userValue;
        else if (row.boolValue !== null) hydrated[row.fieldId] = row.boolValue;
        else if (row.optionId !== null) hydrated[row.fieldId] = row.optionId;
        else if (row.multiOptionIds !== null && row.multiOptionIds.length > 0) {
          hydrated[row.fieldId] = row.multiOptionIds;
        }
      }
      customFieldValues = hydrated;
    }
  }

  for (const r of subscriptions) {
    if (!r.enabled || r.project !== e.projectId) continue;
    const def = r.definition;
    const matches = matchesTrigger(def, r.rule, e.eventType, p);
    if (
      !matches &&
      (!def.apply ||
        !def.ifUnassigned ||
        !matchesTrigger({ ...def, ifUnassigned: false }, r.rule, e.eventType, p))
    )
      continue;

    let reason: string | null = null;
    if (ancestry.includes(r.rule)) {
      reason = "cycle";
    } else if (ancestry.length >= MAX_AUTOMATION_CASCADE_DEPTH) {
      reason = "cycle_depth_exceeded";
    } else if (!matches) {
      reason = "condition";
    } else if (
      def.when === "custom_field.changed" &&
      def.triggerFieldId &&
      activeFieldsById &&
      !activeFieldsById.has(def.triggerFieldId)
    ) {
      reason = "broken_field_reference";
    } else if (def.conditions && activeFieldsById && referenceDate) {
      const condResult = evaluateRuleConditionsWithDraflow({
        group: def.conditions,
        values: customFieldValues ?? {},
        fieldsById: activeFieldsById,
        referenceDate,
      });
      if (condResult.brokenReference) {
        reason = "broken_field_reference";
      } else if (!condResult.matched) {
        reason = "condition";
      }
    }

    const d: Delivery = {
      organization: e.workspaceId,
      project: e.projectId,
      event: e.eventId,
      rule: r.rule,
      revision: r.revision,
      proposal: {
        task: e.targetId as TaskPublicId,
        version:
          typeof p.taskVersion === "number" && Number.isSafeInteger(p.taskVersion)
            ? p.taskVersion
            : null,
        origin,
        fields: {
          statusId: after ? after.statusId : ((p.statusId as string) ?? null),
          assigneeId: after ? after.assigneeId : ((p.assigneeId as string) ?? null),
        },
        delegate: r.actor,
        delegation: r.delegation,
        definition: def,
        ancestry: [...ancestry, r.rule],
        cause,
        ...(referenceDate ? { referenceDate } : {}),
        ...(customFieldValues ? { customFields: customFieldValues } : {}),
        ...(Array.isArray(p.changedFieldIds)
          ? { changedFieldIds: p.changedFieldIds as CustomFieldId[] }
          : {}),
      },
    };
    await repos.automation.enqueue(d, reason);
  }
}

// A unit of work ends before the transport call. A stale lease cannot acknowledge a new owner's receipt.
export async function deliverNext(
  deps: { uow: UnitOfWork; clock: Clock; idGenerator: IdGenerator },
  workspace: WorkspaceId,
  accept: (delivery: Delivery) => Promise<string> | string,
  leaseMs = 30000,
) {
  if (!Number.isSafeInteger(leaseMs) || leaseMs <= 0) throw Error("Invalid delivery lease");
  const token = deps.idGenerator.next("out");
  const now = deps.clock.now();
  const delivery = await deps.uow.run((r) =>
    r.automation.claim(workspace, token, now.toISOString(), new Date(+now + leaseMs).toISOString()),
  );
  if (!delivery) return false;
  const run = await accept(delivery);
  if (!run) throw Error("Missing durable receipt");
  return deps.uow.run((r) =>
    r.automation.confirm(delivery, token, run, deps.clock.now().toISOString()),
  );
}

function onlyKeys(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return (
    !!value &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.keys(value).every((k) => allowed.includes(k))
  );
}
const ALLOWED_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

function parseHttpRequestAction(value: unknown): RuleHttpRequestAction | null {
  if (!onlyKeys(value, ["method", "url", "credentialRef"])) {
    return null;
  }
  if (typeof value.method !== "string" || !ALLOWED_HTTP_METHODS.has(value.method)) {
    return null;
  }
  if (typeof value.url !== "string") {
    return null;
  }
  const trimmedUrl = value.url.trim();
  if (!trimmedUrl || trimmedUrl.length > 2048 || trimmedUrl.startsWith("=")) {
    return null;
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(trimmedUrl);
  } catch {
    return null;
  }
  if (
    (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") ||
    parsedUrl.username ||
    parsedUrl.password
  ) {
    return null;
  }
  if (value.credentialRef !== undefined) {
    if (
      typeof value.credentialRef !== "string" ||
      !/^[A-Za-z0-9._:-]{1,128}$/.test(value.credentialRef)
    ) {
      return null;
    }
  }
  return {
    method: value.method as RuleHttpMethod,
    url: trimmedUrl,
    ...(value.credentialRef !== undefined
      ? { credentialRef: value.credentialRef }
      : {}),
  };
}

function parseCustomFieldActionValue(
  raw: unknown,
): { ok: true; value: CustomFieldActionValue } | { ok: false } {
  if (raw === null) return { ok: true, value: null };
  if (isRelativeDateActionValue(raw)) {
    return { ok: true, value: { relativeDays: raw.relativeDays } };
  }
  if (typeof raw === "boolean") return { ok: true, value: raw };
  if (typeof raw === "number") {
    if (!Number.isFinite(raw)) return { ok: false };
    return { ok: true, value: Object.is(raw, -0) ? 0 : raw };
  }
  if (typeof raw === "string") {
    if (raw.length > MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH) return { ok: false };
    return { ok: true, value: raw };
  }
  if (Array.isArray(raw)) {
    if (raw.length > MAX_CUSTOM_FIELD_MULTI_SELECT_VALUES) return { ok: false };
    if (!raw.every((item) => typeof item === "string" && isValidEntityId("cfo", item))) {
      return { ok: false };
    }
    return { ok: true, value: Array.from(new Set(raw as string[])) };
  }
  return { ok: false };
}

function parseCompoundAction(value: unknown): CompoundAutomationAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
  if (candidate.type === "set_custom_field") {
    if (
      !onlyKeys(candidate, ["type", "fieldId", "value"]) ||
      typeof candidate.fieldId !== "string" ||
      !isValidEntityId("cfd", candidate.fieldId) ||
      !("value" in candidate)
    ) {
      return null;
    }
    const parsedVal = parseCustomFieldActionValue(candidate.value);
    if (!parsedVal.ok) return null;
    return {
      type: "set_custom_field",
      fieldId: candidate.fieldId as CustomFieldId,
      value: parsedVal.value,
    };
  }
  if (candidate.type === "set_completion") {
    return onlyKeys(candidate, ["type", "completed"]) && typeof candidate.completed === "boolean"
      ? { type: "set_completion", completed: candidate.completed }
      : null;
  }
  if (candidate.type === "set_status") {
    if (
      !onlyKeys(candidate, ["type", "statusId"]) ||
      (candidate.statusId !== null &&
        (typeof candidate.statusId !== "string" ||
          !isValidEntityId("sts", candidate.statusId)))
    ) {
      return null;
    }
    return {
      type: "set_status",
      statusId: candidate.statusId as StatusId | null,
    };
  }
  if (candidate.type === "set_assignee") {
    if (
      !onlyKeys(candidate, ["type", "assigneeId"]) ||
      (candidate.assigneeId !== null &&
        (typeof candidate.assigneeId !== "string" ||
          !isValidEntityId("usr", candidate.assigneeId)))
    ) {
      return null;
    }
    return {
      type: "set_assignee",
      assigneeId: candidate.assigneeId as UserId | null,
    };
  }
  if (candidate.type === "move_section") {
    if (
      !onlyKeys(candidate, ["type", "sectionId"]) ||
      (candidate.sectionId !== null &&
        (typeof candidate.sectionId !== "string" ||
          !isValidEntityId("sec", candidate.sectionId)))
    ) {
      return null;
    }
    return {
      type: "move_section",
      sectionId: candidate.sectionId as SectionId | null,
    };
  }
  if (candidate.type === "notify_user") {
    if (
      !onlyKeys(candidate, ["type", "recipient", "message"]) ||
      typeof candidate.recipient !== "string" ||
      (candidate.recipient !== "assignee" &&
        !isValidEntityId("usr", candidate.recipient)) ||
      typeof candidate.message !== "string"
    ) {
      return null;
    }
    const message = candidate.message.trim();
    if (!message || message.length > 500) {
      return null;
    }
    return {
      type: "notify_user",
      recipient: candidate.recipient as "assignee" | UserId,
      message,
    };
  }
  if (candidate.type === "add_comment") {
    if (!onlyKeys(candidate, ["type", "body"]) || typeof candidate.body !== "string") {
      return null;
    }
    const body = candidate.body.trim();
    if (!body || body.length > 4000) {
      return null;
    }
    return { type: "add_comment", body };
  }
  if (candidate.type === "create_subtask") {
    if (
      !onlyKeys(candidate, ["type", "title", "assigneeId", "statusId"]) ||
      typeof candidate.title !== "string"
    ) {
      return null;
    }
    const title = candidate.title.trim();
    if (!title || title.length > 240) {
      return null;
    }
    let assigneeId: UserId | null | undefined;
    if (candidate.assigneeId !== undefined) {
      if (
        candidate.assigneeId !== null &&
        (typeof candidate.assigneeId !== "string" ||
          !isValidEntityId("usr", candidate.assigneeId))
      ) {
        return null;
      }
      assigneeId = candidate.assigneeId as UserId | null;
    }
    let statusId: StatusId | null | undefined;
    if (candidate.statusId !== undefined) {
      if (
        candidate.statusId !== null &&
        (typeof candidate.statusId !== "string" ||
          !isValidEntityId("sts", candidate.statusId))
      ) {
        return null;
      }
      statusId = candidate.statusId as StatusId | null;
    }
    return {
      type: "create_subtask",
      title,
      ...(assigneeId !== undefined ? { assigneeId } : {}),
      ...(statusId !== undefined ? { statusId } : {}),
    };
  }
  if (candidate.type === "request_approval") {
    if (
      !onlyKeys(candidate, ["type", "approverUserId", "note"]) ||
      typeof candidate.approverUserId !== "string" ||
      !isValidEntityId("usr", candidate.approverUserId)
    ) {
      return null;
    }
    let note: string | undefined;
    if (candidate.note !== undefined) {
      if (typeof candidate.note !== "string") {
        return null;
      }
      const trimmedNote = candidate.note.trim();
      if (trimmedNote.length > 500) {
        return null;
      }
      note = trimmedNote;
    }
    return {
      type: "request_approval",
      approverUserId: candidate.approverUserId as UserId,
      ...(note !== undefined ? { note } : {}),
    };
  }
  if (candidate.type === "create_note") {
    if (
      !onlyKeys(candidate, ["type", "title", "body"]) ||
      typeof candidate.title !== "string" ||
      typeof candidate.body !== "string"
    ) {
      return null;
    }
    const title = candidate.title.trim();
    const body = candidate.body.trim();
    if (!title || title.length > 200 || !body || body.length > 16000) {
      return null;
    }
    return { type: "create_note", title, body };
  }
  return null;
}

// Closed vocabulary shared by preview, publication and import. No executable graph is accepted.
export function parseRule(value: unknown): RuleDefinition | null {
  if (
    !onlyKeys(value, [
      "displayName",
      "when",
      "from",
      "to",
      "triggerFieldId",
      "triggerChangeKind",
      "dueTriggerKind",
      "conditions",
      "ifUnassigned",
      "action",
      "apply",
      "reversible",
      "extraActions",
      "httpRequest",
    ]) ||
    typeof value.when !== "string" ||
    ![
      "task.created",
      "task.completed",
      "task.reopened",
      "status.changed",
      "assignee.changed",
      "custom_field.changed",
      "due.approaching",
      "manual",
    ].includes(value.when) ||
    (value.apply !== undefined && typeof value.apply !== "boolean") ||
    (value.reversible !== undefined && (typeof value.reversible !== "boolean" || !value.apply)) ||
    (value.ifUnassigned !== undefined && typeof value.ifUnassigned !== "boolean")
  )
    return null;

  let displayName: string | undefined;
  if (value.displayName !== undefined) {
    if (typeof value.displayName !== "string") return null;
    const trimmedName = value.displayName.trim();
    if (
      !trimmedName ||
      trimmedName.length > MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH ||
      /[\u0000-\u001f\u007f]/.test(trimmedName)
    ) {
      return null;
    }
    displayName = trimmedName;
  }

  let parsedAction: RuleAction | null = null;
  if (
    onlyKeys(value.action, ["field", "value"]) &&
    typeof value.action.field === "string" &&
    ["statusId", "assigneeId"].includes(value.action.field)
  ) {
    const field = value.action.field as TaskField;
    const rawVal = value.action.value;
    if (
      rawVal === null ||
      typeof rawVal === "string" ||
      (onlyKeys(rawVal, ["event"]) && rawVal.event === field)
    ) {
      parsedAction = {
        field,
        value: rawVal as string | null | { event: TaskField },
      };
    }
  } else if (
    onlyKeys(value.action, ["field", "value"]) &&
    value.action.field === "completed" &&
    typeof value.action.value === "boolean"
  ) {
    parsedAction = { field: "completed", value: value.action.value };
  } else if (
    onlyKeys(value.action, ["field", "fieldId", "value"]) &&
    value.action.field === "customField" &&
    typeof value.action.fieldId === "string" &&
    isValidEntityId("cfd", value.action.fieldId) &&
    "value" in value.action
  ) {
    const parsedVal = parseCustomFieldActionValue(value.action.value);
    if (parsedVal.ok) {
      parsedAction = {
        field: "customField",
        fieldId: value.action.fieldId as CustomFieldId,
        value: parsedVal.value,
      };
    }
  }
  if (!parsedAction) return null;

  for (const key of ["from", "to"]) {
    if (!(key in value)) continue;
    if (value.when !== "status.changed" && value.when !== "assignee.changed") return null;
    if (value[key] !== null && typeof value[key] !== "string") return null;
  }

  let triggerFieldId: CustomFieldId | undefined;
  let triggerChangeKind: CustomFieldTriggerChangeKind | undefined;
  if (value.when === "custom_field.changed") {
    if (
      typeof value.triggerFieldId !== "string" ||
      !isValidEntityId("cfd", value.triggerFieldId)
    ) {
      return null;
    }
    triggerFieldId = value.triggerFieldId as CustomFieldId;
    if (value.triggerChangeKind !== undefined) {
      if (!isCustomFieldTriggerChangeKind(value.triggerChangeKind)) return null;
      triggerChangeKind = value.triggerChangeKind;
    }
  } else if ("triggerFieldId" in value || "triggerChangeKind" in value) {
    return null;
  }

  let dueTriggerKind: AutomationDueTriggerKind | undefined;
  if (value.when === "due.approaching") {
    if (value.dueTriggerKind !== undefined) {
      if (!isAutomationDueTriggerKind(value.dueTriggerKind)) return null;
      dueTriggerKind = value.dueTriggerKind;
    }
  } else if ("dueTriggerKind" in value) {
    return null;
  }

  let conditions: CustomFieldConditionGroup | undefined;
  if (value.conditions !== undefined) {
    const parsedCond = parseCustomFieldConditionGroup(value.conditions);
    if (!parsedCond) return null;
    conditions = parsedCond;
  }

  let extraActions: CompoundAutomationAction[] | undefined;
  if (value.extraActions !== undefined) {
    if (
      !Array.isArray(value.extraActions) ||
      value.extraActions.length > MAX_COMPOUND_AUTOMATION_ACTIONS
    ) {
      return null;
    }
    const parsedExtras: CompoundAutomationAction[] = [];
    for (const item of value.extraActions) {
      const parsedItem = parseCompoundAction(item);
      if (!parsedItem) return null;
      parsedExtras.push(parsedItem);
    }
    if (parsedExtras.length > 0) {
      extraActions = parsedExtras;
    }
  }
  const completionWrites = Number(parsedAction.field === "completed") +
    (extraActions?.filter(action => action.type === "set_completion").length ?? 0);
  // Do not both request approval and change completion in the same operation.
  if (completionWrites > 1 ||
      (completionWrites && extraActions?.some(action => action.type === "request_approval"))) return null;
  let httpRequest: RuleHttpRequestAction | undefined;
  if (value.httpRequest !== undefined) {
    const parsedHttp = parseHttpRequestAction(value.httpRequest);
    if (!parsedHttp) return null;
    httpRequest = parsedHttp;
  }
  const normalized: RuleDefinition = {
    ...(value as unknown as RuleDefinition),
    ...(displayName !== undefined ? { displayName } : {}),
    action: parsedAction,
    ...(triggerFieldId !== undefined ? { triggerFieldId } : {}),
    ...(triggerChangeKind !== undefined ? { triggerChangeKind } : {}),
    ...(dueTriggerKind !== undefined ? { dueTriggerKind } : {}),
    ...(conditions !== undefined ? { conditions } : {}),
    ...(extraActions ? { extraActions } : {}),
    ...(httpRequest ? { httpRequest } : {}),
  };
  if (displayName === undefined) {
    delete normalized.displayName;
  }
  if (!extraActions) {
    delete normalized.extraActions;
  }
  if (!conditions) {
    delete normalized.conditions;
  }
  return normalized;
}
