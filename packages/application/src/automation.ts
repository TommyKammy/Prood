import {
  isValidEntityId,
  type ProjectId,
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
    };

export const MAX_COMPOUND_AUTOMATION_ACTIONS = 5;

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
}

export interface SimulatedAutomationAction {
  type:
    | "update_task"
    | "add_comment"
    | "create_subtask"
    | "request_approval"
    | "create_note"
    | "http_request";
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

export interface RuleDefinition {
  when: "task.created" | "status.changed" | "assignee.changed" | "manual";
  from?: string | null;
  to?: string | null;
  ifUnassigned?: boolean;
  apply?: boolean;
  reversible?: boolean;
  action: { field: TaskField; value: string | null | { event: TaskField } };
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
  field: TaskField;
  before: string | null;
  after: string | null;
  version: number;
  status: EffectStatus;
  decision: "keep" | "undo" | null;
  reason: string;
  effects?: AutomationCompoundEffectSummary;
}
export interface AutomationDeliveryStats {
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
  ): Promise<boolean>;
  failLease?(d: Delivery, token: string, reason: string): Promise<boolean>;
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

export function matchesTrigger(
  def: RuleDefinition,
  rule: string,
  eventType: string,
  p: Record<string, unknown>,
) {
  const before = p.before as Record<TaskField, string | null> | undefined;
  const after = p.after as Record<TaskField, string | null> | undefined;

  if (def.when === "manual") {
    if (eventType !== "task.manual" || p.rule !== rule) return false;
  } else if (def.when === "task.created") {
    if (eventType !== "task.created") return false;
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
    !["task.created", "task.updated", "task.started", "task.manual"].includes(e.eventType)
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
      },
    };
    await repos.automation.enqueue(
      d,
      ancestry.includes(r.rule) ? "cycle" : !matches ? "condition" : null,
    );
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

function parseCompoundAction(value: unknown): CompoundAutomationAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const candidate = value as Record<string, unknown>;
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
      "when",
      "from",
      "to",
      "ifUnassigned",
      "action",
      "apply",
      "reversible",
      "extraActions",
      "httpRequest",
    ]) ||
    typeof value.when !== "string" ||
    !["task.created", "status.changed", "assignee.changed", "manual"].includes(value.when) ||
    (value.apply !== undefined && typeof value.apply !== "boolean") ||
    (value.reversible !== undefined && (typeof value.reversible !== "boolean" || !value.apply)) ||
    (value.ifUnassigned !== undefined && typeof value.ifUnassigned !== "boolean") ||
    !onlyKeys(value.action, ["field", "value"]) ||
    typeof value.action.field !== "string" ||
    !["statusId", "assigneeId"].includes(value.action.field)
  )
    return null;
  const action = value.action;
  if (
    action.value !== null &&
    typeof action.value !== "string" &&
    !(onlyKeys(action.value, ["event"]) && action.value.event === action.field)
  )
    return null;
  for (const key of ["from", "to"]) {
    if (!(key in value)) continue;
    if (value.when !== "status.changed" && value.when !== "assignee.changed") return null;
    if (value[key] !== null && typeof value[key] !== "string") return null;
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
  let httpRequest: RuleHttpRequestAction | undefined;
  if (value.httpRequest !== undefined) {
    const parsedHttp = parseHttpRequestAction(value.httpRequest);
    if (!parsedHttp) return null;
    httpRequest = parsedHttp;
  }
  const normalized: RuleDefinition = {
    ...(value as unknown as RuleDefinition),
    ...(extraActions ? { extraActions } : {}),
    ...(httpRequest ? { httpRequest } : {}),
  };
  if (!extraActions) {
    delete normalized.extraActions;
  }
  return normalized;
}
