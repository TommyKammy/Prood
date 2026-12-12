export type AutomationTranslate = (
  key: string,
  params?: Record<string, string | number>,
) => string;

export interface AutomationStudioViewOptions {
  locale?: string;
  projectId: string;
  currentUserId: string | null;
  t: AutomationTranslate;
}

export interface AutomationStudioViewController {
  element: HTMLElement;
  destroy(): void;
  handleRealtimeEvent(): void;
}

export type AutomationTaskField = "statusId" | "assigneeId";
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
  | { type: "create_note"; title: string; body: string };

export interface AutomationHttpRequestDraft {
  method: AutomationHttpMethod;
  url: string;
  credentialRef?: string;
}

export interface AutomationRuleDefinitionDto {
  when: "task.created" | "status.changed" | "assignee.changed" | "manual";
  from?: string | null;
  to?: string | null;
  ifUnassigned?: boolean;
  apply?: boolean;
  reversible?: boolean;
  action: {
    field: AutomationTaskField;
    value: string | null | { event: AutomationTaskField };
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

interface AutomationOptionsPayload {
  project: string;
  workspaceId: string;
  manage: boolean;
  draflowConnected: boolean;
  operatorConsole?: string;
  members: Array<{ id: string; name: string }>;
  statuses: Array<{ id: string; name: string }>;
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
    | "http_request";
  status: "would_apply" | "unchanged" | "would_skip" | "denied";
  summary: string;
}

interface AutomationSimulateResponse {
  dryRun?: boolean;
  task: string;
  field?: AutomationTaskField;
  before?: string | null;
  after?: string | null;
  status: string;
  reason: string;
  actions?: AutomationSimulateActionDto[];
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
  decision: "keep" | "undo" | null;
  actions: string[];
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
  let selectedRevision = 0;
  let selectedEnabled = false;
  let when: AutomationRuleDefinitionDto["when"] = "status.changed";
  let fromValue = "";
  let toValue = "";
  let ifUnassigned = false;
  let actionField: AutomationTaskField = "statusId";
  let actionValue = "";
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

  function clearPreviewState(): void {
    previewDigest = null;
    previewSignature = null;
    previewData = null;
    simulationResult = null;
    statusMessage = "";
    root.querySelector(".prood-automation-review-panels")?.replaceChildren();
    root.querySelector(".prood-automation-status")?.replaceChildren();
  }

  function resetNewRuleDraft(): void {
    ruleName = "";
    selectedRevision = 0;
    selectedEnabled = false;
    when = "status.changed";
    fromValue = "";
    toValue = "";
    ifUnassigned = false;
    actionField = "statusId";
    actionValue = studioOptions?.statuses[0]?.id ?? "";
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

  function loadRuleIntoDraft(item: AutomationRuleListItem): void {
    ruleName = item.rule;
    selectedRevision = item.revision;
    selectedEnabled = item.enabled;
    const def = item.definition;
    if (def) {
      when = def.when;
      fromValue =
        def.from === undefined ? "" : def.from === null ? "__null__" : def.from;
      toValue =
        def.to === undefined ? "" : def.to === null ? "__null__" : def.to;
      ifUnassigned = Boolean(def.ifUnassigned);
      actionField = def.action.field;
      actionValue =
        def.action.value === null
          ? "__null__"
          : typeof def.action.value === "string"
            ? def.action.value
            : "__event__";
      applyEnabled = def.apply === true;
      reversibleEnabled = def.reversible === true;
      compoundActions = (def.extraActions ?? []).map((extra) => {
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

    const trimmedRule = ruleName.trim();
    if (!/^[A-Za-z0-9_-]{1,80}$/.test(trimmedRule)) {
      invalidRuleName = true;
      return { ok: false, message: t("automation.validation.ruleName") };
    }

    const encodedActionValue =
      actionValue === "__null__"
        ? null
        : actionValue === "__event__"
          ? { event: actionField }
          : actionValue || null;

    const definition: AutomationRuleDefinitionDto = {
      when,
      action: {
        field: actionField,
        value: encodedActionValue,
      },
    };

    if (when === "status.changed" || when === "assignee.changed") {
      const fromDecoded = decodeNullableSelect(fromValue);
      const toDecoded = decodeNullableSelect(toValue);
      if (fromDecoded !== undefined) definition.from = fromDecoded;
      if (toDecoded !== undefined) definition.to = toDecoded;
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
      if (extra.type === "add_comment") {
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
      }
    }
    if (!destroyed) {
      render();
    }
  }

  async function runPreviewAndDryRun(): Promise<void> {
    if (busy || !studioOptions?.manage) return;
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
    previewDigest = previewRes.data.draflow?.review ?? null;
    previewSignature = signatureFor(trimmedRule, selectedRevision, built.definition);
    simulationResult = simRes?.ok ? simRes.data : null;
    if (simRes && !simulationResult) {
      statusMessage = "";
      alertMessage = t("automation.error.simulation");
    } else {
      statusMessage = t(simulationResult ? "automation.status.previewReady" : "automation.status.reviewReady");
    }
    render();
  }

  async function runCheckGrants(): Promise<void> {
    if (busy || !studioOptions?.manage) return;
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
    if (busy || !studioOptions?.manage) return;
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

    selectedRevision = res.data.revision;
    selectedEnabled = res.data.enabled;
    clearPreviewState();
    statusMessage = t("automation.status.published", {
      rule: res.data.rule,
      revision: res.data.revision,
    });
    await loadAll(true);
  }

  async function runStop(): Promise<void> {
    if (busy || !studioOptions?.manage || selectedRevision === 0) return;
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
      rule: res.data.rule,
      revision: res.data.revision,
    });
    await loadAll(true);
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
    items: Array<{ value: string; label: string }>,
    onChange: (value: string) => void,
    disabled = false,
  ): HTMLSelectElement {
    const select = h("select", {
      id,
      class: "prood-input prood-automation-select",
      "data-testid": testId,
      disabled,
    });
    for (const item of items) {
      const opt = h("option", { value: item.value }, item.label);
      if (item.value === currentValue) {
        opt.selected = true;
      }
      select.append(opt);
    }
    select.addEventListener("change", () => onChange(select.value));
    return select;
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
        cardHeader.append(removeBtn);
      }
      card.append(cardHeader);

      if (action.type === "add_comment") {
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
      const addRow = h("div", { class: "prood-automation-add-row" });
      const addButtons: Array<{
        testId: string;
        label: string;
        create: () => AutomationCompoundActionDraft;
      }> = [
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
            disabled: !canAdd,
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
        ["unchanged", t("automation.dryRun.unchanged")],
        ["trigger-or-condition", t("automation.dryRun.condition")],
        ["stale-or-condition", t("automation.dryRun.stale")],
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
        for (const act of simulationResult.actions) {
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
              h("span", {}, act.summary),
            ),
          );
        }
        dryRunCard.append(ul);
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
      ["automation.applied", t("automation.history.applied")],
      ["automation.denied", t("automation.history.denied")],
      ["automation.skipped", t("automation.history.skipped")],
      ["automation.keep", t("automation.history.kept")],
      ["automation.undo", t("automation.history.undone")],
      ["automation.pending", t("automation.history.pending")],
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

      if (entry.reason || entry.decision) {
        li.append(
          h(
            "p",
            { class: "prood-automation-meta" },
            [
              entry.reason ? `${t("automation.history.reason")}: ${entry.reason}` : "",
              entry.decision ? `${t("automation.history.decision")}: ${entry.decision}` : "",
            ]
              .filter(Boolean)
              .join(" · "),
          ),
        );
      }

      if (entry.effects) {
        const badges: HTMLElement[] = [];
        if (entry.effects.commentIds.length > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.comments", { count: entry.effects.commentIds.length }),
            ),
          );
        }
        if (entry.effects.subtaskIds.length > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.subtasks", { count: entry.effects.subtaskIds.length }),
            ),
          );
        }
        if (entry.effects.approvalIds.length > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.approvals", { count: entry.effects.approvalIds.length }),
            ),
          );
        }
        if (entry.effects.noteIds.length > 0) {
          badges.push(
            h(
              "span",
              { class: "prood-automation-badge prood-automation-badge-info" },
              t("automation.effects.notes", { count: entry.effects.noteIds.length }),
            ),
          );
        }
        if (entry.effects.httpDispatched) {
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
    if (ifUnassigned) conditions.push(t("automation.summary.unassigned"));
    step(label("when"), conditions.join(" · "));
    step(label("action-field") + " → " + label("action-value"),
      t(!applyEnabled ? "automation.summary.review" :
        reversibleEnabled ? "automation.summary.undo" : "automation.action.apply"));
    for (const action of compoundActions) step(t("automation.compound.type." + action.type));
    if (httpEnabled) step(t("automation.http.heading"), httpMethod);
    return h("section", { class: "prood-automation-summary", "data-testid": "automation-summary" },
      h("h3", { class: "prood-automation-card-title" }, t("automation.summary.heading")),
      steps,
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
          disabled: busy,
          "data-rule": r.rule,
          "data-testid": `automation-rule-item-${r.rule}`,
          "aria-pressed": isSelected ? "true" : "false",
        },
        `${r.rule} (v${r.revision}${r.enabled ? "" : ` · ${t("automation.rule.stopped")}`})`,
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
          disabled: busy,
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
    if (ruleBar.childElementCount) root.append(ruleBar);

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

    // Fieldset 1: Rule Identity & Trigger
    const triggerFs = h(
      "fieldset",
      { class: "prood-automation-fieldset" },
      h("legend", { class: "prood-automation-legend" }, t("automation.trigger.heading")),
    );

    const ruleInputId = "auto-rule-name";
    const ruleHintId = "auto-rule-name-hint";
    const ruleInput = h("input", {
      id: ruleInputId,
      type: "text",
      class: "prood-input",
      maxlength: 80,
      placeholder: t("automation.rule.namePlaceholder"),
      "data-testid": "automation-rule-name",
      "aria-describedby": ruleHintId,
      ...(invalidRuleName ? { "aria-invalid": "true" } : {}),
      disabled: !canManage || busy,
    });
    ruleInput.value = ruleName;
    ruleInput.addEventListener("input", () => {
      ruleName = ruleInput.value;
      const existing = studioOptions?.rules.find((r) => r.rule === ruleName.trim());
      selectedRevision = existing?.revision ?? 0;
      selectedEnabled = existing?.enabled ?? false;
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
    ));

    const whenId = "auto-when";
    const whenSelect = renderSelect(
      whenId,
      "automation-when",
      when,
      [
        { value: "status.changed", label: t("automation.when.statusChanged") },
        { value: "assignee.changed", label: t("automation.when.assigneeChanged") },
        { value: "task.created", label: t("automation.when.taskCreated") },
        { value: "manual", label: t("automation.when.manual") },
      ],
      (val) => {
        when = val as AutomationRuleDefinitionDto["when"];
        fromValue = "";
        toValue = "";
        clearPreviewState();
        render();
      },
      !canManage || busy,
    );
    whenSelect.setAttribute("aria-label", t("automation.when.label"));
    triggerFs.append(whenSelect);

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

    // Fieldset 2: Primary Action
    const actionFs = h(
      "fieldset",
      { class: "prood-automation-fieldset" },
      h("legend", { class: "prood-automation-legend" }, t("automation.action.heading")),
    );
    const fieldId = "auto-action-field";
    const valueId = "auto-action-value";
    actionFs.append(
      h(
        "div",
        { class: "prood-automation-row-2" },
        h(
          "div",
          { class: "prood-automation-field" },
          h("label", { for: fieldId, class: "prood-automation-label" }, t("automation.action.field")),
          renderSelect(
            fieldId,
            "automation-action-field",
            actionField,
            [
              { value: "statusId", label: t("automation.field.status") },
              { value: "assigneeId", label: t("automation.field.assignee") },
            ],
            (val) => {
              actionField = val as AutomationTaskField;
              actionValue =
                actionField === "statusId"
                  ? (studioOptions?.statuses[0]?.id ?? "__null__")
                  : (studioOptions?.members[0]?.id ?? "__null__");
              clearPreviewState();
              render();
            },
            !canManage || busy,
          ),
        ),
        h(
          "div",
          { class: "prood-automation-field" },
          h("label", { for: valueId, class: "prood-automation-label" }, t("automation.action.value")),
          renderSelect(
            valueId,
            "automation-action-value",
            actionValue,
            buildOptionItemsForField(actionField, false, true),
            (val) => {
              actionValue = val;
              clearPreviewState();
            },
            !canManage || busy,
          ),
        ),
      ),
    );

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
          disabled: busy,
        },
        t("automation.btn.preview"),
      );
      const checkGrantsBtn = h(
        "button",
        {
          class: "prood-btn prood-btn-secondary",
          "data-testid": "automation-btn-check-grants",
          disabled: busy,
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
          disabled: busy,
        },
        t("automation.btn.publish"),
      );
      publishBtn.addEventListener("click", () => {
        void runPublish();
      });

      httpFs.append(checkGrantsBtn);
      btnBar.append(previewBtn, publishBtn);
      if (studioOptions.rules.some((rule) => rule.enabled)) {
        const stopBtn = h(
          "button",
          {
            class: "prood-btn prood-btn-ghost",
            "data-testid": "automation-btn-stop",
            id: "auto-stop",
            hidden: !selectedEnabled,
            disabled: busy,
          },
          t("automation.btn.stop"),
        );
        stopBtn.addEventListener("click", () => {
          void runStop();
        });
        btnBar.append(stopBtn);
      }
      controls.append(
        h("p", { class: "prood-automation-hint" }, t("automation.controls.hint")),
        btnBar,
      );
      sideCol.append(controls);
      if (simulationResult || previewData) sideCol.append(renderReviewPanels());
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
  };
}
