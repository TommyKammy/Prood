import type { CustomFieldDefinitionDto } from "@prood/contracts";
import {
  analyzeAutomationRuleConflicts,
  AUTOMATION_RULE_TEMPLATES,
  deriveAutomationRuleSlug,
  getAllowedOperatorsForFieldType,
  inspectDraflowRuleCapabilities,
  isRelativeDateActionValue,
  MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH,
  MAX_CUSTOM_FIELD_CONDITION_CLAUSES,
  MAX_CUSTOM_FIELD_CONDITION_DEPTH,
  resolveAutomationTemplate,
  usesCompletionAutomation,
  type AutomationConflictWarning,
  type AutomationDueTriggerKind,
  type AutomationRuleSummaryForAnalysis,
  type CustomFieldActionValue,
  type CustomFieldConditionClause,
  type CustomFieldConditionCombinator,
  type CustomFieldConditionGroup,
  type CustomFieldConditionNode,
  type CustomFieldConditionOperator,
  type CustomFieldConditionTraceEntry,
  type CustomFieldId,
  type CustomFieldOptionId,
  type CustomFieldTriggerChangeKind,
  type CustomFieldType,
  type CustomFieldValue,
  type DraflowRuleCapabilities,
  type SectionId,
  type StatusId,
  type UserId,
} from "@prood/domain";

export type AutomationTranslate = (
  key: string,
  params?: Record<string, string | number>,
) => string;

export interface AutomationStudioViewOptions {
  locale?: string;
  projectId: string;
  workspaceId?: string;
  aiRuleDraftEnabled?: boolean;
  currentUserId: string | null;
  t: AutomationTranslate;
}

export interface AutomationStudioViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
  setAiRuleDraftEnabled(enabled: boolean): void;
}

export type AutomationTaskField = "statusId" | "assigneeId";
export type AutomationActionField = AutomationTaskField | "customField" | "completed";
export type AutomationHttpMethod =
  | "GET"
  | "HEAD"
  | "POST"
  | "PUT"
  | "PATCH"
  | "DELETE";

export type AutomationCompoundActionDraft =
  | { type: "add_comment"; body: string }
  | {
      type: "create_subtask";
      title: string;
      assigneeId: string | null;
      statusId: string | null;
    }
  | { type: "request_approval"; approverUserId: string; note: string }
  | { type: "create_note"; title: string; body: string }
  | {
      type: "set_custom_field";
      fieldId: string;
      value: CustomFieldActionValue;
      dateMode: "fixed" | "relative" | "clear";
    }
  | { type: "set_completion"; completed: boolean }
  | { type: "set_status"; statusId: string | null }
  | { type: "set_assignee"; assigneeId: string | null }
  | { type: "move_section"; sectionId: string | null }
  | { type: "notify_user"; recipient: string; message: string };

export interface AutomationHttpRequestDraft {
  method: AutomationHttpMethod;
  url: string;
  credentialRef?: string;
}

export interface AutomationRuleDefinitionDto {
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
  triggerFieldId?: string;
  triggerChangeKind?: CustomFieldTriggerChangeKind;
  dueTriggerKind?: AutomationDueTriggerKind;
  conditions?: CustomFieldConditionGroup;
  ifUnassigned?: boolean;
  apply?: boolean;
  reversible?: boolean;
  action:
    | { field: "completed"; value: boolean }
    | {
        field: AutomationTaskField;
        value: string | null | { event: AutomationTaskField };
      }
    | {
        field: "customField";
        fieldId: string;
        value: CustomFieldActionValue;
      };
  extraActions?: Array<
    | { type: "add_comment"; body: string }
    | {
        type: "create_subtask";
        title: string;
        assigneeId?: string | null;
        statusId?: string | null;
      }
    | { type: "request_approval"; approverUserId: string; note?: string }
    | { type: "create_note"; title: string; body: string }
    | { type: "set_custom_field"; fieldId: string; value: CustomFieldActionValue }
    | { type: "set_completion"; completed: boolean }
    | { type: "set_status"; statusId: string | null }
    | { type: "set_assignee"; assigneeId: string | null }
    | { type: "move_section"; sectionId: string | null }
    | { type: "notify_user"; recipient: string; message: string }
  >;
  httpRequest?: AutomationHttpRequestDraft;
}

interface AutomationRuleListItem {
  rule: string;
  revision: number;
  enabled: boolean;
  definition?: AutomationRuleDefinitionDto;
  draflowWorkflowId?: string | null;
  draflowRevision?: number | null;
  httpGrantCheckedAt?: string | null;
}

interface AutomationScheduleSummary {
  id: string;
  name: string;
  kind: string;
  enabled: boolean;
  version?: number;
  cronExpr: string | null;
  nextRunAt: string | null;
  lastRunAt: string | null;
  triggerKinds?: string[];
}

interface AutomationOptionsPayload {
  project: string;
  workspaceId: string;
  workspaceTimezone?: string;
  manage: boolean;
  draflowConnected: boolean;
  operatorConsole?: string;
  members: Array<{ id: string; name: string }>;
  statuses: Array<{ id: string; name: string }>;
  sections?: Array<{ id: string; name: string }>;
  schedules?: AutomationScheduleSummary[];
  customFields?: CustomFieldDefinitionDto[];
  tasks: Array<{ id: string; name: string }>;
  rules: AutomationRuleListItem[];
}

interface AutomationHttpGrantIssueDto {
  workflowId?: string;
  nodeId?: string;
  method: string;
  destination: string;
  credentialRefs?: string[];
  grantStatus: string;
}

interface AutomationHttpGrantReportDto {
  workflowId: string;
  blocked: boolean;
  issues: AutomationHttpGrantIssueDto[];
}

interface AutomationPublicationChangeDto {
  kind: string;
  target: string;
  summary: string;
}

interface AutomationManageResponse {
  rule: string;
  revision: number;
  enabled: boolean;
  definition: AutomationRuleDefinitionDto;
  workflow?: Record<string, unknown>;
  conflicts?: AutomationConflictWarning[];
  draflowCapabilities?: DraflowRuleCapabilities;
  draflow?: {
    connected: boolean;
    workflowId: string;
    activeRevision?: number | null;
    review?: string;
    changes?: AutomationPublicationChangeDto[];
    httpGrants?: AutomationHttpGrantReportDto;
  };
}

interface AutomationSimulateActionDto {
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
}

interface AutomationSimulateDiffRow {
  target: string;
  label: string;
  before: string | null;
  after: string | null;
  changed: boolean;
}

interface AutomationSimulateResponse {
  dryRun?: boolean;
  task: string;
  field?: AutomationActionField;
  customFieldId?: string;
  before?: string | null;
  after?: string | null;
  status: string;
  reason: string;
  referenceDate?: string;
  conditionTrace?: CustomFieldConditionTraceEntry[];
  actions?: AutomationSimulateActionDto[];
  beforeAfterDiff?: AutomationSimulateDiffRow[];
  plannedNotifications?: number;
}

interface AutomationHistoryEntryDto {
  event: string;
  task: string | null;
  rule: string | null;
  revision: number | null;
  at: string;
  channel: string;
  actor: string | null;
  origin: string | null;
  run: string | null;
  reason: string | null;
  diagnostic?: { category: string; safeNextAction: string };
  decision: "keep" | "undo" | null;
  actions: string[];
  field?: AutomationActionField;
  customFieldId?: string;
  before?: string | null;
  after?: string | null;
  beforeValue?: CustomFieldValue | null;
  afterValue?: CustomFieldValue | null;
  effects?: {
    commentIds: string[];
    subtaskIds: string[];
    approvalIds: string[];
    noteIds: string[];
    skippedApprovalCount?: number;
    httpDispatched?: boolean;
    httpOk?: boolean | null;
    httpStatus?: number | null;
    httpErrorCode?: string | null;
    customFieldChanges?: Array<{
      fieldId: string;
      before: CustomFieldValue | null;
      after: CustomFieldValue | null;
    }>;
    completionChange?: { before: string | null; after: string | null };
    statusChange?: { before: string | null; after: string | null };
    assigneeChange?: { before: string | null; after: string | null };
    sectionChange?: { before: string | null; after: string | null };
    notifiedUserIds?: string[];
    skippedNotificationCount?: number;
    skippedDuplicateCommentCount?: number;
    referenceDate?: string;
  };
}

interface AutomationErrorPayload {
  error?: {
    code?: string;
    messageKey?: string;
    details?: {
      driftKind?: string;
      issues?: AutomationHttpGrantIssueDto[];
    };
  };
}

interface ApiResponse<T> {
  ok: boolean;
  status: number;
  data: T | null;
  error: AutomationErrorPayload["error"] | null;
}

const MAX_COMPOUND_ACTIONS = 5;
const HTTP_METHODS: readonly AutomationHttpMethod[] = [
  "POST",
  "PUT",
  "PATCH",
  "GET",
  "DELETE",
  "HEAD",
];

type AttrValue = string | number | boolean | null | undefined;

function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs?: Record<string, AttrValue>,
  ...children: Array<Node | string | null | false | undefined>
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  if (tag === "button" && (!attrs || attrs.type === undefined)) {
    (node as unknown as HTMLButtonElement).type = "button";
  }
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      node.setAttribute(key, value === true ? "" : String(value));
    }
  }
  for (const child of children) {
    if (child === null || child === undefined || child === false) continue;
    node.append(child);
  }
  return node;
}

async function postAutomation<T>(
  projectId: string,
  ruleName: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<ApiResponse<T>> {
  const safeRule = encodeURIComponent(ruleName || "studio");
  try {
    const res = await fetch(
      `/api/v1/projects/${encodeURIComponent(projectId)}/automation/${safeRule}`,
      {
        method: "POST",
        credentials: "same-origin",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      },
    );
    const json = (await res.json().catch(() => null)) as
      | (T & AutomationErrorPayload)
      | null;
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        data: null,
        error: json?.error ?? null,
      };
    }
    return {
      ok: true,
      status: res.status,
      data: json as T,
      error: null,
    };
  } catch {
    return { ok: false, status: 0, data: null, error: null };
  }
}

function isSafeHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith("=")) {
    return false;
  }
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export function createAutomationStudioView(
  options: AutomationStudioViewOptions,
): AutomationStudioViewController {
  const { projectId, currentUserId, t } = options;
  const abortController = new AbortController();
  let destroyed = false;
  let busy = false;
  let loading = true;
  let loadError: string | null = null;
  let aiRuleDraftEnabled = Boolean(options.aiRuleDraftEnabled);
  let aiRulePrompt = "";
  let aiRuleGenerating = false;
  let aiRuleError = "";
  let aiRuleNotice = "";
  let aiOriginDraft = false;
  let aiDraftRequiresPreview = false;
  let aiDraftSeq = 0;

  let studioOptions: AutomationOptionsPayload | null = null;
  let historyEntries: AutomationHistoryEntryDto[] = [];
  let historyTaskFilter = "";
  let showHistory = false;
  let historyRequest = 0;
  let historyError = false;
  let historyLoading = false;
  let advancedOpen = false;

  // Form draft state
  let ruleName = "";
  let ruleDisplayName = "";
  let editingExistingRule: string | null = null;
  let selectedRevision = 0;
  let selectedEnabled = false;
  let when: AutomationRuleDefinitionDto["when"] = "task.created";
  let fromValue = "";
  let toValue = "";
  let triggerFieldId = "";
  let triggerChangeKind: CustomFieldTriggerChangeKind = "any";
  let dueTriggerKind: AutomationDueTriggerKind | "" = "due_today";
  const ALL_DUE_TRIGGER_KINDS: readonly AutomationDueTriggerKind[] = [
    "due_before_1h",
    "due_today",
    "due_overdue",
  ];
  function getCoveredDueTriggerKinds(): Set<AutomationDueTriggerKind> {
    const covered = new Set<AutomationDueTriggerKind>();
    for (const s of studioOptions?.schedules ?? []) {
      if (s.kind !== "due_reminder" || !s.enabled || !Array.isArray(s.triggerKinds)) {
        continue;
      }
      for (const tk of s.triggerKinds) {
        if (
          tk === "due_before_1h" ||
          tk === "due_today" ||
          tk === "due_overdue"
        ) {
          covered.add(tk);
        }
      }
    }
    return covered;
  }
  let conditionsRoot: CustomFieldConditionGroup | null = null;
  let ifUnassigned = false;
  let actionField: AutomationActionField = "statusId";
  let actionValue = "";
  let actionCustomFieldId = "";
  let actionCustomFieldValue: CustomFieldActionValue = null;
  let actionDateMode: "fixed" | "relative" | "clear" = "fixed";
  let applyEnabled = true;
  let reversibleEnabled = true;
  let compoundActions: AutomationCompoundActionDraft[] = [];
  let httpEnabled = false;
  let httpMethod: AutomationHttpMethod = "POST";
  let httpUrl = "";
  let httpCredentialRef = "";
  let sampleTaskId = "";
  let requireHttpGrants = true;

  // Phase 9–10 review & dry-run state
  let previewData: AutomationManageResponse["draflow"] | null = null;
  let previewWorkflow: Record<string, unknown> | null = null;
  let previewConflicts: AutomationConflictWarning[] | null = null;
  let previewCapabilities: DraflowRuleCapabilities | null = null;
  let previewDigest: string | null = null;
  let previewSignature: string | null = null;
  let simulationResult: AutomationSimulateResponse | null = null;
  let statusMessage = "";
  let alertMessage = "";
  let alertIssues: AutomationHttpGrantIssueDto[] = [];
  let invalidRuleName = false;
  let invalidHttpUrl = false;

  const root = h("section", {
    class: "prood-automation-studio",
    "data-testid": "automation-studio",
    "aria-label": t("automation.title"),
  });

  function translateErrorKey(key?: string): string {
    if (key) {
      const translated = t(key);
      if (translated && translated !== key) {
        return translated;
      }
    }
    return t("error.generic");
  }

  function syncPublishButtonState(): void {
    const btn = root.querySelector<HTMLButtonElement>('[data-testid="automation-btn-publish"]');
    if (!btn) return;
    btn.disabled = busy || aiRuleGenerating || aiDraftRequiresPreview;
    if (aiDraftRequiresPreview) {
      btn.title = t("ai.automation.previewRequiredNotice");
    } else {
      btn.removeAttribute("title");
    }
  }

  function clearPreviewState(): void {
    previewDigest = null;
    previewSignature = null;
    previewData = null;
    previewWorkflow = null;
    previewConflicts = null;
    previewCapabilities = null;
    simulationResult = null;
    statusMessage = "";
    if (aiOriginDraft) {
      aiDraftRequiresPreview = true;
      syncPublishButtonState();
    }
    root.querySelector(".prood-automation-review-panels")?.replaceChildren();
    root.querySelector(".prood-automation-status")?.replaceChildren();
  }

  function customFields(): CustomFieldDefinitionDto[] {
    return studioOptions?.customFields ?? [];
  }

  function findCustomField(id: string): CustomFieldDefinitionDto | undefined {
    return customFields().find((f) => f.id === id);
  }

  function defaultClauseForField(
    field: CustomFieldDefinitionDto,
  ): CustomFieldConditionClause {
    switch (field.fieldType) {
      case "number":
        return { kind: "clause", fieldId: field.id, op: "gte", value: 0 };
      case "date":
        return { kind: "clause", fieldId: field.id, op: "today" };
      case "single_select":
        return {
          kind: "clause",
          fieldId: field.id,
          op: "eq",
          ...(field.options.find((o) => !o.archived)?.id
            ? { value: field.options.find((o) => !o.archived)!.id }
            : {}),
        };
      case "multi_select": {
        const firstOpt = field.options.find((o) => !o.archived)?.id;
        return {
          kind: "clause",
          fieldId: field.id,
          op: "contains_any",
          optionIds: firstOpt ? [firstOpt] : [],
        };
      }
      case "user": {
        const firstMem = studioOptions?.members[0]?.id;
        return {
          kind: "clause",
          fieldId: field.id,
          op: "eq",
          ...(firstMem ? { value: firstMem } : {}),
        };
      }
      case "boolean":
        return { kind: "clause", fieldId: field.id, op: "is_true" };
      case "text":
        return { kind: "clause", fieldId: field.id, op: "contains", value: "" };
    }
  }

  function defaultValueForField(
    field: CustomFieldDefinitionDto | undefined,
  ): CustomFieldActionValue {
    if (!field) return null;
    switch (field.fieldType) {
      case "number":
        return 0;
      case "boolean":
        return true;
      case "single_select":
        return field.options.find((o) => !o.archived)?.id ?? null;
      case "multi_select": {
        const opt = field.options.find((o) => !o.archived)?.id;
        return opt ? [opt] : [];
      }
      case "user":
        return studioOptions?.members[0]?.id ?? null;
      case "date":
        return { relativeDays: 0 };
      case "text":
        return "";
    }
  }

  function resetNewRuleDraft(): void {
    aiDraftSeq += 1;
    aiOriginDraft = false;
    aiDraftRequiresPreview = false;
    aiRuleNotice = "";
    aiRuleError = "";
    ruleName = "";
    ruleDisplayName = "";
    editingExistingRule = null;
    selectedRevision = 0;
    selectedEnabled = false;
    when = "task.created";
    fromValue = "";
    toValue = "";
    triggerFieldId = customFields()[0]?.id ?? "";
    triggerChangeKind = "any";
    dueTriggerKind = "due_today";
    conditionsRoot = null;
    ifUnassigned = false;
    actionField = "statusId";
    actionValue = studioOptions?.statuses[0]?.id ?? "";
    actionCustomFieldId = customFields()[0]?.id ?? "";
    actionCustomFieldValue = defaultValueForField(customFields()[0]);
    actionDateMode =
      customFields()[0]?.fieldType === "date" ? "relative" : "fixed";
    applyEnabled = true;
    reversibleEnabled = true;
    compoundActions = [];
    httpEnabled = false;
    httpMethod = "POST";
    httpUrl = "";
    httpCredentialRef = "";
    advancedOpen = httpEnabled;
    clearPreviewState();
    alertMessage = "";
    alertIssues = [];
    invalidRuleName = false;
    invalidHttpUrl = false;
  }

  async function runAiRuleDraft(): Promise<void> {
    const wsId = options.workspaceId;
    const prompt = aiRulePrompt.trim();
    if (!wsId || !aiRuleDraftEnabled || !studioOptions?.manage || !prompt || aiRuleGenerating || busy) {
      return;
    }
    const seq = ++aiDraftSeq;
    aiRuleGenerating = true;
    aiRuleError = "";
    aiRuleNotice = "";
    render();
    let res: ApiResponse<{
      proposal?: {
        title?: string;
        content?: {
          name?: string;
          definition?: AutomationRuleDefinitionDto;
        };
      };
    }>;
    try {
      const rawRes = await fetch(
        `/api/v1/workspaces/${encodeURIComponent(wsId)}/ai/automation-rule-draft`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ projectId, prompt }),
          signal: abortController.signal,
        },
      );
      const json = (await rawRes.json().catch(() => null)) as
        | ({
            proposal?: {
              title?: string;
              content?: {
                name?: string;
                definition?: AutomationRuleDefinitionDto;
              };
            };
          } & AutomationErrorPayload)
        | null;
      res = rawRes.ok
        ? { ok: true, status: rawRes.status, data: json, error: null }
        : { ok: false, status: rawRes.status, data: null, error: json?.error ?? null };
    } catch {
      res = { ok: false, status: 0, data: null, error: null };
    }
    if (destroyed || seq !== aiDraftSeq) return;
    aiRuleGenerating = false;
    if (!res.ok) {
      aiRuleError = translateErrorKey(res.error?.messageKey);
      render();
      return;
    }
    const content = res.data?.proposal?.content;
    const def = content?.definition;
    if (
      !def ||
      typeof def !== "object" ||
      typeof def.when !== "string" ||
      !def.action ||
      typeof def.action !== "object" ||
      usesCompletionAutomation(def)
    ) {
      aiRuleError = t("error.ai.invalidRuleDraft");
      render();
      return;
    }
    const existingNames = new Set((studioOptions?.rules ?? []).map((r) => r.rule));
    const displayName =
      (typeof content?.name === "string" && content.name.trim()) ||
      def.displayName?.trim() ||
      res.data?.proposal?.title?.trim() ||
      "AI Draft Rule";
    const slug = deriveAutomationRuleSlug(displayName, existingNames);
    loadRuleIntoDraft(
      {
        rule: slug,
        revision: 0,
        enabled: false,
        definition: { ...def, displayName },
        draflowWorkflowId: null,
        draflowRevision: null,
        httpGrantCheckedAt: null,
      },
      { fromAi: true },
    );
    editingExistingRule = null;
    selectedRevision = 0;
    selectedEnabled = false;
    aiOriginDraft = true;
    clearPreviewState();
    aiDraftRequiresPreview = true;
    aiRuleNotice = t("ai.automation.loadedNotice", { name: displayName });
    statusMessage = aiRuleNotice;
    render();
    root.querySelector<HTMLInputElement>("#auto-rule-name")?.focus();
  }

  function loadRuleIntoDraft(
    item: AutomationRuleListItem,
    loadOpts?: { fromAi?: boolean },
  ): void {
    if (!loadOpts?.fromAi) {
      aiDraftSeq += 1;
      aiOriginDraft = false;
      aiDraftRequiresPreview = false;
      aiRuleNotice = "";
      aiRuleError = "";
    }
    ruleName = item.rule;
    ruleDisplayName = item.definition?.displayName?.trim() || item.rule;
    editingExistingRule = item.revision > 0 ? item.rule : null;
    selectedRevision = item.revision;
    selectedEnabled = item.enabled;
    const def = item.definition;
    if (def) {
      when = def.when;
      fromValue =
        def.from === undefined ? "" : def.from === null ? "__null__" : def.from;
      toValue =
        def.to === undefined ? "" : def.to === null ? "__null__" : def.to;
      triggerFieldId = def.triggerFieldId ?? customFields()[0]?.id ?? "";
      triggerChangeKind = def.triggerChangeKind ?? "any";
      dueTriggerKind =
        def.when === "due.approaching" ? (def.dueTriggerKind ?? "") : "due_today";
      conditionsRoot = def.conditions ? structuredClone(def.conditions) : null;
      ifUnassigned = Boolean(def.ifUnassigned);
      actionField = def.action.field;
      if (def.action.field === "customField") {
        actionCustomFieldId = def.action.fieldId;
        actionCustomFieldValue = structuredClone(def.action.value);
        actionDateMode =
          def.action.value === null
            ? "clear"
            : isRelativeDateActionValue(def.action.value)
              ? "relative"
              : "fixed";
        actionValue = "";
      } else if (def.action.field === "completed") {
        actionValue = String(def.action.value);
      } else {
        actionValue =
          def.action.value === null
            ? "__null__"
            : typeof def.action.value === "string"
              ? def.action.value
              : "__event__";
      }
      applyEnabled = def.apply === true;
      reversibleEnabled = def.reversible === true;
      compoundActions = (def.extraActions ?? []).map((extra) => {
        if (extra.type === "set_custom_field") {
          return {
            type: "set_custom_field",
            fieldId: extra.fieldId,
            value: structuredClone(extra.value),
            dateMode:
              extra.value === null
                ? "clear"
                : isRelativeDateActionValue(extra.value)
                  ? "relative"
                  : "fixed",
          };
        }
        if (extra.type === "set_completion") return { ...extra };
        if (extra.type === "set_status") {
          return { type: "set_status", statusId: extra.statusId };
        }
        if (extra.type === "set_assignee") {
          return { type: "set_assignee", assigneeId: extra.assigneeId };
        }
        if (extra.type === "move_section") {
          return { type: "move_section", sectionId: extra.sectionId };
        }
        if (extra.type === "notify_user") {
          return {
            type: "notify_user",
            recipient: extra.recipient,
            message: extra.message,
          };
        }
        if (extra.type === "add_comment") {
          return { type: "add_comment", body: extra.body };
        }
        if (extra.type === "create_subtask") {
          return {
            type: "create_subtask",
            title: extra.title,
            assigneeId: extra.assigneeId ?? null,
            statusId: extra.statusId ?? null,
          };
        }
        if (extra.type === "request_approval") {
          return {
            type: "request_approval",
            approverUserId: extra.approverUserId,
            note: extra.note ?? "",
          };
        }
        return {
          type: "create_note",
          title: extra.title,
          body: extra.body,
        };
      });
      if (def.httpRequest) {
        httpEnabled = true;
        httpMethod = def.httpRequest.method;
        httpUrl = def.httpRequest.url;
        httpCredentialRef = def.httpRequest.credentialRef ?? "";
      } else {
        httpEnabled = false;
        httpMethod = "POST";
        httpUrl = "";
        httpCredentialRef = "";
      }
    }
    advancedOpen = httpEnabled;
    clearPreviewState();
    alertMessage = "";
    alertIssues = [];
    invalidRuleName = false;
    invalidHttpUrl = false;
  }

  function decodeNullableSelect(value: string): string | null | undefined {
    if (value === "") return undefined;
    if (value === "__null__") return null;
    return value;
  }

  function buildDefinition(): {
    ok: true;
    definition: AutomationRuleDefinitionDto;
  } | {
    ok: false;
    message: string;
  } {
    invalidRuleName = false;
    invalidHttpUrl = false;

    const trimmedDisplay = ruleDisplayName.trim();
    if (!trimmedDisplay || trimmedDisplay.length > MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH) {
      invalidRuleName = true;
      return { ok: false, message: t("automation.validation.ruleName") };
    }
    const existingOtherSlugs = new Set(
      (studioOptions?.rules ?? [])
        .filter((r) => r.rule !== editingExistingRule)
        .map((r) => r.rule),
    );
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(ruleName.trim())) {
      ruleName = deriveAutomationRuleSlug(trimmedDisplay, existingOtherSlugs);
    } else {
      ruleName = ruleName.trim();
    }
    const trimmedRule = ruleName;
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(trimmedRule)) {
      invalidRuleName = true;
      return { ok: false, message: t("automation.validation.ruleName") };
    }

    if (invalidCompletionCombination()) {
      return { ok: false, message: t("automation.validation.completion") };
    }
    let definition: AutomationRuleDefinitionDto;
    if (actionField === "completed") {
      if (actionValue !== "true" && actionValue !== "false") {
        return { ok: false, message: t("automation.validation.completion") };
      }
      definition = { when, action: { field: "completed", value: actionValue === "true" } };
    } else if (actionField === "customField") {
      if (!actionCustomFieldId || !findCustomField(actionCustomFieldId)) {
        return { ok: false, message: t("automation.validation.customFieldRequired") };
      }
      definition = {
        when,
        action: {
          field: "customField",
          fieldId: actionCustomFieldId,
          value: actionCustomFieldValue,
        },
      };
    } else {
      const encodedActionValue =
        actionValue === "__null__"
          ? null
          : actionValue === "__event__"
            ? { event: actionField }
            : actionValue || null;
      definition = {
        when,
        action: {
          field: actionField,
          value: encodedActionValue,
        },
      };
    }

    if (trimmedDisplay !== trimmedRule) {
      definition.displayName = trimmedDisplay;
    }

    if (when === "status.changed" || when === "assignee.changed") {
      const fromDecoded = decodeNullableSelect(fromValue);
      const toDecoded = decodeNullableSelect(toValue);
      if (fromDecoded !== undefined) definition.from = fromDecoded;
      if (toDecoded !== undefined) definition.to = toDecoded;
    } else if (when === "custom_field.changed") {
      if (!triggerFieldId || !findCustomField(triggerFieldId)) {
        return { ok: false, message: t("automation.validation.customFieldRequired") };
      }
      definition.triggerFieldId = triggerFieldId;
      if (triggerChangeKind !== "any") {
        definition.triggerChangeKind = triggerChangeKind;
      }
    } else if (when === "due.approaching") {
      if (dueTriggerKind) {
        definition.dueTriggerKind = dueTriggerKind;
      }
    }
    if (conditionsRoot && conditionsRoot.conditions.length > 0) {
      definition.conditions = structuredClone(conditionsRoot);
    }
    if (ifUnassigned) definition.ifUnassigned = true;
    if (applyEnabled) {
      definition.apply = true;
      if (reversibleEnabled) {
        definition.reversible = true;
      }
    }

    const builtExtras: NonNullable<AutomationRuleDefinitionDto["extraActions"]> =
      [];
    for (const extra of compoundActions) {
      if (extra.type === "set_custom_field") {
        if (!extra.fieldId || !findCustomField(extra.fieldId)) {
          return { ok: false, message: t("automation.validation.customFieldRequired") };
        }
        builtExtras.push({
          type: "set_custom_field",
          fieldId: extra.fieldId,
          value: extra.value,
        });
      } else if (extra.type === "set_completion") {
        builtExtras.push({ type: "set_completion", completed: extra.completed });
      } else if (extra.type === "set_status") {
        builtExtras.push({ type: "set_status", statusId: extra.statusId });
      } else if (extra.type === "set_assignee") {
        builtExtras.push({ type: "set_assignee", assigneeId: extra.assigneeId });
      } else if (extra.type === "move_section") {
        builtExtras.push({ type: "move_section", sectionId: extra.sectionId });
      } else if (extra.type === "notify_user") {
        const message = extra.message.trim();
        if (!message) {
          return { ok: false, message: t("automation.validation.compoundEmpty") };
        }
        builtExtras.push({
          type: "notify_user",
          recipient: extra.recipient || "assignee",
          message,
        });
      } else if (extra.type === "add_comment") {
        const body = extra.body.trim();
        if (!body) {
          return { ok: false, message: t("automation.validation.compoundEmpty") };
        }
        builtExtras.push({ type: "add_comment", body });
      } else if (extra.type === "create_subtask") {
        const title = extra.title.trim();
        if (!title) {
          return { ok: false, message: t("automation.validation.compoundEmpty") };
        }
        builtExtras.push({
          type: "create_subtask",
          title,
          ...(extra.assigneeId ? { assigneeId: extra.assigneeId } : {}),
          ...(extra.statusId ? { statusId: extra.statusId } : {}),
        });
      } else if (extra.type === "request_approval") {
        if (!extra.approverUserId) {
          return { ok: false, message: t("automation.validation.approverRequired") };
        }
        builtExtras.push({
          type: "request_approval",
          approverUserId: extra.approverUserId,
          ...(extra.note.trim() ? { note: extra.note.trim() } : {}),
        });
      } else if (extra.type === "create_note") {
        const title = extra.title.trim();
        const body = extra.body.trim();
        if (!title || !body) {
          return { ok: false, message: t("automation.validation.compoundEmpty") };
        }
        builtExtras.push({ type: "create_note", title, body });
      }
    }
    if (builtExtras.length > 0) {
      definition.extraActions = builtExtras;
    }

    if (httpEnabled) {
      const trimmedUrl = httpUrl.trim();
      if (!isSafeHttpUrl(trimmedUrl)) {
        invalidHttpUrl = true;
        return { ok: false, message: t("automation.validation.httpUrl") };
      }
      const trimmedCred = httpCredentialRef.trim();
      definition.httpRequest = {
        method: httpMethod,
        url: trimmedUrl,
        ...(trimmedCred ? { credentialRef: trimmedCred } : {}),
      };
    }

    return { ok: true, definition };
  }

  function signatureFor(
    rule: string,
    revision: number,
    def: AutomationRuleDefinitionDto,
  ): string {
    return JSON.stringify({ rule, revision, def });
  }

  async function refreshHistory(): Promise<void> {
    if (destroyed) return;
    const request = ++historyRequest;
    const body: Record<string, unknown> = { op: "history" };
    if (historyTaskFilter) {
      body.task = historyTaskFilter;
    } else {
      body.allRules = true;
    }
    const res = await postAutomation<{ entries: AutomationHistoryEntryDto[] }>(
      projectId,
      "studio",
      body,
      abortController.signal,
    );
    if (destroyed || request !== historyRequest || !showHistory) return;
    historyLoading = false;
    historyError = !res.ok || !res.data;
    historyEntries = res.data?.entries ?? [];
    if (historySlot?.isConnected) {
      const focused = historySlot.contains(document.activeElement);
      const next = renderHistoryPanel();
      historySlot.replaceWith(next);
      historySlot = next;
      if (focused) next.querySelector("select")?.focus({ preventScroll: true });
    }
  }

  async function loadAll(preserveDraft = false): Promise<void> {
    loading = !studioOptions;
    loadError = null;
    render();
    const res = await postAutomation<AutomationOptionsPayload>(
      projectId,
      "studio",
      { op: "options" },
      abortController.signal,
    );
    if (destroyed) return;
    loading = false;
    if (!res.ok || !res.data) {
      loadError = t("automation.error.load");
      render();
      return;
    }
    studioOptions = res.data;
    if (!sampleTaskId && res.data.tasks.length > 0) {
      sampleTaskId = res.data.tasks[0]!.id;
    }
    if (!preserveDraft) {
      if (res.data.rules.length > 0 && !ruleName) {
        loadRuleIntoDraft(res.data.rules[0]!);
      } else if (!actionValue && res.data.statuses.length > 0) {
        actionValue = res.data.statuses[0]!.id;
      }
    } else if (ruleName) {
      const updated = res.data.rules.find((r) => r.rule === ruleName);
      if (updated) {
        selectedRevision = updated.revision;
        selectedEnabled = updated.enabled;
        if (updated.revision > 0) {
          editingExistingRule = updated.rule;
        }
      }
    }
    if (!destroyed) {
      render();
    }
  }

  async function runPreviewAndDryRun(): Promise<void> {
    if (busy || aiRuleGenerating || !studioOptions?.manage) return;
    const built = buildDefinition();
    if (!built.ok) {
      alertMessage = built.message;
      alertIssues = [];
      render();
      return;
    }
    const delegate = currentUserId ?? studioOptions.members[0]?.id ?? "";
    const trimmedRule = ruleName.trim();
    busy = true;
    alertMessage = "";
    alertIssues = [];
    clearPreviewState();
    statusMessage = t("automation.status.previewing");
    render();

    const previewRes = await postAutomation<AutomationManageResponse>(
      projectId,
      trimmedRule,
      {
        op: "preview",
        revision: selectedRevision,
        delegate,
        definition: built.definition,
      },
      abortController.signal,
    );

    let simRes: ApiResponse<AutomationSimulateResponse> | null = null;
    if (sampleTaskId) {
      simRes = await postAutomation<AutomationSimulateResponse>(
        projectId,
        trimmedRule,
        {
          op: "simulate",
          task: sampleTaskId,
          definition: built.definition,
        },
        abortController.signal,
      );
    }

    if (destroyed) return;
    busy = false;

    if (!previewRes.ok || !previewRes.data) {
      statusMessage = "";
      if (previewRes.status === 409) {
        alertMessage = t("automation.error.revisionConflict");
      } else if (previewRes.status === 422) {
        alertMessage = t("automation.error.httpGrantDrift");
        alertIssues = previewRes.error?.details?.issues ?? [];
      } else {
        alertMessage = t("automation.error.previewFailed");
      }
      render();
      return;
    }

    previewData = previewRes.data.draflow ?? null;
    previewWorkflow = previewRes.data.workflow ?? null;
    previewConflicts = previewRes.data.conflicts ?? null;
    previewCapabilities = previewRes.data.draflowCapabilities ?? null;
    previewDigest = previewRes.data.draflow?.review ?? null;
    previewSignature = signatureFor(trimmedRule, selectedRevision, built.definition);
    simulationResult = simRes?.ok ? simRes.data : null;
    if (simRes && !simulationResult) {
      statusMessage = "";
      alertMessage = t("automation.error.simulation");
      if (aiOriginDraft) {
        aiDraftRequiresPreview = true;
      }
    } else if (aiOriginDraft && !simulationResult) {
      statusMessage = "";
      alertMessage = t("ai.automation.simulationRequired");
      aiDraftRequiresPreview = true;
    } else {
      aiDraftRequiresPreview = false;
      statusMessage = t(simulationResult ? "automation.status.previewReady" : "automation.status.reviewReady");
    }
    render();
  }

  async function runCheckGrants(): Promise<void> {
    if (busy || aiRuleGenerating || !studioOptions?.manage) return;
    const built = buildDefinition();
    if (!built.ok) {
      alertMessage = built.message;
      alertIssues = [];
      render();
      return;
    }
    const delegate = currentUserId ?? studioOptions.members[0]?.id ?? "";
    const trimmedRule = ruleName.trim();
    busy = true;
    alertMessage = "";
    alertIssues = [];
    statusMessage = t("automation.status.checkingGrants");
    render();

    const res = await postAutomation<AutomationManageResponse>(
      projectId,
      trimmedRule,
      {
        op: "check_grants",
        revision: selectedRevision,
        delegate,
        definition: built.definition,
      },
      abortController.signal,
    );

    if (destroyed) return;
    busy = false;

    if (!res.ok || !res.data) {
      statusMessage = "";
      if (res.status === 422) {
        alertMessage = t("automation.error.httpGrantDrift");
        alertIssues = res.error?.details?.issues ?? [];
        previewData = {
          connected: Boolean(studioOptions.draflowConnected),
          workflowId: previewData?.workflowId ?? trimmedRule,
          ...(previewData?.activeRevision !== undefined
            ? { activeRevision: previewData.activeRevision }
            : {}),
          ...(previewData?.review ? { review: previewData.review } : {}),
          ...(previewData?.changes ? { changes: previewData.changes } : {}),
          httpGrants: {
            workflowId: previewData?.workflowId ?? trimmedRule,
            blocked: true,
            issues: alertIssues,
          },
        };
      } else if (res.status === 409) {
        alertMessage = t("automation.error.revisionConflict");
      } else {
        alertMessage = t("automation.error.grantCheckFailed");
      }
      render();
      return;
    }

    const nextGrants = res.data.draflow?.httpGrants;
    previewData = {
      connected: Boolean(res.data.draflow?.connected),
      workflowId: res.data.draflow?.workflowId ?? trimmedRule,
      ...(previewData?.activeRevision !== undefined
        ? { activeRevision: previewData.activeRevision }
        : {}),
      ...(previewData?.review ? { review: previewData.review } : {}),
      ...(previewData?.changes ? { changes: previewData.changes } : {}),
      ...(nextGrants ? { httpGrants: nextGrants } : {}),
    };
    statusMessage = nextGrants?.blocked
      ? t("automation.status.grantsBlocked")
      : t("automation.status.grantsReady");
    render();
  }

  async function runPublish(): Promise<void> {
    if (busy || aiRuleGenerating || !studioOptions?.manage) return;
    if (aiDraftRequiresPreview) {
      alertMessage = t("ai.automation.previewRequiredNotice");
      alertIssues = [];
      render();
      return;
    }
    const built = buildDefinition();
    if (!built.ok) {
      alertMessage = built.message;
      alertIssues = [];
      render();
      return;
    }
    const delegate = currentUserId ?? studioOptions.members[0]?.id ?? "";
    const trimmedRule = ruleName.trim();
    const currentSig = signatureFor(trimmedRule, selectedRevision, built.definition);
    if (
      studioOptions.draflowConnected &&
      (!previewDigest || previewSignature !== currentSig)
    ) {
      alertMessage = t("automation.error.previewRequired");
      alertIssues = [];
      render();
      return;
    }

    busy = true;
    alertMessage = "";
    alertIssues = [];
    statusMessage = t("automation.status.publishing");
    render();

    const shouldSendRequireGrants =
      studioOptions.draflowConnected || Boolean(built.definition.httpRequest);
    const payload: Record<string, unknown> = {
      op: "publish",
      revision: selectedRevision,
      delegate,
      definition: built.definition,
      ...(shouldSendRequireGrants ? { requireHttpGrants } : {}),
      ...(previewDigest ? { review: previewDigest } : {}),
    };
    const res = await postAutomation<AutomationManageResponse>(
      projectId,
      trimmedRule,
      payload,
      abortController.signal,
    );

    if (destroyed) return;
    busy = false;

    if (!res.ok || !res.data) {
      statusMessage = "";
      if (res.status === 422) {
        alertMessage = t("automation.error.httpGrantDrift");
        alertIssues = res.error?.details?.issues ?? [];
      } else if (res.status === 409) {
        alertMessage = t("automation.error.revisionConflict");
      } else {
        alertMessage = t("automation.error.publishFailed");
      }
      render();
      return;
    }

    editingExistingRule = res.data.rule;
    ruleName = res.data.rule;
    selectedRevision = res.data.revision;
    selectedEnabled = res.data.enabled;
    aiOriginDraft = false;
    aiDraftRequiresPreview = false;
    aiRuleNotice = "";
    clearPreviewState();
    statusMessage = t("automation.status.published", {
      rule: ruleDisplayName.trim() || res.data.rule,
      revision: res.data.revision,
    });
    await loadAll(true);
  }

  function appendLifecycleButtons(btnBar: HTMLElement): void {
    if (studioOptions?.rules.some((rule) => rule.enabled)) {
      const stopBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-ghost",
          "data-testid": "automation-btn-stop",
          id: "auto-stop",
          hidden: !selectedEnabled,
          disabled: busy || aiRuleGenerating,
        },
        t("automation.btn.stop"),
      );
      stopBtn.addEventListener("click", () => {
        void runStop();
      });
      btnBar.append(stopBtn);
    }
    if (selectedRevision > 0 && !selectedEnabled) {
      const resumeBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-secondary",
          "data-testid": "automation-btn-resume",
          disabled: busy || aiRuleGenerating,
        },
        t("automation.btn.resume"),
      );
      resumeBtn.addEventListener("click", () => {
        void runResume();
      });
      btnBar.append(resumeBtn);
    }
  }

  async function runStop(): Promise<void> {
    if (busy || aiRuleGenerating || !studioOptions?.manage || selectedRevision === 0) return;
    const trimmedRule = ruleName.trim();
    if (!trimmedRule) return;
    busy = true;
    alertMessage = "";
    alertIssues = [];
    statusMessage = t("automation.status.stopping");
    render();

    const res = await postAutomation<AutomationManageResponse>(
      projectId,
      trimmedRule,
      { op: "stop", revision: selectedRevision },
      abortController.signal,
    );
    if (destroyed) return;
    busy = false;

    if (!res.ok || !res.data) {
      statusMessage = "";
      alertMessage =
        res.status === 409
          ? t("automation.error.revisionConflict")
          : t("automation.error.stopFailed");
      render();
      return;
    }

    selectedRevision = res.data.revision;
    selectedEnabled = false;
    clearPreviewState();
    statusMessage = t("automation.status.stopped", {
      rule: ruleDisplayName.trim() || res.data.rule,
      revision: res.data.revision,
    });
    await loadAll(true);
  }

  async function runResume(): Promise<void> {
    if (busy || aiRuleGenerating || !studioOptions?.manage || selectedRevision === 0 || selectedEnabled) return;
    const trimmedRule = ruleName.trim();
    if (!trimmedRule) return;
    busy = true;
    alertMessage = "";
    alertIssues = [];
    statusMessage = t("automation.status.resuming");
    render();

    let reviewDigest: string | undefined;
    if (studioOptions.draflowConnected) {
      const previewRes = await postAutomation<AutomationManageResponse>(
        projectId,
        trimmedRule,
        {
          op: "preview_resume",
          revision: selectedRevision,
        },
        abortController.signal,
      );
      if (destroyed) return;
      if (!previewRes.ok || !previewRes.data?.draflow?.review) {
        busy = false;
        statusMessage = "";
        alertMessage =
          previewRes.status === 409
            ? t("automation.error.revisionConflict")
            : previewRes.status === 422
              ? t("automation.error.httpGrantDrift")
              : t("automation.error.resumeFailed");
        alertIssues = previewRes.error?.details?.issues ?? [];
        render();
        return;
      }
      reviewDigest = previewRes.data.draflow.review;
    }

    const res = await postAutomation<AutomationManageResponse>(
      projectId,
      trimmedRule,
      {
        op: "resume",
        revision: selectedRevision,
        ...(reviewDigest ? { review: reviewDigest } : {}),
      },
      abortController.signal,
    );
    if (destroyed) return;
    busy = false;

    if (!res.ok || !res.data) {
      statusMessage = "";
      alertMessage =
        res.status === 409
          ? t("automation.error.revisionConflict")
          : t("automation.error.resumeFailed");
      render();
      return;
    }

    editingExistingRule = res.data.rule;
    ruleName = res.data.rule;
    selectedRevision = res.data.revision;
    selectedEnabled = res.data.enabled;
    aiOriginDraft = false;
    aiDraftRequiresPreview = false;
    aiRuleNotice = "";
    clearPreviewState();
    statusMessage = t("automation.status.resumed", {
      rule: ruleDisplayName.trim() || res.data.rule,
      revision: res.data.revision,
    });
    await loadAll(true);
  }

  function duplicateCurrentDraft(): void {
    aiDraftSeq += 1;
    aiOriginDraft = false;
    aiDraftRequiresPreview = false;
    aiRuleNotice = "";
    aiRuleError = "";
    const existingNames = new Set((studioOptions?.rules ?? []).map((r) => r.rule));
    const trimmedDisplay = ruleDisplayName.trim();
    const trimmedSlug = ruleName.trim();
    let nextDisplay: string;
    let nextName: string;
    if (!trimmedDisplay || trimmedDisplay === trimmedSlug) {
      const base = trimmedSlug || "rule";
      nextName = `${base}_copy`.slice(0, 80);
      let suffix = 2;
      while (existingNames.has(nextName)) {
        const tail = `_copy${suffix}`;
        nextName = `${base.slice(0, 80 - tail.length)}${tail}`;
        suffix += 1;
      }
      nextDisplay = nextName;
    } else {
      const copySuffix = " (copy)";
      const maxBase = MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH - copySuffix.length;
      let base = "";
      let utf16Length = 0;
      for (const ch of trimmedDisplay) {
        if (utf16Length + ch.length > maxBase) break;
        base += ch;
        utf16Length += ch.length;
      }
      nextDisplay = `${base}${copySuffix}`;
      nextName = deriveAutomationRuleSlug(nextDisplay, existingNames);
    }
    editingExistingRule = null;
    ruleName = nextName;
    ruleDisplayName = nextDisplay;
    selectedRevision = 0;
    selectedEnabled = false;
    clearPreviewState();
    statusMessage = t("automation.status.duplicated", { rule: nextDisplay });
    render();
    root.querySelector<HTMLInputElement>("#auto-rule-name")?.focus();
  }

  async function enableDueReminderSchedule(): Promise<void> {
    if (busy || !studioOptions?.manage) return;
    const coveredTriggers = getCoveredDueTriggerKinds();
    const uncoveredTriggers = ALL_DUE_TRIGGER_KINDS.filter(
      (tk) => !coveredTriggers.has(tk),
    );
    if (uncoveredTriggers.length === 0) return;
    busy = true;
    alertMessage = "";
    statusMessage = t("automation.schedule.enabling");
    render();
    try {
      const baseName = "Due date automation reminders";
      const allSchedules = studioOptions?.schedules ?? [];
      const sameName = allSchedules.find((s) => s.name === baseName);
      let res: Response;
      if (
        sameName &&
        !sameName.enabled &&
        sameName.kind === "due_reminder" &&
        typeof sameName.version === "number"
      ) {
        res = await fetch(
          `/api/v1/projects/${encodeURIComponent(projectId)}/schedules/${encodeURIComponent(sameName.id)}`,
          {
            method: "PATCH",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              expectedVersion: sameName.version,
              enabled: true,
              config: {
                kind: "due_reminder",
                triggerKinds: uncoveredTriggers,
              },
            }),
            signal: abortController.signal,
          },
        );
      } else {
        const existingNames = new Set(allSchedules.map((s) => s.name));
        let candidateName = baseName;
        let suffix = 2;
        while (existingNames.has(candidateName)) {
          candidateName = `${baseName} (${suffix})`;
          suffix += 1;
        }
        res = await fetch(
          `/api/v1/projects/${encodeURIComponent(projectId)}/schedules`,
          {
            method: "POST",
            credentials: "same-origin",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              name: candidateName,
              kind: "due_reminder",
              enabled: true,
              misfirePolicy: "fire_once",
              config: {
                kind: "due_reminder",
                triggerKinds: uncoveredTriggers,
              },
            }),
            signal: abortController.signal,
          },
        );
      }
      if (destroyed) return;
      busy = false;
      if (!res.ok) {
        statusMessage = "";
        alertMessage = t("automation.schedule.enableFailed");
        render();
        return;
      }
      statusMessage = t("automation.schedule.enabled");
      await loadAll(true);
    } catch {
      if (destroyed) return;
      busy = false;
      statusMessage = "";
      alertMessage = t("automation.schedule.enableFailed");
      render();
    }
  }

  function applyTemplate(resolved: ReturnType<typeof resolveAutomationTemplate>, name?: string): void {
    if (!studioOptions) return;
    aiDraftSeq += 1;
    aiOriginDraft = false;
    aiDraftRequiresPreview = false;
    aiRuleNotice = "";
    aiRuleError = "";
    const existingNames = new Set(studioOptions.rules.map((r) => r.rule));
    let candidateName = resolved.suggestedRuleId;
    let i = 2;
    while (existingNames.has(candidateName)) {
      candidateName = `${resolved.suggestedRuleId}_${i}`;
      i += 1;
    }
    loadRuleIntoDraft({
      rule: candidateName,
      revision: 0,
      enabled: false,
      definition: {
        ...resolved.draft,
        ...(name && { displayName: i > 2 ? `${name} (${i - 1})` : name }),
      } as AutomationRuleDefinitionDto,
    });
    statusMessage =
      resolved.unresolvedRefs.length > 0
        ? t("automation.template.appliedWithWarnings", {
            count: resolved.unresolvedRefs.length,
          })
        : t(resolved.draft.apply ? "automation.template.applied" : "automation.template.reviewOnly");
    render();
    root.querySelector<HTMLInputElement>("#auto-rule-name")?.focus();
  }

  function computeLiveConflicts(): AutomationConflictWarning[] {
    if (!studioOptions) return [];
    const candidate: AutomationRuleSummaryForAnalysis = {
      rule: ruleName.trim() || "__draft__",
      revision: selectedRevision + 1,
      enabled: true,
      when,
      ...(when === "status.changed" || when === "assignee.changed"
        ? {
            ...(fromValue ? { from: fromValue === "__null__" ? null : fromValue } : {}),
            ...(toValue ? { to: toValue === "__null__" ? null : toValue } : {}),
          }
        : {}),
      ...(when === "custom_field.changed" && triggerFieldId
        ? { triggerFieldId: triggerFieldId as CustomFieldId, triggerChangeKind }
        : {}),
      ...(when === "due.approaching" && dueTriggerKind ? { dueTriggerKind } : {}),
      ...(conditionsRoot ? { conditions: conditionsRoot } : {}),
      action:
        actionField === "customField" && actionCustomFieldId
          ? {
              field: "customField",
              fieldId: actionCustomFieldId as CustomFieldId,
              value: actionCustomFieldValue,
            }
          : {
              field: actionField === "customField" ? "statusId" : actionField,
              value: actionField === "completed" ? actionValue === "true" :
                actionValue === "__null__"
                  ? null
                  : actionValue === "__event__"
                    ? { event: actionField }
                    : actionValue || null,
            },
      extraActions: compoundActions as unknown as AutomationRuleSummaryForAnalysis["extraActions"],
      ...(httpEnabled ? { httpRequest: { method: httpMethod, url: httpUrl } } : {}),
    };
    const existing: AutomationRuleSummaryForAnalysis[] = [];
    for (const r of studioOptions.rules) {
      const def = r.definition;
      if (!def) continue;
      existing.push({
        rule: r.rule,
        revision: r.revision,
        enabled: r.enabled,
        when: def.when,
        ...(def.from !== undefined ? { from: def.from } : {}),
        ...(def.to !== undefined ? { to: def.to } : {}),
        ...(def.triggerFieldId
          ? { triggerFieldId: def.triggerFieldId as CustomFieldId }
          : {}),
        ...(def.dueTriggerKind ? { dueTriggerKind: def.dueTriggerKind } : {}),
        action:
          def.action.field === "customField"
            ? {
                field: "customField",
                fieldId: def.action.fieldId as CustomFieldId,
                value: def.action.value,
              }
            : { field: def.action.field, value: def.action.value },
        extraActions: def.extraActions as unknown as AutomationRuleSummaryForAnalysis["extraActions"],
        httpRequest: def.httpRequest,
      });
    }
    return analyzeAutomationRuleConflicts(candidate, existing);
  }

  async function runHistoryDecision(
    entry: AutomationHistoryEntryDto,
    decision: "keep" | "undo",
  ): Promise<void> {
    if (busy || !entry.run || !entry.rule) return;
    busy = true;
    alertMessage = "";
    alertIssues = [];
    render();

    const res = await postAutomation<{ decision: string }>(
      projectId,
      entry.rule,
      { op: decision, run: entry.run },
      abortController.signal,
    );
    if (destroyed) return;
    busy = false;
    if (!res.ok) {
      alertMessage =
        res.status === 409
          ? t("automation.error.undoConflict")
          : t("automation.error.decisionFailed");
      render();
      return;
    }
    statusMessage =
      decision === "undo"
        ? t("automation.status.undone")
        : t("automation.status.kept");
    await refreshHistory();
    if (!destroyed) render();
  }

  function invalidCompletionCombination() {
    const writes = Number(actionField === "completed") +
      compoundActions.filter(action => action.type === "set_completion").length;
    return writes > 1 || (writes > 0 && compoundActions.some(action => action.type === "request_approval"));
  }

  function completionOptions() {
    return [
      { value: "true", label: t("automation.completion.complete") },
      { value: "false", label: t("automation.completion.reopen") },
    ];
  }

  function completionState(value: string | null) {
    return value === "true" ? t("automation.completion.done")
      : value === "false" ? t("automation.completion.open") : "∅";
  }

  function buildOptionItemsForField(
    field: AutomationTaskField,
    includeAny: boolean,
    includeEvent: boolean,
  ): Array<{ value: string; label: string }> {
    const items: Array<{ value: string; label: string }> = [];
    if (includeAny) {
      items.push({ value: "", label: t("automation.value.any") });
    }
    items.push({
      value: "__null__",
      label:
        field === "assigneeId"
          ? t("automation.value.unassigned")
          : t("automation.value.none"),
    });
    if (includeEvent) {
      items.push({ value: "__event__", label: t("automation.value.fromEvent") });
    }
    if (field === "statusId") {
      for (const s of studioOptions?.statuses ?? []) {
        items.push({ value: s.id, label: s.name });
      }
    } else {
      for (const m of studioOptions?.members ?? []) {
        items.push({ value: m.id, label: m.name });
      }
    }
    return items;
  }

  function renderSelect(
    id: string,
    testId: string,
    currentValue: string,
    items: Array<{ value: string; label: string; disabled?: boolean }>,
    onChange: (value: string) => void,
    disabled = false,
  ): HTMLSelectElement {
    const select = h("select", {
      id,
      class: "prood-input prood-automation-select",
      "data-testid": testId,
      disabled,
    });
    // Never show the first available option as a stand-in for a missing ID.
    if (currentValue && !items.some(item => item.value === currentValue)) {
      const missing = h("option", { value: currentValue, disabled: true }, t("automation.value.unavailable"));
      missing.selected = true;
      select.append(missing);
    }
    for (const item of items) {
      const opt = h("option", { value: item.value }, item.label);
      opt.disabled = !!item.disabled;
      if (item.value === currentValue) {
        opt.selected = true;
      }
      select.append(opt);
    }
    select.addEventListener("change", () => onChange(select.value));
    return select;
  }

  function countClauses(group: CustomFieldConditionGroup | null): number {
    if (!group) return 0;
    let total = 0;
    const walk = (node: CustomFieldConditionNode) => {
      if ("combinator" in node) node.conditions.forEach(walk);
      else total += 1;
    };
    walk(group);
    return total;
  }

  function renderTypedCfActionValue(
    idPrefix: string,
    testIdPrefix: string,
    fieldDef: CustomFieldDefinitionDto | undefined,
    currentVal: CustomFieldActionValue,
    dateMode: "fixed" | "relative" | "clear",
    disabled: boolean,
    onChange: (nextVal: CustomFieldActionValue, nextDateMode: "fixed" | "relative" | "clear") => void,
  ): HTMLElement {
    const wrap = h("div", { class: "prood-automation-field" });
    if (!fieldDef) {
      wrap.append(
        h("span", { class: "prood-automation-hint" }, t("automation.validation.customFieldRequired")),
      );
      return wrap;
    }
    const allowClear = !fieldDef.required;
    switch (fieldDef.fieldType) {
      case "number": {
        const input = h("input", {
          id: idPrefix,
          type: "number",
          step: "any",
          class: "prood-input",
          "data-testid": testIdPrefix,
          disabled,
        });
        input.value = typeof currentVal === "number" ? String(currentVal) : "";
        input.addEventListener("input", () => {
          const raw = input.value.trim();
          onChange(raw === "" ? null : Number(raw), "fixed");
          clearPreviewState();
        });
        wrap.append(input);
        return wrap;
      }
      case "text": {
        const input = h("input", {
          id: idPrefix,
          type: "text",
          class: "prood-input",
          maxlength: 1000,
          "data-testid": testIdPrefix,
          disabled,
        });
        input.value = typeof currentVal === "string" ? currentVal : "";
        input.addEventListener("input", () => {
          onChange(input.value === "" && allowClear ? null : input.value, "fixed");
          clearPreviewState();
        });
        wrap.append(input);
        return wrap;
      }
      case "boolean": {
        const items: Array<{ value: string; label: string }> = [
          ...(allowClear ? [{ value: "__null__", label: t("automation.cf.clearValue") }] : []),
          { value: "true", label: t("automation.cf.bool.true") },
          { value: "false", label: t("automation.cf.bool.false") },
        ];
        const cur =
          currentVal === true ? "true" : currentVal === false ? "false" : "__null__";
        wrap.append(
          renderSelect(
            idPrefix,
            testIdPrefix,
            cur,
            items,
            (val) => {
              onChange(val === "__null__" ? null : val === "true", "fixed");
              clearPreviewState();
            },
            disabled,
          ),
        );
        return wrap;
      }
      case "single_select": {
        const items: Array<{ value: string; label: string }> = [
          ...(allowClear ? [{ value: "__null__", label: t("automation.cf.clearValue") }] : []),
          ...fieldDef.options
            .filter((o) => !o.archived || o.id === currentVal)
            .map((o) => ({ value: o.id, label: o.label })),
        ];
        const cur = typeof currentVal === "string" ? currentVal : "__null__";
        wrap.append(
          renderSelect(
            idPrefix,
            testIdPrefix,
            cur,
            items,
            (val) => {
              onChange(val === "__null__" ? null : val, "fixed");
              clearPreviewState();
            },
            disabled,
          ),
        );
        return wrap;
      }
      case "multi_select": {
        const selected = new Set<string>(
          Array.isArray(currentVal) ? currentVal : [],
        );
        const box = h("div", {
          class: "prood-automation-multi-options",
          "data-testid": testIdPrefix,
        });
        for (const opt of fieldDef.options.filter(
          (o) => !o.archived || selected.has(o.id),
        )) {
          const cb = h("input", {
            type: "checkbox",
            id: `${idPrefix}-${opt.id}`,
            disabled,
          });
          cb.checked = selected.has(opt.id);
          cb.addEventListener("change", () => {
            if (cb.checked) selected.add(opt.id);
            else selected.delete(opt.id);
            onChange(Array.from(selected), "fixed");
            clearPreviewState();
          });
          box.append(
            h(
              "label",
              { for: `${idPrefix}-${opt.id}`, class: "prood-automation-check" },
              cb,
              h("span", {}, opt.label),
            ),
          );
        }
        wrap.append(box);
        return wrap;
      }
      case "user": {
        const items: Array<{ value: string; label: string }> = [
          ...(allowClear ? [{ value: "__null__", label: t("automation.value.unassigned") }] : []),
          ...(studioOptions?.members ?? []).map((m) => ({
            value: m.id,
            label: m.name,
          })),
        ];
        const cur = typeof currentVal === "string" ? currentVal : "__null__";
        wrap.append(
          renderSelect(
            idPrefix,
            testIdPrefix,
            cur,
            items,
            (val) => {
              onChange(val === "__null__" ? null : val, "fixed");
              clearPreviewState();
            },
            disabled,
          ),
        );
        return wrap;
      }
      case "date": {
        const modeSelect = renderSelect(
          `${idPrefix}-mode`,
          `${testIdPrefix}-mode`,
          dateMode,
          [
            { value: "fixed", label: t("automation.cf.dateMode.fixed") },
            { value: "relative", label: t("automation.cf.dateMode.relative") },
            ...(allowClear
              ? [{ value: "clear", label: t("automation.cf.dateMode.clear") }]
              : []),
          ],
          (val) => {
            const nextMode = val as "fixed" | "relative" | "clear";
            if (nextMode === "clear") onChange(null, "clear");
            else if (nextMode === "relative") onChange({ relativeDays: 0 }, "relative");
            else onChange("2026-01-01", "fixed");
            clearPreviewState();
            render();
          },
          disabled,
        );
        wrap.append(modeSelect);
        if (dateMode === "relative") {
          const daysInput = h("input", {
            id: idPrefix,
            type: "number",
            step: "1",
            min: "-3650",
            max: "3650",
            class: "prood-input",
            "aria-label": t("automation.cf.relativeDays"),
            "data-testid": testIdPrefix,
            disabled,
          });
          daysInput.value = isRelativeDateActionValue(currentVal)
            ? String(currentVal.relativeDays)
            : "0";
          daysInput.addEventListener("input", () => {
            const parsed = Number.parseInt(daysInput.value, 10);
            onChange(
              { relativeDays: Number.isInteger(parsed) ? parsed : 0 },
              "relative",
            );
            clearPreviewState();
          });
          wrap.append(daysInput);
        } else if (dateMode === "fixed") {
          const dateInput = h("input", {
            id: idPrefix,
            type: "date",
            class: "prood-input",
            "data-testid": testIdPrefix,
            disabled,
          });
          dateInput.value = typeof currentVal === "string" ? currentVal : "";
          dateInput.addEventListener("input", () => {
            onChange(dateInput.value || null, "fixed");
            clearPreviewState();
          });
          wrap.append(dateInput);
        }
        return wrap;
      }
    }
  }

  function renderConditionClauseRow(
    clause: CustomFieldConditionClause,
    path: string,
    canManage: boolean,
    onRemove: () => void,
  ): HTMLElement {
    const disabled = !canManage || busy;
    const fields = customFields();
    const fieldDef = findCustomField(clause.fieldId);
    const row = h("div", {
      class: "prood-automation-condition-row",
      "data-testid": `automation-condition-${path}`,
    });

    const fieldSel = renderSelect(
      `auto-cond-field-${path}`,
      `automation-condition-field-${path}`,
      clause.fieldId,
      fields.map((f) => ({ value: f.id, label: `${f.name} (${f.fieldType})` })),
      (val) => {
        const nextField = findCustomField(val);
        if (!nextField) return;
        const fresh = defaultClauseForField(nextField);
        Object.keys(clause).forEach((k) => {
          delete (clause as unknown as Record<string, unknown>)[k];
        });
        Object.assign(clause, fresh);
        clearPreviewState();
        render();
      },
      disabled,
    );
    fieldSel.setAttribute("aria-label", t("automation.conditions.field"));
    row.append(fieldSel);

    if (fieldDef) {
      const ops = getAllowedOperatorsForFieldType(fieldDef.fieldType);
      const opSel = renderSelect(
        `auto-cond-op-${path}`,
        `automation-condition-op-${path}`,
        clause.op,
        ops.map((op) => ({
          value: op,
          label: t(`automation.conditions.op.${op}`),
        })),
        (val) => {
          const nextOp = val as CustomFieldConditionOperator;
          const base = {
            kind: "clause" as const,
            fieldId: clause.fieldId,
            op: nextOp,
          };
          Object.keys(clause).forEach((k) => {
            delete (clause as unknown as Record<string, unknown>)[k];
          });
          if (nextOp === "in" || nextOp === "contains_any" || nextOp === "contains_all" || nextOp === "equals_set") {
            const firstOpt = fieldDef.options.find((o) => !o.archived)?.id;
            Object.assign(clause, base, { optionIds: firstOpt ? [firstOpt] : [] });
          } else if (nextOp === "within_next_days" || nextOp === "past_days") {
            Object.assign(clause, base, { days: 7 });
          } else if (fieldDef.fieldType === "number" && !["is_empty", "is_not_empty"].includes(nextOp)) {
            Object.assign(clause, base, {
              value: 0,
              ...(nextOp === "between" ? { valueTo: 0 } : {}),
            });
          } else if (fieldDef.fieldType === "text" && !["is_empty", "is_not_empty"].includes(nextOp)) {
            Object.assign(clause, base, { value: "" });
          } else if (fieldDef.fieldType === "single_select" && (nextOp === "eq" || nextOp === "neq")) {
            Object.assign(clause, base, {
              value: fieldDef.options.find((o) => !o.archived)?.id,
            });
          } else if (fieldDef.fieldType === "user" && (nextOp === "eq" || nextOp === "neq")) {
            Object.assign(clause, base, {
              value: studioOptions?.members[0]?.id,
            });
          } else {
            Object.assign(clause, base);
          }
          clearPreviewState();
          render();
        },
        disabled,
      );
      opSel.setAttribute("aria-label", t("automation.conditions.operator"));
      row.append(opSel);

      const noValueOps = new Set<CustomFieldConditionOperator>([
        "is_empty",
        "is_not_empty",
        "is_true",
        "is_false",
        "today",
        "before_today",
        "after_today",
      ]);

      if (!noValueOps.has(clause.op)) {
        if (clause.op === "within_next_days" || clause.op === "past_days") {
          const daysInput = h("input", {
            id: `auto-cond-days-${path}`,
            type: "number",
            step: "1",
            min: "0",
            max: "3650",
            class: "prood-input",
            "aria-label": t("automation.conditions.days"),
            "data-testid": `automation-condition-days-${path}`,
            disabled,
          });
          daysInput.value = clause.days !== undefined ? String(clause.days) : "7";
          daysInput.addEventListener("input", () => {
            const parsed = Number.parseInt(daysInput.value, 10);
            (clause as { days?: number }).days = Number.isInteger(parsed)
              ? Math.max(0, parsed)
              : 0;
            clearPreviewState();
          });
          row.append(daysInput);
        } else if (
          clause.op === "in" ||
          clause.op === "contains_any" ||
          clause.op === "contains_all" ||
          clause.op === "equals_set"
        ) {
          const selected = new Set<string>(clause.optionIds ?? []);
          const box = h("div", {
            class: "prood-automation-multi-options",
            "data-testid": `automation-condition-options-${path}`,
          });
          for (const opt of fieldDef.options.filter(
            (o) => !o.archived || selected.has(o.id),
          )) {
            const cb = h("input", {
              type: "checkbox",
              id: `auto-cond-opt-${path}-${opt.id}`,
              disabled,
            });
            cb.checked = selected.has(opt.id);
            cb.addEventListener("change", () => {
              if (cb.checked) selected.add(opt.id);
              else selected.delete(opt.id);
              (clause as { optionIds?: CustomFieldOptionId[] }).optionIds =
                Array.from(selected) as CustomFieldOptionId[];
              clearPreviewState();
            });
            box.append(
              h(
                "label",
                {
                  for: `auto-cond-opt-${path}-${opt.id}`,
                  class: "prood-automation-check",
                },
                cb,
                h("span", {}, opt.label),
              ),
            );
          }
          row.append(box);
        } else if (fieldDef.fieldType === "single_select") {
          row.append(
            renderSelect(
              `auto-cond-val-${path}`,
              `automation-condition-value-${path}`,
              typeof clause.value === "string" ? clause.value : "",
              fieldDef.options
                .filter((o) => !o.archived || o.id === clause.value)
                .map((o) => ({ value: o.id, label: o.label })),
              (val) => {
                (clause as { value?: string }).value = val;
                clearPreviewState();
              },
              disabled,
            ),
          );
        } else if (fieldDef.fieldType === "user") {
          row.append(
            renderSelect(
              `auto-cond-val-${path}`,
              `automation-condition-value-${path}`,
              typeof clause.value === "string" ? clause.value : "",
              (studioOptions?.members ?? []).map((m) => ({
                value: m.id,
                label: m.name,
              })),
              (val) => {
                (clause as { value?: string }).value = val;
                clearPreviewState();
              },
              disabled,
            ),
          );
        } else if (fieldDef.fieldType === "number") {
          const v1 = h("input", {
            id: `auto-cond-val-${path}`,
            type: "number",
            step: "any",
            class: "prood-input",
            "aria-label": t("automation.conditions.value"),
            "data-testid": `automation-condition-value-${path}`,
            disabled,
          });
          v1.value = typeof clause.value === "number" ? String(clause.value) : "";
          v1.addEventListener("input", () => {
            (clause as { value?: number }).value =
              v1.value.trim() === "" ? undefined : Number(v1.value);
            clearPreviewState();
          });
          row.append(v1);
          if (clause.op === "between") {
            const v2 = h("input", {
              id: `auto-cond-val2-${path}`,
              type: "number",
              step: "any",
              class: "prood-input",
              "aria-label": t("automation.conditions.valueTo"),
              "data-testid": `automation-condition-value-to-${path}`,
              disabled,
            });
            v2.value =
              typeof clause.valueTo === "number" ? String(clause.valueTo) : "";
            v2.addEventListener("input", () => {
              (clause as { valueTo?: number }).valueTo =
                v2.value.trim() === "" ? undefined : Number(v2.value);
              clearPreviewState();
            });
            row.append(v2);
          }
        } else if (fieldDef.fieldType === "date") {
          const d1 = h("input", {
            id: `auto-cond-val-${path}`,
            type: "date",
            class: "prood-input",
            "aria-label": t("automation.conditions.value"),
            "data-testid": `automation-condition-value-${path}`,
            disabled,
          });
          d1.value = typeof clause.value === "string" ? clause.value : "";
          d1.addEventListener("input", () => {
            (clause as { value?: string }).value = d1.value || undefined;
            clearPreviewState();
          });
          row.append(d1);
          if (clause.op === "between") {
            const d2 = h("input", {
              id: `auto-cond-val2-${path}`,
              type: "date",
              class: "prood-input",
              "aria-label": t("automation.conditions.valueTo"),
              "data-testid": `automation-condition-value-to-${path}`,
              disabled,
            });
            d2.value = typeof clause.valueTo === "string" ? clause.valueTo : "";
            d2.addEventListener("input", () => {
              (clause as { valueTo?: string }).valueTo = d2.value || undefined;
              clearPreviewState();
            });
            row.append(d2);
          }
        } else if (fieldDef.fieldType === "text") {
          const t1 = h("input", {
            id: `auto-cond-val-${path}`,
            type: "text",
            class: "prood-input",
            maxlength: 1000,
            "aria-label": t("automation.conditions.value"),
            "data-testid": `automation-condition-value-${path}`,
            disabled,
          });
          t1.value = typeof clause.value === "string" ? clause.value : "";
          t1.addEventListener("input", () => {
            (clause as { value?: string }).value = t1.value;
            clearPreviewState();
          });
          const cs = h("input", {
            type: "checkbox",
            id: `auto-cond-cs-${path}`,
            disabled,
          });
          cs.checked = clause.caseSensitive === true;
          cs.addEventListener("change", () => {
            (clause as { caseSensitive?: boolean }).caseSensitive = cs.checked;
            clearPreviewState();
          });
          row.append(
            t1,
            h(
              "label",
              { for: `auto-cond-cs-${path}`, class: "prood-automation-check" },
              cs,
              h("span", {}, t("automation.conditions.caseSensitive")),
            ),
          );
        }
      }
    }

    if (canManage) {
      const rm = h(
        "button",
        {
          class: "prood-btn prood-btn-ghost prood-btn-sm",
          "data-testid": `automation-condition-remove-${path}`,
          disabled: busy,
        },
        t("automation.conditions.remove"),
      );
      rm.addEventListener("click", onRemove);
      row.append(rm);
    }
    return row;
  }

  function renderConditionGroupBox(
    group: CustomFieldConditionGroup,
    depth: number,
    path: string,
    canManage: boolean,
    onRemove?: () => void,
  ): HTMLElement {
    const disabled = !canManage || busy;
    const box = h("div", {
      class: "prood-automation-condition-group",
      "data-depth": String(depth),
      "data-testid": `automation-condition-group-${path}`,
    });
    const head = h("div", { class: "prood-automation-condition-group-head" });
    const combSel = renderSelect(
      `auto-cond-comb-${path}`,
      `automation-condition-combinator-${path}`,
      group.combinator,
      [
        { value: "and", label: t("automation.conditions.and") },
        { value: "or", label: t("automation.conditions.or") },
      ],
      (val) => {
        (group as { combinator: CustomFieldConditionCombinator }).combinator =
          val as CustomFieldConditionCombinator;
        clearPreviewState();
      },
      disabled,
    );
    combSel.setAttribute("aria-label", t("automation.conditions.combinator"));
    head.append(combSel);

    const fields = customFields();
    if (canManage && fields.length > 0) {
      const canAddMore = countClauses(conditionsRoot) < MAX_CUSTOM_FIELD_CONDITION_CLAUSES && !busy;
      const addClauseBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-secondary prood-btn-sm",
          "data-testid": `automation-condition-add-${path}`,
          disabled: !canAddMore,
        },
        t("automation.conditions.addClause"),
      );
      addClauseBtn.addEventListener("click", () => {
        group.conditions.push(defaultClauseForField(fields[0]!));
        clearPreviewState();
        render();
      });
      head.append(addClauseBtn);
      if (depth < MAX_CUSTOM_FIELD_CONDITION_DEPTH) {
        const addGroupBtn = h(
          "button",
          {
            class: "prood-btn prood-btn-secondary prood-btn-sm",
            "data-testid": `automation-condition-add-group-${path}`,
            disabled: !canAddMore,
          },
          t("automation.conditions.addGroup"),
        );
        addGroupBtn.addEventListener("click", () => {
          group.conditions.push({
            combinator: group.combinator === "and" ? "or" : "and",
            conditions: [defaultClauseForField(fields[0]!)],
          });
          clearPreviewState();
          render();
        });
        head.append(addGroupBtn);
      }
    }
    if (canManage && onRemove) {
      const rmBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-ghost prood-btn-sm",
          disabled: busy,
        },
        t("automation.conditions.remove"),
      );
      rmBtn.addEventListener("click", onRemove);
      head.append(rmBtn);
    }
    box.append(head);

    group.conditions.forEach((child, idx) => {
      const childPath = `${path}-${idx}`;
      const removeChild = () => {
        group.conditions.splice(idx, 1);
        if (conditionsRoot && conditionsRoot.conditions.length === 0) {
          conditionsRoot = null;
        }
        clearPreviewState();
        render();
      };
      if ("combinator" in child) {
        box.append(
          renderConditionGroupBox(child, depth + 1, childPath, canManage, removeChild),
        );
      } else {
        box.append(
          renderConditionClauseRow(child, childPath, canManage, removeChild),
        );
      }
    });
    return box;
  }

  function renderConditionsEditor(canManage: boolean): HTMLElement {
    const fs = h(
      "fieldset",
      {
        class: "prood-automation-fieldset",
        "data-testid": "automation-conditions",
      },
      h(
        "legend",
        { class: "prood-automation-legend" },
        t("automation.conditions.heading"),
        h("span", { class: "prood-automation-hint" }, t("automation.conditions.hint")),
      ),
    );
    const fields = customFields();
    if (fields.length === 0) {
      fs.append(
        h("p", { class: "prood-automation-hint" }, t("automation.cf.noFields")),
      );
      return fs;
    }
    if (conditionsRoot && conditionsRoot.conditions.length > 0) {
      fs.append(
        renderConditionGroupBox(conditionsRoot, 1, "root", canManage, () => {
          conditionsRoot = null;
          clearPreviewState();
          render();
        }),
      );
    } else if (canManage) {
      const addFirst = h(
        "button",
        {
          class: "prood-btn prood-btn-secondary prood-btn-sm",
          "data-testid": "automation-condition-add-root",
          disabled: busy,
        },
        t("automation.conditions.addClause"),
      );
      addFirst.addEventListener("click", () => {
        conditionsRoot = {
          combinator: "and",
          conditions: [defaultClauseForField(fields[0]!)],
        };
        clearPreviewState();
        render();
      });
      fs.append(addFirst);
    }
    return fs;
  }

  function renderCompoundEditor(canManage: boolean): HTMLElement {
    const fieldset = h(
      "fieldset",
      {
        class: "prood-automation-fieldset",
        "data-testid": "automation-compound-section",
      },
      h("legend", { class: "prood-automation-legend" }, t("automation.compound.heading")),
    );

    const hint = h(
      "span",
      { class: "prood-automation-hint" },
      t("automation.compound.hint", { max: MAX_COMPOUND_ACTIONS }),
    );
    fieldset.querySelector("legend")!.append(hint);

    const list = h("div", {
      class: "prood-automation-compound-list",
      "data-testid": "automation-compound-list",
    });

    compoundActions.forEach((action, idx) => {
      const card = h("div", {
        class: "prood-automation-compound-card",
        "data-testid": `automation-compound-item-${idx}`,
      });
      const cardHeader = h(
        "div",
        { class: "prood-automation-compound-header" },
        h(
          "strong",
          { class: "prood-automation-compound-type" },
          t(`automation.compound.type.${action.type}`),
        ),
      );
      if (canManage) {
        const moveControls = h("div", { class: "prood-automation-compound-controls" });
        const upBtn = h(
          "button",
          {
            class: "prood-btn prood-btn-ghost prood-btn-sm",
            "data-testid": `automation-compound-up-${idx}`,
            "aria-label": t("automation.compound.moveUp", { index: idx + 1 }),
            disabled: busy || idx === 0,
          },
          "↑",
        );
        upBtn.addEventListener("click", () => {
          if (idx <= 0) return;
          const next = [...compoundActions];
          const [item] = next.splice(idx, 1);
          next.splice(idx - 1, 0, item!);
          compoundActions = next;
          clearPreviewState();
          render();
          root
            .querySelector<HTMLButtonElement>(
              `[data-testid="automation-compound-up-${Math.max(0, idx - 1)}"]`,
            )
            ?.focus();
        });
        const downBtn = h(
          "button",
          {
            class: "prood-btn prood-btn-ghost prood-btn-sm",
            "data-testid": `automation-compound-down-${idx}`,
            "aria-label": t("automation.compound.moveDown", { index: idx + 1 }),
            disabled: busy || idx >= compoundActions.length - 1,
          },
          "↓",
        );
        downBtn.addEventListener("click", () => {
          if (idx >= compoundActions.length - 1) return;
          const next = [...compoundActions];
          const [item] = next.splice(idx, 1);
          next.splice(idx + 1, 0, item!);
          compoundActions = next;
          clearPreviewState();
          render();
          root
            .querySelector<HTMLButtonElement>(
              `[data-testid="automation-compound-down-${Math.min(compoundActions.length - 1, idx + 1)}"]`,
            )
            ?.focus();
        });
        const removeBtn = h(
          "button",
          {
            class: "prood-btn prood-btn-ghost prood-btn-sm",
            "data-testid": `automation-compound-remove-${idx}`,
            disabled: busy,
          },
          t("automation.compound.remove"),
        );
        removeBtn.addEventListener("click", () => {
          compoundActions = compoundActions.filter((_, i) => i !== idx);
          clearPreviewState();
          render();
        });
        moveControls.append(upBtn, downBtn, removeBtn);
        cardHeader.append(moveControls);
      }
      card.append(cardHeader);

      if (action.type === "set_custom_field") {
        const cfSelectId = `auto-compound-cf-${idx}`;
        const fields = customFields();
        const selectedCf = findCustomField(action.fieldId);
        card.append(
          h("label", { for: cfSelectId, class: "prood-automation-label" }, t("automation.cf.triggerField")),
          renderSelect(
            cfSelectId,
            `automation-compound-cf-field-${idx}`,
            action.fieldId,
            fields.map((f) => ({ value: f.id, label: `${f.name} (${f.fieldType})` })),
            (val) => {
              const nextCf = findCustomField(val);
              action.fieldId = val;
              action.value = defaultValueForField(nextCf);
              action.dateMode =
                nextCf?.fieldType === "date" ? "relative" : "fixed";
              clearPreviewState();
              render();
            },
            !canManage || busy,
          ),
          h("label", { for: `auto-compound-cf-val-${idx}`, class: "prood-automation-label" }, t("automation.action.value")),
          renderTypedCfActionValue(
            `auto-compound-cf-val-${idx}`,
            `automation-compound-cf-value-${idx}`,
            selectedCf,
            action.value,
            action.dateMode,
            !canManage || busy,
            (nextVal, nextMode) => {
              action.value = nextVal;
              action.dateMode = nextMode;
            },
          ),
        );
      } else if (action.type === "set_completion") {
        const id = `auto-compound-completion-${idx}`;
        card.append(
          h("label", { for: id, class: "prood-automation-label" }, t("automation.field.completed")),
          renderSelect(id, `automation-compound-completion-${idx}`, String(action.completed), completionOptions(),
            (val) => {
              action.completed = val === "true";
              clearPreviewState();
              render();
            }, !canManage || busy),
        );
      } else if (action.type === "set_status") {
        const stId = `auto-compound-status-${idx}`;
        card.append(
          h("label", { for: stId, class: "prood-automation-label" }, t("automation.field.status")),
          renderSelect(
            stId,
            `automation-compound-status-${idx}`,
            action.statusId ?? "__null__",
            buildOptionItemsForField("statusId", false, false),
            (val) => {
              action.statusId = val === "__null__" ? null : val;
              clearPreviewState();
              render();
            },
            !canManage || busy,
          ),
        );
      } else if (action.type === "set_assignee") {
        const asId = `auto-compound-assignee-${idx}`;
        card.append(
          h("label", { for: asId, class: "prood-automation-label" }, t("automation.field.assignee")),
          renderSelect(
            asId,
            `automation-compound-assignee-${idx}`,
            action.assigneeId ?? "__null__",
            buildOptionItemsForField("assigneeId", false, false),
            (val) => {
              action.assigneeId = val === "__null__" ? null : val;
              clearPreviewState();
            },
            !canManage || busy,
          ),
        );
      } else if (action.type === "move_section") {
        const secId = `auto-compound-section-${idx}`;
        const secOptions = [
          { value: "__null__", label: t("automation.value.none") },
          ...(studioOptions?.sections ?? []).map((s) => ({
            value: s.id,
            label: s.name,
          })),
        ];
        card.append(
          h("label", { for: secId, class: "prood-automation-label" }, t("automation.compound.targetSection")),
          renderSelect(
            secId,
            `automation-compound-section-${idx}`,
            action.sectionId ?? "__null__",
            secOptions,
            (val) => {
              action.sectionId = val === "__null__" ? null : val;
              clearPreviewState();
            },
            !canManage || busy,
          ),
        );
      } else if (action.type === "notify_user") {
        const recId = `auto-compound-notify-rec-${idx}`;
        const msgId = `auto-compound-notify-msg-${idx}`;
        const recOptions = [
          { value: "assignee", label: t("automation.compound.notifyAssignee") },
          ...(studioOptions?.members ?? []).map((m) => ({
            value: m.id,
            label: m.name,
          })),
        ];
        const msgInput = h("textarea", {
          id: msgId,
          class: "prood-input prood-automation-textarea",
          rows: 2,
          maxlength: 500,
          placeholder: t("automation.compound.notifyPlaceholder"),
          "data-testid": `automation-compound-notify-message-${idx}`,
          disabled: !canManage || busy,
        });
        msgInput.value = action.message;
        msgInput.addEventListener("input", () => {
          action.message = msgInput.value;
          clearPreviewState();
        });
        card.append(
          h("label", { for: recId, class: "prood-automation-label" }, t("automation.compound.notifyRecipient")),
          renderSelect(
            recId,
            `automation-compound-notify-recipient-${idx}`,
            action.recipient,
            recOptions,
            (val) => {
              action.recipient = val;
              clearPreviewState();
            },
            !canManage || busy,
          ),
          h("label", { for: msgId, class: "prood-automation-label" }, t("automation.compound.notifyMessage")),
          msgInput,
        );
      } else if (action.type === "add_comment") {
        const inputId = `auto-compound-comment-${idx}`;
        const textarea = h("textarea", {
          id: inputId,
          class: "prood-input prood-automation-textarea",
          rows: 2,
          maxlength: 4000,
          placeholder: t("automation.compound.commentPlaceholder"),
          "data-testid": `automation-compound-comment-body-${idx}`,
          disabled: !canManage || busy,
        });
        textarea.value = action.body;
        textarea.addEventListener("input", () => {
          action.body = textarea.value;
          clearPreviewState();
        });
        card.append(
          h("label", { for: inputId, class: "prood-automation-label" }, t("automation.compound.commentBody")),
          textarea,
        );
      } else if (action.type === "create_subtask") {
        const titleId = `auto-compound-subtask-title-${idx}`;
        const titleInput = h("input", {
          id: titleId,
          type: "text",
          class: "prood-input",
          maxlength: 240,
          placeholder: t("automation.compound.subtaskTitlePlaceholder"),
          "data-testid": `automation-compound-subtask-title-${idx}`,
          disabled: !canManage || busy,
        });
        titleInput.value = action.title;
        titleInput.addEventListener("input", () => {
          action.title = titleInput.value;
          clearPreviewState();
        });

        const assigneeId = `auto-compound-subtask-assignee-${idx}`;
        const assigneeSelect = renderSelect(
          assigneeId,
          `automation-compound-subtask-assignee-${idx}`,
          action.assigneeId ?? "__null__",
          buildOptionItemsForField("assigneeId", false, false),
          (val) => {
            action.assigneeId = val === "__null__" ? null : val;
            clearPreviewState();
          },
          !canManage || busy,
        );

        const statusId = `auto-compound-subtask-status-${idx}`;
        const statusSelect = renderSelect(
          statusId,
          `automation-compound-subtask-status-${idx}`,
          action.statusId ?? "__null__",
          buildOptionItemsForField("statusId", false, false),
          (val) => {
            action.statusId = val === "__null__" ? null : val;
            clearPreviewState();
            render();
          },
          !canManage || busy,
        );

        card.append(
          h("label", { for: titleId, class: "prood-automation-label" }, t("automation.compound.subtaskTitle")),
          titleInput,
          h(
            "div",
            { class: "prood-automation-row-2" },
            h(
              "div",
              { class: "prood-automation-field" },
              h("label", { for: statusId, class: "prood-automation-label" }, t("automation.compound.subtaskStatus")),
              statusSelect,
            ),
            h(
              "div",
              { class: "prood-automation-field" },
              h("label", { for: assigneeId, class: "prood-automation-label" }, t("automation.compound.subtaskAssignee")),
              assigneeSelect,
            ),
          ),
        );
      } else if (action.type === "request_approval") {
        const approverId = `auto-compound-approver-${idx}`;
        const approverOptions = (studioOptions?.members ?? [])
          .filter((m) => m.id !== currentUserId)
          .map((m) => ({ value: m.id, label: m.name }));
        if (approverOptions.length === 0) {
          approverOptions.push({
            value: "",
            label: t("automation.compound.noApprover"),
          });
        }
        const approverSelect = renderSelect(
          approverId,
          `automation-compound-approver-${idx}`,
          action.approverUserId,
          approverOptions,
          (val) => {
            action.approverUserId = val;
            clearPreviewState();
          },
          !canManage || busy,
        );

        const noteId = `auto-compound-approval-note-${idx}`;
        const noteInput = h("input", {
          id: noteId,
          type: "text",
          class: "prood-input",
          maxlength: 500,
          placeholder: t("automation.compound.approvalNotePlaceholder"),
          "data-testid": `automation-compound-approval-note-${idx}`,
          disabled: !canManage || busy,
        });
        noteInput.value = action.note;
        noteInput.addEventListener("input", () => {
          action.note = noteInput.value;
          clearPreviewState();
        });

        card.append(
          h("label", { for: approverId, class: "prood-automation-label" }, t("automation.compound.approver")),
          approverSelect,
          h("label", { for: noteId, class: "prood-automation-label" }, t("automation.compound.approvalNote")),
          noteInput,
        );
      } else if (action.type === "create_note") {
        const titleId = `auto-compound-note-title-${idx}`;
        const titleInput = h("input", {
          id: titleId,
          type: "text",
          class: "prood-input",
          maxlength: 200,
          placeholder: t("automation.compound.noteTitlePlaceholder"),
          "data-testid": `automation-compound-note-title-${idx}`,
          disabled: !canManage || busy,
        });
        titleInput.value = action.title;
        titleInput.addEventListener("input", () => {
          action.title = titleInput.value;
          clearPreviewState();
        });

        const bodyId = `auto-compound-note-body-${idx}`;
        const bodyInput = h("textarea", {
          id: bodyId,
          class: "prood-input prood-automation-textarea",
          rows: 2,
          maxlength: 16000,
          placeholder: t("automation.compound.noteBodyPlaceholder"),
          "data-testid": `automation-compound-note-body-${idx}`,
          disabled: !canManage || busy,
        });
        bodyInput.value = action.body;
        bodyInput.addEventListener("input", () => {
          action.body = bodyInput.value;
          clearPreviewState();
        });

        card.append(
          h("label", { for: titleId, class: "prood-automation-label" }, t("automation.compound.noteTitle")),
          titleInput,
          h("label", { for: bodyId, class: "prood-automation-label" }, t("automation.compound.noteBody")),
          bodyInput,
        );
      }
      list.append(card);
    });
    fieldset.append(list);

    if (canManage) {
      const canAdd = compoundActions.length < MAX_COMPOUND_ACTIONS && !busy;
      const writesCompletion = actionField === "completed" || compoundActions.some(a => a.type === "set_completion");
      const requestsApproval = compoundActions.some(a => a.type === "request_approval");
      const addRow = h("div", { class: "prood-automation-add-row" });
      const addButtons: Array<{
        testId: string;
        label: string;
        disabled?: boolean;
        create: () => AutomationCompoundActionDraft;
      }> = [
        {
          testId: "automation-add-set-cf",
          label: t("automation.compound.addSetCustomField"),
          create: () => {
            const first = customFields()[0];
            return {
              type: "set_custom_field",
              fieldId: first?.id ?? "",
              value: defaultValueForField(first),
              dateMode: first?.fieldType === "date" ? "relative" : "fixed",
            };
          },
        },
        {
          testId: "automation-add-set-completion",
          label: t("automation.compound.addSetCompletion"),
          disabled: writesCompletion || requestsApproval,
          create: () => ({ type: "set_completion", completed: true }),
        },
        {
          testId: "automation-add-set-status",
          label: t("automation.compound.addSetStatus"),
          create: () => ({
            type: "set_status",
            statusId: studioOptions?.statuses[0]?.id ?? null,
          }),
        },
        {
          testId: "automation-add-set-assignee",
          label: t("automation.compound.addSetAssignee"),
          create: () => ({
            type: "set_assignee",
            assigneeId: studioOptions?.members[0]?.id ?? null,
          }),
        },
        {
          testId: "automation-add-move-section",
          label: t("automation.compound.addMoveSection"),
          create: () => ({
            type: "move_section",
            sectionId: studioOptions?.sections?.[0]?.id ?? null,
          }),
        },
        {
          testId: "automation-add-notify-user",
          label: t("automation.compound.addNotifyUser"),
          create: () => ({
            type: "notify_user",
            recipient: "assignee",
            message: "",
          }),
        },
        {
          testId: "automation-add-comment",
          label: t("automation.compound.addComment"),
          create: () => ({ type: "add_comment", body: "" }),
        },
        {
          testId: "automation-add-subtask",
          label: t("automation.compound.addSubtask"),
          create: () => ({
            type: "create_subtask",
            title: "",
            assigneeId: null,
            statusId: null,
          }),
        },
        {
          testId: "automation-add-approval",
          disabled: writesCompletion,
          label: t("automation.compound.addApproval"),
          create: () => ({
            type: "request_approval",
            approverUserId:
              (studioOptions?.members ?? []).find((m) => m.id !== currentUserId)
                ?.id ?? "",
            note: "",
          }),
        },
        {
          testId: "automation-add-note",
          label: t("automation.compound.addNote"),
          create: () => ({ type: "create_note", title: "", body: "" }),
        },
      ];
      for (const spec of addButtons) {
        const btn = h(
          "button",
          {
            class: "prood-btn prood-btn-secondary prood-btn-sm",
            "data-testid": spec.testId,
            disabled: !canAdd || !!spec.disabled,
          },
          spec.label,
        );
        btn.addEventListener("click", () => {
          if (compoundActions.length >= MAX_COMPOUND_ACTIONS) return;
          compoundActions = [...compoundActions, spec.create()];
          clearPreviewState();
          render();
          root.querySelector<HTMLElement>(
            ".prood-automation-compound-card:last-child :is(input, textarea, select):enabled",
          )?.focus();
        });
        addRow.append(btn);
      }
      fieldset.append(addRow);
    }

    return fieldset;
  }

  function renderReviewPanels(): HTMLElement {
    const container = h("div", {
      class: "prood-automation-review-panels",
      "data-testid": "automation-review-panels",
    });

    // 1. Dry-run panel
    const dryRunCard = h(
      "section",
      {
        class: "prood-automation-card",
        "data-testid": "automation-dry-run-panel",
        "aria-label": t("automation.dryRun.heading"),
      },
      h("h3", { class: "prood-automation-card-title" }, t("automation.dryRun.heading")),
    );
    if (simulationResult) {
      const reasons = new Map([
        ["eligible", t("automation.dryRun.eligible")],
        ["approval_pending", t("automation.completion.pending")],
        ["unchanged", t("automation.dryRun.unchanged")],
        ["trigger-or-condition", t("automation.dryRun.condition")],
        ["condition", t("automation.dryRun.condition")],
        ["stale-or-condition", t("automation.dryRun.stale")],
        ["broken_field_reference", t("automation.dryRun.broken_field_reference")],
        ["permission", t("automation.dryRun.permission")],
        ["http_executor_unconfigured", t("automation.dryRun.http")],
      ]);
      const rawStatus = `${simulationResult.status} (${simulationResult.reason})`;
      dryRunCard.append(
        h(
          "p",
          { class: "prood-automation-badge-row" },
          h(
            "span",
            {
              class: "prood-automation-badge prood-automation-badge-info",
              "data-testid": "automation-dry-run-zero-writes",
            },
            t("automation.dryRun.zeroWrites"),
          ),
          h(
            "span",
            {
              class: `prood-automation-badge prood-automation-badge-${simulationResult.status === "prepared" ? "ok" : simulationResult.status === "denied" ? "danger" : "neutral"}`,
              "data-testid": "automation-dry-run-status",
              title: rawStatus,
            },
            reasons.get(simulationResult.reason) ?? rawStatus,
          ),
        ),
      );
      if (simulationResult.actions && simulationResult.actions.length > 0) {
        const ul = h("ul", { class: "prood-automation-action-list" });
        const completionDiff = simulationResult.beforeAfterDiff?.find(row => row.target === "completed");
        for (const act of simulationResult.actions) {
          const completion = act.type === "set_completion" ||
            (act.type === "update_task" && simulationResult.field === "completed");
          ul.append(
            h(
              "li",
              {
                class: "prood-automation-action-item",
                "data-testid": `automation-sim-action-${act.type}`,
              },
              h(
                "span",
                {
                  class: `prood-automation-badge prood-automation-badge-${act.status === "would_apply" ? "ok" : act.status === "denied" ? "danger" : "neutral"}`,
                },
                t("automation.dryRun." + act.status),
              ),
              h("strong", {}, ` ${t(`automation.actionType.${act.type}`)}: `),
              h("span", {}, completion && completionDiff
                ? `${completionState(completionDiff.before)} → ${completionState(completionDiff.after)}`
                : act.summary),
            ),
          );
        }
        dryRunCard.append(ul);
      }
      if (simulationResult.referenceDate || (simulationResult.conditionTrace && simulationResult.conditionTrace.length > 0)) {
        const traceSection = h("div", {
          "data-testid": "automation-condition-trace",
        });
        if (simulationResult.referenceDate) {
          traceSection.append(
            h(
              "p",
              { class: "prood-automation-meta" },
              t("automation.conditions.referenceDate", {
                date: simulationResult.referenceDate,
              }),
            ),
          );
        }
        if (simulationResult.conditionTrace && simulationResult.conditionTrace.length > 0) {
          const traceList = h("ul", { class: "prood-automation-trace-list" });
          for (const entry of simulationResult.conditionTrace) {
            const label = entry.fieldName ?? entry.fieldId;
            const actualStr =
              entry.actual === null
                ? "∅"
                : Array.isArray(entry.actual)
                  ? `[${entry.actual.join(", ")}]`
                  : String(entry.actual);
            traceList.append(
              h(
                "li",
                { class: "prood-automation-trace-item" },
                h(
                  "span",
                  {
                    class: `prood-automation-badge prood-automation-badge-${entry.matched ? "ok" : "neutral"}`,
                  },
                  entry.matched ? "✓" : "✗",
                ),
                h("strong", {}, label),
                h("span", {}, t(`automation.conditions.op.${entry.op}`)),
                h("span", { class: "prood-automation-meta" }, `(${actualStr})`),
              ),
            );
          }
          traceSection.append(traceList);
        }
        dryRunCard.append(traceSection);
      }
      if (
        simulationResult.beforeAfterDiff &&
        simulationResult.beforeAfterDiff.length > 0
      ) {
        const diffTable = h(
          "table",
          {
            class: "prood-automation-diff-table",
            "data-testid": "automation-dry-run-diff",
          },
          h("caption", { class: "visually-hidden" }, t("automation.dryRun.diffCaption")),
          h(
            "thead",
            {},
            h(
              "tr",
              {},
              h("th", { scope: "col" }, t("automation.dryRun.colField")),
              h("th", { scope: "col" }, t("automation.dryRun.colBefore")),
              h("th", { scope: "col" }, t("automation.dryRun.colAfter")),
              h("th", { scope: "col" }, t("automation.dryRun.colStatus")),
            ),
          ),
        );
        const tbody = h("tbody");
        for (const row of simulationResult.beforeAfterDiff) {
          tbody.append(
            h(
              "tr",
              {},
              h("th", { scope: "row" }, row.target === "completed" ? t("automation.field.completed") : row.label),
              h("td", {}, row.target === "completed" ? completionState(row.before) : row.before ?? "∅"),
              h("td", {}, row.target === "completed" ? completionState(row.after) : row.after ?? "∅"),
              h(
                "td",
                {},
                h(
                  "span",
                  {
                    class: `prood-automation-badge prood-automation-badge-${row.changed ? "ok" : "neutral"}`,
                  },
                  row.changed
                    ? t("automation.dryRun.changed")
                    : t("automation.dryRun.unchanged"),
                ),
              ),
            ),
          );
        }
        diffTable.append(tbody);
        dryRunCard.append(diffTable);
      }
      if (
        simulationResult.plannedNotifications !== undefined &&
        simulationResult.plannedNotifications > 0
      ) {
        dryRunCard.append(
          h(
            "p",
            { class: "prood-automation-meta" },
            t("automation.dryRun.plannedNotifications", {
              count: simulationResult.plannedNotifications,
            }),
          ),
        );
      }
      container.append(dryRunCard);
    }

    // 2. Phase 9 Impact Diff panel
    const impactCard = h(
      "section",
      {
        class: "prood-automation-card",
        "data-testid": "automation-impact-panel",
        "aria-label": t("automation.impact.heading"),
      },
      h("h3", { class: "prood-automation-card-title" }, t("automation.impact.heading")),
    );
    if (previewData && previewSignature) {
      const info = h("details", { class: "prood-automation-meta" },
        h("summary", {}, t("automation.impact.details")),
        h(
          "p",
          { class: "prood-automation-meta" },
          previewData.connected
            ? t("automation.impact.connected", {
                workflowId: previewData.workflowId,
                revision: previewData.activeRevision ?? 0,
              })
            : t("automation.impact.standalone", {
                workflowId: previewData.workflowId,
              }),
        ),
      );
      if (previewData.review) {
        info.append(
          h(
            "p",
            {
              class: "prood-automation-digest",
              "data-testid": "automation-review-digest",
              title: previewData.review,
            },
            t("automation.impact.reviewDigest", {
              digest: previewData.review.slice(0, 16),
            }),
          ),
        );
      }
      const changes = previewData.changes ?? [];
      if (changes.length === 0) {
        impactCard.append(
          h("p", { class: "prood-automation-empty" }, t("automation.impact.noChanges")),
        );
      } else {
        const ul = h("ul", { class: "prood-automation-change-list" });
        for (const ch of changes) {
          ul.append(
            h(
              "li",
              { class: "prood-automation-change-item" },
              h("span", { class: "prood-automation-badge prood-automation-badge-neutral" }, ch.kind),
              h("strong", {}, ` ${ch.target}: `),
              h("span", {}, ch.summary),
            ),
          );
        }
        impactCard.append(ul);
      }
      impactCard.append(info);
      container.append(impactCard);
    }

    // 3. Phase 10 HTTP Grant pre-check panel
    const grantsCard = h(
      "section",
      {
        class: "prood-automation-card",
        "data-testid": "automation-grants-panel",
        "aria-label": t("automation.grants.heading"),
      },
      h("h3", { class: "prood-automation-card-title" }, t("automation.grants.heading")),
    );
    const grants = previewData?.httpGrants;
    if (grants) {
      grantsCard.append(
        h(
          "p",
          { class: "prood-automation-badge-row" },
          h(
            "span",
            {
              class: `prood-automation-badge ${grants.blocked ? "prood-automation-badge-danger" : "prood-automation-badge-ok"}`,
              "data-testid": "automation-grants-status",
            },
            grants.blocked
              ? t("automation.grants.blocked")
              : t("automation.grants.ready"),
          ),
        ),
      );
      if (grants.issues.length > 0) {
        const ul = h("ul", { class: "prood-automation-grant-list" });
        for (const issue of grants.issues) {
          ul.append(
            h(
              "li",
              { class: "prood-automation-grant-item" },
              h(
                "span",
                { class: "prood-automation-badge prood-automation-badge-danger" },
                issue.grantStatus,
              ),
              h("strong", {}, ` ${issue.method} ${issue.destination}`),
              issue.credentialRefs && issue.credentialRefs.length > 0
                ? h("span", {}, ` (${issue.credentialRefs.join(", ")})`)
                : null,
            ),
          );
        }
        grantsCard.append(ul);
      }
      container.append(grantsCard);
    }

    return container;
  }

  // Receipts also accompany skipped runs, task updates and decisions.
  // Only application and undo represent an actual transition.
  function historyTransition(entry: AutomationHistoryEntryDto, before: string, after: string): string {
    if (entry.event === "automation.applied") return `${before} → ${after}`;
    if (entry.event === "automation.undo") return `${after} → ${before}`;
    return "";
  }

  function historyCompletion(entry: AutomationHistoryEntryDto): string {
    const change = entry.effects?.completionChange;
    if (!change) return "";
    const before = completionState(String(change.before !== null));
    const after = completionState(String(change.after !== null));
    return historyTransition(entry, before, after);
  }

  function historyTaskField(entry: AutomationHistoryEntryDto, field: AutomationTaskField): string {
    // A compound action can overwrite the primary value or restore its original value.
    const extra = field === "statusId" ? entry.effects?.statusChange : entry.effects?.assigneeChange;
    const before = entry.field === field ? entry.before : extra?.before;
    const after = extra ? extra.after : entry.field === field ? entry.after : undefined;
    if (before === undefined || after === undefined || before === after) return "";
    const options = field === "statusId" ? studioOptions?.statuses : studioOptions?.members;
    const label = (id: string | null) => id === null
      ? t(field === "statusId" ? "automation.value.none" : "automation.value.unassigned")
      : options?.find(option => option.id === id)?.name ?? id;
    return historyTransition(entry, label(before), label(after));
  }

  function historyCustomFields(entry: AutomationHistoryEntryDto) {
    const changes = new Map<string, { before: string | null; after: string | null }>();
    const primary = entry.field === "customField" ? entry.customFieldId : undefined;
    if (primary && entry.before !== undefined && entry.after !== undefined) {
      changes.set(primary, { before: entry.before, after: entry.after });
    }
    // Match the serialized primary values and count each additional field only once.
    const display = (value: CustomFieldValue | null) =>
      value === null || typeof value === "string" ? value : JSON.stringify(value);
    for (const change of entry.effects?.customFieldChanges ?? []) {
      const prior = changes.get(change.fieldId);
      changes.set(change.fieldId, {
        before: prior ? prior.before : display(change.before),
        after: display(change.after),
      });
    }
    let diff = "";
    let additional = 0;
    for (const [id, { before, after }] of changes) {
      if (before === after) continue;
      if (id === primary) {
        const transition = historyTransition(entry, before ?? "∅", after ?? "∅");
        if (transition) diff = `${findCustomField(id)?.name ?? id}: ${transition}`;
      } else {
        additional++;
      }
    }
    return { diff, additional };
  }

  function renderHistoryPanel(): HTMLElement {
    const panel = h(
      "section",
      {
        class: "prood-automation-card prood-automation-history",
        "data-testid": "automation-history-panel",
        "aria-label": t("automation.history.heading"),
      },
    );

    const filterRow = h("div", { class: "prood-automation-history-toolbar" });
    const filterId = "auto-history-task-filter";
    const taskOptions = [
      { value: "", label: t("automation.history.allRuleEvents") },
      ...(studioOptions?.tasks ?? []).map((task) => ({
        value: task.id,
        label: task.name,
      })),
    ];
    const filterSelect = renderSelect(
      filterId,
      "automation-history-task-filter",
      historyTaskFilter,
      taskOptions,
      (val) => {
        historyTaskFilter = val;
        historyLoading = true;
        render();
        void refreshHistory();
      },
      busy,
    );
    const refreshBtn = h(
      "button",
      {
        class: "prood-btn prood-btn-ghost prood-btn-sm",
        "data-testid": "automation-history-refresh",
        disabled: busy,
      },
      t("automation.history.refresh"),
    );
    refreshBtn.addEventListener("click", () => {
      historyLoading = true;
      render();
      void refreshHistory();
    });
    filterRow.append(
      h("label", { for: filterId, class: "prood-automation-label" }, t("automation.history.filterTask")),
      filterSelect,
      refreshBtn,
    );
    panel.append(filterRow);

    if (historyLoading || historyError || historyEntries.length === 0) {
      const key = historyLoading ? "loading" : historyError ? "error" : "empty";
      panel.append(
        h("p", { class: "prood-automation-empty", role: "status" }, t(`automation.history.${key}`)),
      );
      return panel;
    }

    const list = h("ul", {
      class: "prood-automation-history-list",
      "data-testid": "automation-history-list",
    });
    const tasks = new Map(studioOptions?.tasks.map((task) => [task.id, task.name]));
    const events = new Map([
      ["task.updated", t("automation.history.updated")],
      ["task.created", t("automation.history.created")],
      ["automation.rule.publish", t("automation.history.published")],
      ["automation.rule.stop", t("automation.history.stopped")],
      ["automation.rule.resume", t("automation.history.resumed")],
      ["automation.notification.sent", t("automation.history.notified")],
      ["automation.applied", t("automation.history.applied")],
      ["automation.denied", t("automation.history.denied")],
      ["automation.skipped", t("automation.history.skipped")],
      ["automation.keep", t("automation.history.kept")],
      ["automation.undo", t("automation.history.undone")],
      ["automation.pending", t("automation.history.pending")],
      ["automation.dispatch_unknown", t("automation.history.dispatchUnknown")],
      ["automation.dispatch_failed", t("automation.history.dispatchFailed")],
      ["automation.prepared", t("automation.history.prepared")],
    ]);
    const dateFormat = new Intl.DateTimeFormat(options.locale || document.documentElement.lang || undefined, {
      year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
    });
    for (const entry of historyEntries) {
      const date = new Date(entry.at);
      const task = entry.task && tasks.get(entry.task);
      const li = h("li", { class: "prood-automation-history-item" });
      const top = h(
        "div",
        { class: "prood-automation-history-top" },
        h("span", { title: entry.event }, events.get(entry.event) ?? entry.event),
        task ? h("strong", {}, task) : null,
        entry.rule
          ? h("strong", {}, `${entry.rule}${entry.revision !== null ? ` #${entry.revision}` : ""}`)
          : null,
        h("time", { class: "prood-automation-meta", datetime: entry.at, title: entry.at },
          Number.isNaN(date.valueOf()) ? entry.at : dateFormat.format(date)),
      );
      li.append(top);

      const completionDiff = historyCompletion(entry);
      const statusDiff = historyTaskField(entry, "statusId");
      const assigneeDiff = historyTaskField(entry, "assigneeId");
      const customFields = historyCustomFields(entry);
      if (entry.reason || entry.decision || entry.before !== undefined || entry.after !== undefined) {
        const reasonLabels = new Map([
          ["cycle", t("automation.reason.cycle")],
          ["stale-or-condition", t("automation.dryRun.stale")],
          ["approval_pending", t("automation.completion.pending")],
          ["cycle_depth_exceeded", t("automation.reason.cycle_depth_exceeded")],
          ["broken_field_reference", t("automation.reason.broken_field_reference")],
          ["condition", t("automation.reason.condition")],
        ]);
        const reasonText = entry.reason
          ? (reasonLabels.get(entry.reason) ?? entry.reason)
          : "";
        let diffText = "";
        if (entry.field === "statusId") {
          if (statusDiff) diffText = `${t("automation.field.status")} · ${statusDiff}`;
        } else if (entry.field === "assigneeId") {
          if (assigneeDiff) diffText = `${t("automation.field.assignee")} · ${assigneeDiff}`;
        } else if (entry.field === "completed") {
          if (completionDiff) diffText = `${t("automation.field.completed")} · ${completionDiff}`;
        } else if (entry.field === "customField") {
          diffText = customFields.diff;
        }
        const line = [
          diffText,
          reasonText ? `${t("automation.history.reason")}: ${reasonText}` : "",
          entry.decision ? `${t("automation.history.decision")}: ${entry.decision}` : "",
        ]
          .filter(Boolean)
          .join(" · ");
        if (line) {
          li.append(h("p", { class: "prood-automation-meta" }, line));
        }
      }
      if (entry.diagnostic) {
        li.append(
          h(
            "p",
            {
              class: "prood-automation-diag",
              "data-testid": "automation-history-diagnostic",
            },
            t(entry.diagnostic.safeNextAction),
          ),
        );
      }

      if (entry.effects) {
        const badges: HTMLElement[] = [];
        const applied = entry.event === "automation.applied";
        if ((applied || entry.event === "automation.undo") && customFields.additional > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.customFields", {
                count: customFields.additional,
              }),
            ),
          );
        }
        if (entry.field !== "completed" && completionDiff) {
          badges.push(h("span", { class: "prood-automation-badge prood-automation-badge-neutral" }, completionDiff));
        }
        if (entry.field !== "statusId" && statusDiff) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              `${t("automation.field.status")} · ${statusDiff}`,
            ),
          );
        }
        if (entry.field !== "assigneeId" && assigneeDiff) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              `${t("automation.field.assignee")} · ${assigneeDiff}`,
            ),
          );
        }
        if (applied && entry.effects.commentIds.length > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.comments", { count: entry.effects.commentIds.length }),
            ),
          );
        }
        if (applied && entry.effects.subtaskIds.length > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.subtasks", { count: entry.effects.subtaskIds.length }),
            ),
          );
        }
        if (applied && entry.effects.approvalIds.length > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.approvals", { count: entry.effects.approvalIds.length }),
            ),
          );
        }
        if (applied && entry.effects.noteIds.length > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.notes", { count: entry.effects.noteIds.length }),
            ),
          );
        }
        if (entry.effects.httpDispatched && (applied || entry.event.startsWith("automation.http."))) {
          const httpFailed = entry.effects.httpOk === false;
          const httpDetail =
            entry.effects.httpStatus !== undefined && entry.effects.httpStatus !== null
              ? ` (${entry.effects.httpStatus})`
              : entry.effects.httpErrorCode
                ? ` (${entry.effects.httpErrorCode})`
                : "";
          badges.push(
            h(
              "span",
              {
                class: httpFailed
                  ? "prood-automation-badge prood-automation-badge-danger"
                  : "prood-automation-badge prood-automation-badge-info",
              },
              `${t("automation.effects.http")}${httpDetail}`,
            ),
          );
        }
        if (badges.length > 0) {
          li.append(h("div", { class: "prood-automation-badge-row" }, ...badges));
        }
      }

      if (entry.actions.length > 0 && studioOptions?.manage) {
        const btnRow = h("div", { class: "prood-automation-history-actions" });
        for (const actionKind of entry.actions) {
          if (actionKind !== "keep" && actionKind !== "undo") continue;
          const btn = h(
            "button",
            {
              class:
                actionKind === "undo"
                  ? "prood-btn prood-btn-secondary prood-btn-sm"
                  : "prood-btn prood-btn-ghost prood-btn-sm",
              "data-testid": `automation-history-${actionKind}-${entry.run ?? "item"}`,
              disabled: busy,
            },
            actionKind === "undo"
              ? t("automation.history.undo")
              : t("automation.history.keep"),
          );
          btn.addEventListener("click", () => {
            void runHistoryDecision(entry, actionKind);
          });
          btnRow.append(btn);
        }
        li.append(btnRow);
      }

      list.append(li);
    }
    panel.append(list);
    return panel;
  }

  let historySlot: HTMLElement | null = null;
  let realtimeDebounceTimer: ReturnType<typeof setTimeout> | null = null;

  function renderSummary(form: HTMLFormElement): HTMLElement {
    // Reuse the localized labels shown in the editor, including project-specific values.
    const label = (id: string) =>
      form.querySelector<HTMLSelectElement>("#auto-" + id)?.selectedOptions[0]?.text ?? "";
    const steps = h("ol", { class: "prood-automation-steps" });
    const step = (title: string, detail?: string) => steps.append(
      h("li", {}, h("strong", {}, title),
        detail ? h("p", { class: "prood-automation-meta" }, detail) : null),
    );
    const conditions = [];
    if (fromValue || toValue) conditions.push(label("from") + " → " + label("to"));
    if (when === "custom_field.changed" && triggerFieldId) {
      conditions.push(findCustomField(triggerFieldId)?.name ?? triggerFieldId);
    }
    const condCount = countClauses(conditionsRoot);
    if (condCount > 0) {
      conditions.push(`${t("automation.conditions.heading")}: ${condCount}`);
    }
    if (ifUnassigned) conditions.push(t("automation.summary.unassigned"));
    step(label("when"), conditions.join(" · "));
    const actionLabel =
      actionField === "customField"
        ? `${findCustomField(actionCustomFieldId)?.name ?? t("automation.field.customField")} → ${actionCustomFieldValue === null ? "∅" : isRelativeDateActionValue(actionCustomFieldValue) ? `${actionCustomFieldValue.relativeDays >= 0 ? "+" : ""}${actionCustomFieldValue.relativeDays}d` : String(actionCustomFieldValue)}`
        : label("action-field") + " → " + label("action-value");
    step(actionLabel,
      t(!applyEnabled ? "automation.summary.review" :
        reversibleEnabled ? "automation.summary.undo" : "automation.action.apply"));
    for (const action of compoundActions) {
      step(action.type === "set_completion"
        ? t(action.completed ? "automation.completion.complete" : "automation.completion.reopen")
        : t("automation.compound.type." + action.type));
    }
    const updatesCompletion = actionField === "completed" || compoundActions.some(a => a.type === "set_completion");
    if (httpEnabled) step(t("automation.http.heading"), httpMethod);
    return h("section", { class: "prood-automation-summary", "data-testid": "automation-summary" },
      h("h3", { class: "prood-automation-card-title" }, t("automation.summary.heading")),
      steps,
      updatesCompletion
        ? h("p", { class: "prood-automation-hint" }, t("automation.completion.hint"))
        : null,
    );
  }

  function render(): void {
    const activeId = root.contains(document.activeElement) ? document.activeElement?.id : "";
    const restoreFocus = () => {
      if (activeId) root.querySelector<HTMLElement>("#" + CSS.escape(activeId))?.focus({ preventScroll: true });
    };
    root.textContent = "";

    if (loading) {
      root.append(
        h(
          "div",
          { class: "prood-automation-loading", role: "status" },
          t("automation.loading"),
        ),
      );
      return;
    }

    if (loadError || !studioOptions) {
      const retryBtn = h(
        "button",
        { class: "prood-btn prood-btn-secondary" },
        t("automation.retry"),
      );
      retryBtn.addEventListener("click", () => {
        void loadAll(false);
      });
      root.append(
        h(
          "div",
          { class: "prood-automation-alert", role: "alert" },
          loadError ?? t("automation.error.load"),
        ),
        retryBtn,
      );
      return;
    }

    const canManage = studioOptions.manage;

    const title = showHistory ? "automation.history.heading"
      : canManage && !studioOptions.rules.length ? "automation.rule.create" : "automation.title";
    const header = h("header", { class: "prood-automation-header" },
      h("div", { class: "prood-automation-header-copy" },
        h("h2", { class: "prood-automation-title" }, t(title)),
        h("span", {
          class: "prood-automation-mode",
          "data-connected": String(studioOptions.draflowConnected),
          "data-testid": "automation-draflow-badge",
        }, t(studioOptions.draflowConnected ? "automation.badge.draflowConnected" : "automation.badge.localMode")),
      ),
    );
    const headerActions = h("div", { class: "prood-automation-header-actions" });
    const toggle = h("button", {
      id: "auto-history-toggle",
      class: "prood-btn prood-btn-ghost",
      "data-testid": "automation-history-toggle",
      disabled: busy,
    }, showHistory ? "← " + t("automation.history.back") : t("automation.history.heading"));
    if (!showHistory) {
      const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
      icon.setAttribute("viewBox", "0 0 24 24");
      icon.setAttribute("width", "15");
      icon.setAttribute("height", "15");
      icon.setAttribute("aria-hidden", "true");
      const path = document.createElementNS(icon.namespaceURI, "path");
      path.setAttribute("d", "M3 4v6h6M3.5 10a9 9 0 1 1 1.2 7M12 7v5l3 2");
      path.setAttribute("fill", "none");
      path.setAttribute("stroke", "currentColor");
      path.setAttribute("stroke-width", "1.8");
      path.setAttribute("stroke-linecap", "round");
      icon.append(path);
      toggle.prepend(icon);
    }
    toggle.addEventListener("click", () => {
      showHistory = !showHistory;
      historyLoading = showHistory;
      statusMessage = "";
      alertMessage = "";
      alertIssues = [];
      render();
      if (showHistory) void refreshHistory();
    });
    headerActions.append(toggle);
    if (canManage && studioOptions.operatorConsole) {
      headerActions.append(
        h(
          "a",
          {
            class: "prood-btn prood-btn-ghost prood-btn-sm",
            href: studioOptions.operatorConsole,
            target: "_blank",
            rel: "noopener noreferrer",
            "data-testid": "automation-operator-link",
          },
          t("automation.operatorConsole"),
        ),
      );
    }
    header.append(headerActions);
    root.append(header);

    // Live status & alert regions
    const statusRegion = h(
      "div",
      {
        class: "prood-automation-status",
        role: "status",
        "aria-live": "polite",
        "data-testid": "automation-status",
      },
      statusMessage,
    );
    root.append(statusRegion);

    if (alertMessage) {
      const alertBox = h(
        "div",
        {
          class: "prood-automation-alert",
          role: "alert",
          "data-testid": "automation-alert",
        },
        h("p", {}, alertMessage),
      );
      if (alertIssues.length > 0) {
        const ul = h("ul", { class: "prood-automation-grant-list" });
        for (const issue of alertIssues) {
          ul.append(
            h(
              "li",
              {},
              `${issue.method} ${issue.destination} — ${issue.grantStatus}`,
            ),
          );
        }
        alertBox.append(ul);
      }
      root.append(alertBox);
    }

    historySlot = null;
    if (showHistory) {
      historySlot = renderHistoryPanel();
      root.append(historySlot);
      restoreFocus();
      return;
    }

    // Rule selector bar
    const ruleBar = h("div", {
      class: "prood-automation-rule-bar",
      "data-testid": "automation-rule-list",
    });
    for (const r of studioOptions.rules) {
      const isSelected = r.rule === ruleName.trim();
      const pill = h(
        "button",
        {
          class: "prood-btn prood-btn-ghost",
          disabled: busy || aiRuleGenerating,
          "data-rule": r.rule,
          "data-testid": `automation-rule-item-${r.rule}`,
          "aria-pressed": isSelected ? "true" : "false",
        },
        `${r.definition?.displayName?.trim() || r.rule} (v${r.revision}${r.enabled ? "" : ` · ${t("automation.rule.stopped")}`})`,
      );
      pill.addEventListener("click", () => {
        loadRuleIntoDraft(r);
        render();
      });
      ruleBar.append(pill);
    }
    if (canManage && studioOptions.rules.length) {
      const newBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-ghost prood-btn-sm",
          "data-testid": "automation-new-rule",
          disabled: busy || aiRuleGenerating,
        },
        t("automation.rule.new"),
      );
      newBtn.addEventListener("click", () => {
        resetNewRuleDraft();
        render();
        root.querySelector<HTMLInputElement>("#auto-rule-name")?.focus();
      });
      ruleBar.append(newBtn);
    }
    if (canManage) {
      const dupBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-ghost prood-btn-sm",
          "data-testid": "automation-btn-duplicate",
          disabled: busy || aiRuleGenerating,
        },
        t("automation.btn.duplicate"),
      );
      dupBtn.addEventListener("click", () => {
        duplicateCurrentDraft();
      });
      ruleBar.append(dupBtn);
    }
    if (ruleBar.childElementCount) root.append(ruleBar);

    // UX-170: Template gallery (native <details>, no heading inside <summary>)
    if (canManage) {
      const tplDetails = h(
        "details",
        {
          class: "prood-automation-templates",
          "data-testid": "automation-template-gallery",
        },
        h("summary", { class: "prood-automation-templates-summary" }, t("automation.template.heading")),
      );
      const tplGrid = h("div", { class: "prood-automation-template-grid" });
      for (const tpl of AUTOMATION_RULE_TEMPLATES) {
        const preview = resolveAutomationTemplate(tpl.id, {
          customFields: customFields(),
          statuses: studioOptions.statuses.map((s) => ({
            id: s.id as StatusId,
            name: s.name,
          })),
          sections: (studioOptions.sections ?? []).map((s) => ({
            id: s.id as SectionId,
            name: s.name,
          })),
          members: studioOptions.members.map((m) => ({
            id: m.id as UserId,
            name: m.name,
          })),
          currentUserId: currentUserId as UserId | null,
        });
        const card = h(
          "article",
          { class: "prood-automation-template-card" },
          h("h4", { class: "prood-automation-template-title" }, t(tpl.nameKey)),
          h("p", { class: "prood-automation-meta" }, t(tpl.descriptionKey)),
        );
        if (preview.unresolvedRefs.length > 0) {
          card.append(
            h(
              "p",
              { class: "prood-automation-template-warn" },
              t(tpl.requiresResolvedRefs ? "automation.template.requiresUnique" : "automation.template.unresolved", {
                items: preview.unresolvedRefs.map((u) => u.detail).join(", "),
              }),
            ),
          );
        }
        const applyBtn = h(
          "button",
          {
            class: "prood-btn prood-btn-secondary prood-btn-sm",
            "data-testid": `automation-template-apply-${tpl.id}`,
            disabled: busy || aiRuleGenerating || Boolean(tpl.requiresResolvedRefs && preview.unresolvedRefs.length),
          },
          t("automation.template.apply"),
        );
        applyBtn.addEventListener("click", () => {
          applyTemplate(preview, preview.draft.apply ? undefined : t(tpl.nameKey));
        });
        card.append(h("footer", {}, applyBtn));
        tplGrid.append(card);
      }
      tplDetails.append(tplGrid);
      root.append(tplDetails);
    }

    // Main 2-column layout: Form (left) + Summary and review (right)
    const layout = h("div", { class: "prood-automation-layout" });

    // Form column
    const form = h("form", {
      class: "prood-automation-form",
      id: "auto-rule-form",
      "data-testid": "automation-rule-form",
      novalidate: true,
    });
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      void runPreviewAndDryRun();
    });
    form.addEventListener("keydown", (event) => {
      if (event.key === "Enter" && event.isComposing) {
        event.preventDefault();
      }
    });

    if (!canManage) {
      form.append(
        h(
          "p",
          { class: "prood-automation-readonly-banner" },
          t("automation.readonlyNotice"),
        ),
      );
    }

    if (canManage && aiRuleDraftEnabled && options.workspaceId) {
      const aiBox = h(
        "section",
        {
          class: "prood-ai-panel",
          "data-auto-ai-draft-box": "true",
        },
        h("h3", { class: "prood-ai-title" }, t("ai.automation.title")),
        h("p", { class: "prood-ai-meta" }, t("ai.automation.description")),
      );
      if (aiRuleError) {
        aiBox.append(
          h("p", { class: "prood-auth-feedback", role: "alert", "data-auto-ai-error": "true" }, aiRuleError),
        );
      }
      if (aiRuleNotice) {
        aiBox.append(
          h("p", { class: "prood-notice", role: "status", "data-auto-ai-draft-notice": "true" }, aiRuleNotice),
        );
      }
      const promptEl = h("textarea", {
        class: "prood-input",
        rows: 2,
        placeholder: t("ai.automation.promptPlaceholder"),
        "aria-label": t("ai.automation.title"),
        "data-auto-ai-prompt": "true",
        disabled: aiRuleGenerating || busy,
      }) as HTMLTextAreaElement;
      promptEl.value = aiRulePrompt;
      promptEl.addEventListener("input", () => {
        aiRulePrompt = promptEl.value;
      });
      const genBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-secondary prood-btn-compact",
          type: "button",
          "data-auto-ai-generate": "true",
          disabled: aiRuleGenerating || busy,
        },
        aiRuleGenerating ? t("ai.automation.generating") : t("ai.automation.generate"),
      );
      genBtn.addEventListener("click", () => {
        void runAiRuleDraft();
      });
      aiBox.append(promptEl, h("div", { class: "prood-ai-actions" }, genBtn));
      form.append(aiBox);
    }

    // Fieldset 1: Rule Identity & Trigger
    const triggerFs = h(
      "fieldset",
      { class: "prood-automation-fieldset" },
      h("legend", { class: "prood-automation-legend" }, t("automation.trigger.heading")),
    );

    const ruleInputId = "auto-rule-name";
    const ruleHintId = "auto-rule-name-hint";
    const slugHint = h("span", {
      class: "prood-automation-hint prood-mono",
      "data-testid": "automation-rule-slug",
      hidden: !(ruleName && ruleDisplayName.trim() !== ruleName),
    }, ruleName ? t("automation.rule.slugLabel", { slug: ruleName }) : "");
    const ruleInput = h("input", {
      id: ruleInputId,
      type: "text",
      class: "prood-input",
      maxlength: MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH,
      placeholder: t("automation.rule.namePlaceholder"),
      "data-testid": "automation-rule-name",
      "aria-describedby": ruleHintId,
      ...(invalidRuleName ? { "aria-invalid": "true" } : {}),
      disabled: !canManage || busy,
    });
    ruleInput.value = ruleDisplayName;
    ruleInput.addEventListener("input", () => {
      ruleDisplayName = ruleInput.value;
      const trimmed = ruleDisplayName.trim();
      if (editingExistingRule) {
        ruleName = editingExistingRule;
      } else {
        ruleName = trimmed
          ? deriveAutomationRuleSlug(
              trimmed,
              new Set((studioOptions?.rules ?? []).map((r) => r.rule)),
            )
          : "";
        selectedRevision = 0;
        selectedEnabled = false;
      }
      const showSlug = Boolean(ruleName && trimmed !== ruleName);
      slugHint.hidden = !showSlug;
      slugHint.textContent = showSlug ? t("automation.rule.slugLabel", { slug: ruleName }) : "";
      invalidRuleName = false;
      ruleInput.removeAttribute("aria-invalid");
      for (const pill of ruleBar.querySelectorAll("button[aria-pressed]")) {
        pill.setAttribute("aria-pressed", String(pill.getAttribute("data-rule") === ruleName.trim()));
      }
      const stop = root.querySelector<HTMLElement>("#auto-stop");
      if (stop) stop.hidden = !selectedEnabled;
      clearPreviewState();
    });
    form.append(h("div", { class: "prood-automation-field" },
      h("div", { class: "prood-automation-name" },
        h("label", { for: ruleInputId, class: "prood-automation-label" }, t("automation.rule.name")),
        h("span", { id: ruleHintId, class: "prood-automation-hint" }, t("automation.rule.nameHint")),
      ),
      ruleInput,
      slugHint,
    ));

    const whenId = "auto-when";
    const whenSelect = renderSelect(
      whenId,
      "automation-when",
      when,
      [
        { value: "status.changed", label: t("automation.when.statusChanged") },
        { value: "assignee.changed", label: t("automation.when.assigneeChanged") },
        {
          value: "custom_field.changed",
          label: t("automation.when.customFieldChanged"),
        },
        {
          value: "due.approaching",
          label: t("automation.when.dueApproaching"),
        },
        { value: "task.created", label: t("automation.when.taskCreated") },
        { value: "task.completed", label: t("automation.when.completed") },
        { value: "task.reopened", label: t("automation.when.reopened") },
        { value: "manual", label: t("automation.when.manual") },
      ],
      (val) => {
        when = val as AutomationRuleDefinitionDto["when"];
        fromValue = "";
        toValue = "";
        if (when === "custom_field.changed" && !triggerFieldId) {
          triggerFieldId = customFields()[0]?.id ?? "";
        }
        clearPreviewState();
        render();
      },
      !canManage || busy,
    );
    whenSelect.setAttribute("aria-label", t("automation.when.label"));
    triggerFs.append(whenSelect);

    if (when === "due.approaching") {
      const dueKindSelect = renderSelect(
        "auto-trigger-due-kind",
        "automation-trigger-due-kind",
        dueTriggerKind,
        [
          { value: "", label: t("automation.due.all") },
          { value: "due_before_1h", label: t("automation.due.before1h") },
          { value: "due_today", label: t("automation.due.today") },
          { value: "due_overdue", label: t("automation.due.overdue") },
        ],
        (val) => {
          dueTriggerKind = val as AutomationDueTriggerKind | "";
          clearPreviewState();
          render();
        },
        !canManage || busy,
      );
      const dueSchedules = (studioOptions.schedules ?? []).filter(
        (s) => s.kind === "due_reminder" && s.enabled,
      );
      const coveredTriggers = getCoveredDueTriggerKinds();
      const requiredTriggers: readonly AutomationDueTriggerKind[] = dueTriggerKind
        ? [dueTriggerKind]
        : ALL_DUE_TRIGGER_KINDS;
      const missingTriggers = requiredTriggers.filter(
        (tk) => !coveredTriggers.has(tk),
      );
      const activeDue =
        missingTriggers.length === 0
          ? dueSchedules.find(
              (s) =>
                Array.isArray(s.triggerKinds) &&
                s.triggerKinds.includes(requiredTriggers[0]!),
            )
          : undefined;
      const schedPanel = h(
        "div",
        {
          class: "prood-automation-schedule-panel",
          "data-testid": "automation-schedule-panel",
        },
        h(
          "label",
          { for: "auto-trigger-due-kind", class: "prood-automation-label" },
          t("automation.due.kindLabel"),
        ),
        dueKindSelect,
        h(
          "p",
          { class: "prood-automation-meta" },
          t("automation.due.timezoneHint", {
            tz: studioOptions.workspaceTimezone ?? "UTC",
          }),
        ),
      );
      if (activeDue) {
        schedPanel.append(
          h(
            "p",
            { class: "prood-automation-meta" },
            t("automation.due.scheduleActive", {
              name: activeDue.name,
              next: activeDue.nextRunAt ?? "—",
            }),
          ),
        );
      } else {
        schedPanel.append(
          h(
            "p",
            { class: "prood-automation-template-warn" },
            t("automation.due.scheduleMissing"),
          ),
        );
        if (canManage) {
          const enableBtn = h(
            "button",
            {
              class: "prood-btn prood-btn-secondary prood-btn-sm",
              "data-testid": "automation-enable-due-schedule",
              disabled: busy,
            },
            t("automation.due.enableSchedule"),
          );
          enableBtn.addEventListener("click", () => {
            void enableDueReminderSchedule();
          });
          schedPanel.append(enableBtn);
        }
      }
      triggerFs.append(schedPanel);
    }

    if (when === "custom_field.changed") {
      const fields = customFields();
      if (fields.length === 0) {
        triggerFs.append(
          h("p", { class: "prood-automation-hint" }, t("automation.cf.noFields")),
        );
      } else {
        triggerFs.append(
          h(
            "div",
            { class: "prood-automation-row-2" },
            h(
              "div",
              { class: "prood-automation-field" },
              h(
                "label",
                { for: "auto-trigger-cf-field", class: "prood-automation-label" },
                t("automation.cf.triggerField"),
              ),
              renderSelect(
                "auto-trigger-cf-field",
                "automation-trigger-cf-field",
                triggerFieldId,
                fields.map((f) => ({ value: f.id, label: `${f.name} (${f.fieldType})` })),
                (val) => {
                  triggerFieldId = val;
                  clearPreviewState();
                },
                !canManage || busy,
              ),
            ),
            h(
              "div",
              { class: "prood-automation-field" },
              h(
                "label",
                { for: "auto-trigger-cf-kind", class: "prood-automation-label" },
                t("automation.cf.changeKind"),
              ),
              renderSelect(
                "auto-trigger-cf-kind",
                "automation-trigger-cf-kind",
                triggerChangeKind,
                [
                  { value: "any", label: t("automation.cf.changeKind.any") },
                  { value: "set", label: t("automation.cf.changeKind.set") },
                  { value: "cleared", label: t("automation.cf.changeKind.cleared") },
                ],
                (val) => {
                  triggerChangeKind = val as CustomFieldTriggerChangeKind;
                  clearPreviewState();
                },
                !canManage || busy,
              ),
            ),
          ),
        );
      }
    }

    if (when === "status.changed" || when === "assignee.changed") {
      const filterField: AutomationTaskField =
        when === "status.changed" ? "statusId" : "assigneeId";
      const fromId = "auto-from";
      const toId = "auto-to";
      const filterOptions = buildOptionItemsForField(filterField, true, false);
      triggerFs.append(
        h(
          "div",
          { class: "prood-automation-row-2" },
          h(
            "div",
            { class: "prood-automation-field" },
            h("label", { for: fromId, class: "prood-automation-label" }, t("automation.when.from")),
            renderSelect(
              fromId,
              "automation-from",
              fromValue,
              filterOptions,
              (val) => {
                fromValue = val;
                clearPreviewState();
                render();
              },
              !canManage || busy,
            ),
          ),
          h(
            "div",
            { class: "prood-automation-field" },
            h("label", { for: toId, class: "prood-automation-label" }, t("automation.when.to")),
            renderSelect(
              toId,
              "automation-to",
              toValue,
              filterOptions,
              (val) => {
                toValue = val;
                clearPreviewState();
                render();
              },
              !canManage || busy,
            ),
          ),
        ),
      );
    }

    const ifUnassignedId = "auto-if-unassigned";
    const ifUnassignedBox = h("input", {
      id: ifUnassignedId,
      type: "checkbox",
      "data-testid": "automation-if-unassigned",
      disabled: !canManage || busy,
    });
    ifUnassignedBox.checked = ifUnassigned;
    ifUnassignedBox.addEventListener("change", () => {
      ifUnassigned = ifUnassignedBox.checked;
      clearPreviewState();
      render();
    });
    triggerFs.append(
      h(
        "label",
        { for: ifUnassignedId, class: "prood-automation-check" },
        ifUnassignedBox,
        h("span", {}, t("automation.when.ifUnassigned")),
      ),
    );
    form.append(triggerFs);

    // Fieldset 1b: Custom Field Conditions (UX-157..163)
    form.append(renderConditionsEditor(canManage));

    // Fieldset 2: Primary Action
    const actionFs = h(
      "fieldset",
      { class: "prood-automation-fieldset" },
      h("legend", { class: "prood-automation-legend" }, t("automation.action.heading")),
    );
    const fieldId = "auto-action-field";
    const valueId = "auto-action-value";
    const hasCompletion = compoundActions.some(a => a.type === "set_completion");
    const hasApproval = compoundActions.some(a => a.type === "request_approval");
    const actionSelect = renderSelect(
      fieldId,
      "automation-action-field",
      actionField,
      [
        { value: "statusId", label: t("automation.field.status") },
        { value: "assigneeId", label: t("automation.field.assignee") },
        { value: "completed", label: t("automation.field.completed"), disabled: hasCompletion || hasApproval },
        ...(customFields().length > 0 || actionField === "customField"
          ? [{ value: "customField", label: t("automation.field.customField") }]
          : []),
      ],
      (val) => {
        actionField = val as AutomationActionField;
        if (actionField === "customField") {
          const first = customFields()[0];
          actionCustomFieldId = first?.id ?? "";
          actionCustomFieldValue = defaultValueForField(first);
          actionDateMode = first?.fieldType === "date" ? "relative" : "fixed";
        } else {
          actionValue = actionField === "completed" ? "true"
            : actionField === "statusId" ? (studioOptions?.statuses[0]?.id ?? "__null__")
            : (studioOptions?.members[0]?.id ?? "__null__");
        }
        clearPreviewState();
        render();
      },
      !canManage || busy,
    );
    if (actionField === "customField") {
      const fields = customFields();
      // Rendering an existing rule must never redirect writes to another field.
      const selectedCf = findCustomField(actionCustomFieldId);
      actionFs.append(
        h(
          "div",
          { class: "prood-automation-row-2" },
          h(
            "div",
            { class: "prood-automation-field" },
            h("label", { for: fieldId, class: "prood-automation-label" }, t("automation.action.field")),
            actionSelect,
          ),
          h(
            "div",
            { class: "prood-automation-field" },
            h("label", { for: "auto-action-cf-field", class: "prood-automation-label" }, t("automation.cf.triggerField")),
            renderSelect(
              "auto-action-cf-field",
              "automation-action-cf-field",
              actionCustomFieldId,
              fields.map((f) => ({ value: f.id, label: `${f.name} (${f.fieldType})` })),
              (val) => {
                const nextCf = findCustomField(val);
                actionCustomFieldId = val;
                actionCustomFieldValue = defaultValueForField(nextCf);
                actionDateMode =
                  nextCf?.fieldType === "date" ? "relative" : "fixed";
                clearPreviewState();
                render();
              },
              !canManage || busy,
            ),
          ),
        ),
        h("label", { for: valueId, class: "prood-automation-label" }, t("automation.action.value")),
        renderTypedCfActionValue(
          valueId,
          "automation-action-cf-value",
          selectedCf,
          actionCustomFieldValue,
          actionDateMode,
          !canManage || busy,
          (nextVal, nextMode) => {
            actionCustomFieldValue = nextVal;
            actionDateMode = nextMode;
          },
        ),
      );
    } else {
      actionFs.append(
        h(
          "div",
          { class: "prood-automation-row-2" },
          h(
            "div",
            { class: "prood-automation-field" },
            h("label", { for: fieldId, class: "prood-automation-label" }, t("automation.action.field")),
            actionSelect,
          ),
          h(
            "div",
            { class: "prood-automation-field" },
            h("label", { for: valueId, class: "prood-automation-label" }, t("automation.action.value")),
            renderSelect(
              valueId,
              "automation-action-value",
              actionValue,
              actionField === "completed" ? completionOptions() : buildOptionItemsForField(actionField, false, true),
              (val) => {
                actionValue = val;
                clearPreviewState();
                render();
              },
              !canManage || busy,
            ),
          ),
        ),
      );
    }

    const applyId = "auto-apply";
    const applyBox = h("input", {
      id: applyId,
      type: "checkbox",
      "data-testid": "automation-apply",
      disabled: !canManage || busy,
    });
    applyBox.checked = applyEnabled;
    applyBox.addEventListener("change", () => {
      applyEnabled = applyBox.checked;
      if (!applyEnabled) reversibleEnabled = false;
      clearPreviewState();
      render();
    });

    const reversibleId = "auto-reversible";
    const reversibleBox = h("input", {
      id: reversibleId,
      type: "checkbox",
      "data-testid": "automation-reversible",
      disabled: !canManage || busy || !applyEnabled,
    });
    reversibleBox.checked = reversibleEnabled;
    reversibleBox.addEventListener("change", () => {
      reversibleEnabled = reversibleBox.checked;
      clearPreviewState();
    });

    actionFs.append(
      h(
        "div",
        { class: "prood-automation-check-row" },
        h(
          "label",
          { for: applyId, class: "prood-automation-check" },
          applyBox,
          h("span", {}, t("automation.action.apply")),
        ),
        h(
          "label",
          { for: reversibleId, class: "prood-automation-check" },
          reversibleBox,
          h("span", {}, t("automation.action.reversible")),
        ),
      ),
    );
    form.append(actionFs);

    // Fieldset 3: Compound Actions
    form.append(renderCompoundEditor(canManage));

    // Fieldset 4: Controlled External HTTP (Phase 10)
    const httpFs = h(
      "fieldset",
      { class: "prood-automation-fieldset" },
      h("legend", { class: "prood-automation-legend", hidden: true }, t("automation.http.heading")),
    );
    const httpEnableId = "auto-http-enabled";
    const httpEnableBox = h("input", {
      id: httpEnableId,
      type: "checkbox",
      "data-testid": "automation-http-enabled",
      disabled: !canManage || busy,
    });
    httpEnableBox.checked = httpEnabled;
    httpEnableBox.addEventListener("change", () => {
      httpEnabled = httpEnableBox.checked;
      invalidHttpUrl = false;
      clearPreviewState();
      render();
    });
    httpFs.append(
      h(
        "label",
        { for: httpEnableId, class: "prood-automation-check" },
        httpEnableBox,
        h("span", {}, t("automation.http.enable")),
      ),
    );
    if (httpEnabled) {
      const methodId = "auto-http-method";
      const urlId = "auto-http-url";
      const urlHintId = "auto-http-url-hint";
      const credId = "auto-http-cred";
      const urlInput = h("input", {
        id: urlId,
        type: "url",
        class: "prood-input",
        maxlength: 2048,
        placeholder: "https://hooks.example.com/prood",
        "data-testid": "automation-http-url",
        "aria-describedby": urlHintId,
        ...(invalidHttpUrl ? { "aria-invalid": "true" } : {}),
        disabled: !canManage || busy,
      });
      urlInput.value = httpUrl;
      urlInput.addEventListener("input", () => {
        httpUrl = urlInput.value;
        invalidHttpUrl = false;
        clearPreviewState();
      });

      const credInput = h("input", {
        id: credId,
        type: "text",
        class: "prood-input",
        maxlength: 128,
        placeholder: t("automation.http.credPlaceholder"),
        "data-testid": "automation-http-cred",
        disabled: !canManage || busy,
      });
      credInput.value = httpCredentialRef;
      credInput.addEventListener("input", () => {
        httpCredentialRef = credInput.value;
        clearPreviewState();
      });

      httpFs.append(
        h(
          "div",
          { class: "prood-automation-row-2" },
          h(
            "div",
            { class: "prood-automation-field" },
            h("label", { for: methodId, class: "prood-automation-label" }, t("automation.http.method")),
            renderSelect(
              methodId,
              "automation-http-method",
              httpMethod,
              HTTP_METHODS.map((m) => ({ value: m, label: m })),
              (val) => {
                httpMethod = val as AutomationHttpMethod;
                clearPreviewState();
              },
              !canManage || busy,
            ),
          ),
          h(
            "div",
            { class: "prood-automation-field" },
            h("label", { for: credId, class: "prood-automation-label" }, t("automation.http.credRef")),
            credInput,
          ),
        ),
        h("label", { for: urlId, class: "prood-automation-label" }, t("automation.http.url")),
        urlInput,
        h("p", { id: urlHintId, class: "prood-automation-hint" }, t("automation.http.urlHint")),
      );
    }
    const advanced = h("details", { class: "prood-automation-advanced", open: advancedOpen },
      h("summary", {}, t("automation.http.heading")), httpFs,
    );
    advanced.addEventListener("toggle", () => {
      if (root.contains(advanced)) advancedOpen = advanced.open;
    });
    form.append(advanced);

    let summary = renderSummary(form);
    const sideCol = h("div", { class: "prood-automation-side" }, summary);
    form.addEventListener("change", () => {
      if (!root.contains(form)) return;
      const updated = renderSummary(form);
      summary.replaceWith(updated);
      summary = updated;
    });

    // Manager Action Controls (Sample task + Preview + Re-check grants + Publish + Stop)
    if (canManage) {
      const controls = h("div", { class: "prood-automation-controls" },
        h("h3", { class: "prood-automation-card-title" }, t("automation.controls.heading")),
      );
      const sampleId = "auto-sample-task";
      const sampleOptions = [
        { value: "", label: t("automation.dryRun.noTask") },
        ...(studioOptions.tasks ?? []).map((task) => ({
          value: task.id,
          label: task.name,
        })),
      ];
      controls.append(
        h(
          "div",
          { class: "prood-automation-field" },
          h("label", { for: sampleId, class: "prood-automation-label" }, t("automation.dryRun.sampleTask")),
          renderSelect(
            sampleId,
            "automation-sample-task",
            sampleTaskId,
            sampleOptions,
            (val) => {
              sampleTaskId = val;
              clearPreviewState();
            },
            busy,
          ),
        ),
      );

      const reqGrantsId = "auto-require-grants";
      const reqGrantsBox = h("input", {
        id: reqGrantsId,
        type: "checkbox",
        "data-testid": "automation-require-grants",
        disabled: busy,
      });
      reqGrantsBox.checked = requireHttpGrants;
      reqGrantsBox.addEventListener("change", () => {
        requireHttpGrants = reqGrantsBox.checked;
      });
      httpFs.append(
        h(
          "label",
          { for: reqGrantsId, class: "prood-automation-check" },
          reqGrantsBox,
          h("span", {}, t("automation.grants.requireBeforePublish")),
        ),
      );

      const btnBar = h("div", { class: "prood-automation-btn-bar" });
      const previewBtn = h(
        "button",
        {
          type: "submit",
          form: form.id,
          class: "prood-btn prood-btn-secondary",
          "data-testid": "automation-btn-preview",
          disabled: busy || aiRuleGenerating,
        },
        t("automation.btn.preview"),
      );
      const checkGrantsBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-secondary",
          "data-testid": "automation-btn-check-grants",
          disabled: busy || aiRuleGenerating,
        },
        t("automation.btn.checkGrants"),
      );
      checkGrantsBtn.addEventListener("click", () => {
        void runCheckGrants();
      });
      const publishBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-primary",
          "data-testid": "automation-btn-publish",
          disabled: busy || aiRuleGenerating || aiDraftRequiresPreview,
          title: aiDraftRequiresPreview ? t("ai.automation.previewRequiredNotice") : undefined,
        },
        t("automation.btn.publish"),
      );
      publishBtn.addEventListener("click", () => {
        void runPublish();
      });

      httpFs.append(checkGrantsBtn);
      btnBar.append(previewBtn, publishBtn);
      appendLifecycleButtons(btnBar);
      const formatTriggerLabel = (kind: AutomationRuleDefinitionDto["when"]): string => {
        switch (kind) {
          case "status.changed": return t("automation.when.statusChanged");
          case "assignee.changed": return t("automation.when.assigneeChanged");
          case "custom_field.changed": return t("automation.when.customFieldChanged");
          case "due.approaching": return t("automation.when.dueApproaching");
          case "task.created": return t("automation.when.taskCreated");
          case "task.completed": return t("automation.when.completed");
          case "task.reopened": return t("automation.when.reopened");
          case "manual": return t("automation.when.manual");
        }
      };
      const formatConflictKind = (kind: AutomationConflictWarning["kind"]): string =>
        t(`automation.conflict.kind.${kind}`);
      const formatConflictTarget = (target: string | undefined): string => {
        if (!target) return "";
        if (target === "completed") return t("automation.field.completed");
        if (target === "statusId") return t("automation.field.status");
        if (target === "assigneeId") return t("automation.field.assignee");
        if (target === "sectionId") return t("taskPane.section");
        if (target.startsWith("customField:")) {
          const cfId = target.slice("customField:".length);
          return findCustomField(cfId)?.name ?? t("automation.field.customField");
        }
        return target;
      };
      const formatConflictRule = (slug: string): string => {
        if (slug === "__draft__" || (ruleName.trim() && slug === ruleName.trim())) {
          return ruleDisplayName.trim() || t("automation.rule.draftName");
        }
        const found = studioOptions?.rules.find((r) => r.rule === slug);
        return found?.definition?.displayName?.trim() || slug;
      };

      // UX-169: Live visual branch flow summary card
      const condCount = countClauses(conditionsRoot);
      const incompleteWarning =
        (when === "custom_field.changed" && !triggerFieldId) ||
        (actionField === "customField" && !actionCustomFieldId);
      const branchCard = h(
        "article",
        {
          class: "prood-automation-flow-card",
          "data-testid": "automation-branch-flow",
        },
        h("h3", { class: "prood-automation-card-title" }, t("automation.flow.heading")),
        h(
          "ol",
          { class: "prood-automation-flow-steps" },
          h(
            "li",
            { class: "prood-automation-flow-step" },
            h("span", { class: "prood-automation-badge prood-automation-badge-info" }, "1"),
            h("span", {}, `${t("automation.flow.trigger")}: ${formatTriggerLabel(when)}`),
          ),
          h(
            "li",
            { class: "prood-automation-flow-step" },
            h("span", { class: "prood-automation-badge prood-automation-badge-neutral" }, "2"),
            h(
              "span",
              {},
              condCount > 0
                ? t("automation.flow.conditionsCount", {
                    count: condCount,
                    combinator: (conditionsRoot?.combinator ?? "and").toUpperCase(),
                  })
                : t(ifUnassigned ? "automation.summary.unassigned" : "automation.flow.conditionsAlways"),
            ),
          ),
          h(
            "li",
            { class: "prood-automation-flow-step" },
            h(
              "span",
              {
                class: `prood-automation-badge prood-automation-badge-${incompleteWarning ? "danger" : "ok"}`,
              },
              incompleteWarning ? "⚠" : "3",
            ),
            h(
              "span",
              {},
              incompleteWarning
                ? t("automation.flow.incomplete")
                : t("automation.flow.actionsCount", {
                    count: 1 + compoundActions.length,
                  }),
            ),
          ),
        ),
      );
      sideCol.append(branchCard);

      // UX-176: Live + preview conflict/cycle warnings
      const activeConflicts = previewConflicts ?? computeLiveConflicts();
      if (activeConflicts.length > 0) {
        const conflictCard = h(
          "article",
          {
            class: "prood-automation-card prood-automation-conflict-card",
            "data-testid": "automation-conflict-warnings",
            role: "status",
          },
          h("h3", { class: "prood-automation-card-title" }, t("automation.conflict.heading")),
        );
        const ul = h("ul", { class: "prood-automation-grant-list" });
        for (const w of activeConflicts) {
          ul.append(
            h(
              "li",
              {},
              h(
                "span",
                {
                  class: `prood-automation-badge prood-automation-badge-${w.severity === "error" ? "danger" : "neutral"}`,
                },
                formatConflictKind(w.kind),
              ),
              ` ${t(w.messageKey, {
                rules: w.rules.map(formatConflictRule).join(", "),
                target: formatConflictTarget(w.target),
                path: (w.cyclePath ?? []).map(formatConflictRule).join(" → "),
              })}`,
            ),
          );
        }
        conflictCard.append(ul);
        sideCol.append(conflictCard);
      }

      controls.append(
        h("p", { class: "prood-automation-hint" }, t("automation.controls.hint")),
        btnBar,
      );
      if (selectedRevision > 0 && !selectedEnabled) {
        controls.append(
          h("p", { class: "prood-automation-hint" }, t("automation.rule.pausedHint")),
        );
      }
      sideCol.append(controls);
      if (simulationResult || previewData) sideCol.append(renderReviewPanels());

      // UX-178: Draflow capability boundary & compiled JSON inspector
      const cap =
        previewCapabilities ??
        inspectDraflowRuleCapabilities({
          rule: ruleName.trim() || "__draft__",
          revision: selectedRevision + 1,
          enabled: selectedEnabled,
          when,
          ...(when === "due.approaching" && dueTriggerKind ? { dueTriggerKind } : {}),
          ...(conditionsRoot ? { conditions: conditionsRoot } : {}),
          action:
            actionField === "customField"
              ? {
                  field: "customField",
                  fieldId: actionCustomFieldId as CustomFieldId,
                  value: actionCustomFieldValue,
                }
              : { field: actionField, value: actionField === "completed" ? actionValue === "true" : actionValue || null },
          extraActions: compoundActions as unknown as AutomationRuleSummaryForAnalysis["extraActions"],
          ...(httpEnabled ? { httpRequest: { method: httpMethod, url: httpUrl } } : {}),
        });
      const inspector = h(
        "details",
        {
          class: "prood-automation-card prood-automation-inspector",
          "data-testid": "automation-draflow-inspector",
        },
        h("summary", {}, t("automation.draflow.inspector")),
        h(
          "p",
          { class: "prood-automation-meta" },
          t("automation.draflow.capabilities", {
            nodes: cap.compiledNodeTypes.join(", "),
            determinism: cap.determinism,
          }),
        ),
        previewWorkflow
          ? h(
              "pre",
              { class: "prood-automation-json" },
              JSON.stringify(previewWorkflow, null, 2),
            )
          : null,
      );
      sideCol.append(inspector);
    }

    layout.append(form, sideCol);
    root.append(layout);
    restoreFocus();
  }

  function handleRealtimeEvent(): void {
    if (destroyed || busy || !showHistory) return;
    if (realtimeDebounceTimer !== null) {
      clearTimeout(realtimeDebounceTimer);
    }
    realtimeDebounceTimer = setTimeout(() => {
      realtimeDebounceTimer = null;
      if (destroyed || busy || !showHistory) return;
      void refreshHistory();
    }, 150);
  }

  if (typeof window !== "undefined") {
    window.addEventListener("prood:automation-refresh", handleRealtimeEvent, {
      signal: abortController.signal,
    });
  }

  void loadAll(false);

  return {
    element: root,
    destroy(): void {
      destroyed = true;
      if (realtimeDebounceTimer !== null) {
        clearTimeout(realtimeDebounceTimer);
        realtimeDebounceTimer = null;
      }
      abortController.abort();
      root.textContent = "";
    },
    handleRealtimeEvent,
    setAiRuleDraftEnabled(enabled: boolean): void {
      const next = Boolean(enabled);
      if (aiRuleDraftEnabled === next) return;
      aiRuleDraftEnabled = next;
      if (!next) {
        aiDraftSeq += 1;
        aiRuleGenerating = false;
      }
      if (!destroyed) {
        render();
      }
    },
  };
}
