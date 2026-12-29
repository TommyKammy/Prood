import { sourceRecords } from "./source-records.js";
import { businessNow } from "./business-clock.js";
import { japanDate } from "@prood/domain";
import type {
  GithubWebhookDeliveryDto,
  ProjectCycleDto,
  ProjectDto,
  ProjectGithubWebhookDto,
  SimilarTaskItemDto,
  TaskDto,
  TriageCountsDto,
} from "@prood/contracts";
import type {
  CycleId,
  ProjectId,
  StatusId,
  TaskPublicId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import { createTask, listProjectTasks, type ApiCallResult } from "./api.js";
import { alertBanner, el } from "./dom.js";
import { translateApiError, type I18nInstance } from "./i18n/messages.js";
import { canManageProject, canWriteProject } from "./project-permissions.js";
import { captureFocusState, restoreFocusState } from "./realtime.js";
import {
  completeProjectCycle,
  createProjectCycle,
  decideTriageTask,
  deleteProjectCycle,
  deleteProjectGithubWebhook,
  findSimilarTasks,
  getProjectGithubWebhook,
  listProjectCycles,
  listProjectGithubWebhookDeliveries,
  listProjectTriageTasks,
  updateProjectCycle,
  upsertProjectGithubWebhook,
} from "./task-api.js";

export type DevFlowTab = "triage" | "cycles" | "webhook";
export type TriageFilterState =
  | "pending"
  | "snoozed"
  | "accepted"
  | "declined"
  | "merged";

export interface DevFlowViewContext {
  workspaceId: WorkspaceId;
  project: ProjectDto;
  userId: UserId;
}

export interface DevFlowViewOptions extends DevFlowViewContext {
  i18n: I18nInstance;
  onOpenTask?: (taskId: TaskPublicId) => void;
}

export interface DevFlowViewController {
  readonly element: HTMLElement;
  setContext(ctx: DevFlowViewContext): void;
  setI18n(i18n: I18nInstance): void;
  refresh(): void;
  destroy(): void;
}

interface TriageCreateDraft {
  title: string;
  description: string;
}

interface CycleCreateDraft {
  name: string;
  startsOn: string;
  endsOn: string;
  status: "upcoming" | "active";
}

interface WebhookFormDraft {
  repositoryFullName: string;
  enabled: boolean;
  prOpenedStatusId: string;
  prMergedStatusId: string;
  issueClosedStatusId: string;
  triageNewIssues: boolean;
  rotateSecret: boolean;
}

const triageDraftByKey = new Map<string, TriageCreateDraft>();
const cycleDraftByKey = new Map<string, CycleCreateDraft>();
const webhookDraftByKey = new Map<string, WebhookFormDraft>();
const webhookDraftEditedByKey = new Set<string>();

function defaultSnoozeDateIso(): string {
  const dt = new Date(businessNow().getTime() + 7 * 86_400_000);
  return japanDate(dt);
}

function defaultCycleDates(): { startsOn: string; endsOn: string } {
  const start = businessNow();
  const end = new Date(start.getTime() + 14 * 86_400_000);
  return {
    startsOn: japanDate(start),
    endsOn: japanDate(end),
  };
}

export function renderDevFlowView(
  opts: DevFlowViewOptions,
): DevFlowViewController {
  let i18n = opts.i18n;
  let workspaceId = opts.workspaceId;
  let project = opts.project;
  let userId = opts.userId;

  let activeTab: DevFlowTab = "triage";
  let triageFilter: TriageFilterState = "pending";
  let loading = false;
  let notice = "";
  let error = "";

  let triageTasks: TaskDto[] = [];
  let sources: Record<string, import("@prood/domain").TaskSourceLink[]> = {};
  function clearDeniedTriage(status: number) {
    if (![401, 403, 404].includes(status)) return;
    triageTasks = [];
    sources = {};
    triageCursor = null;
    triageCounts = { pending: 0, snoozed: 0, totalQueue: 0 };
  }
  let triageCursor: string | null = null;
  let triageCounts: TriageCountsDto = { pending: 0, snoozed: 0, totalQueue: 0 };
  let snoozeDates = new Map<TaskPublicId, string>();
  let similarByTaskId = new Map<TaskPublicId, SimilarTaskItemDto[]>();
  let similarLoadingIds = new Set<TaskPublicId>();

  let cycles: ProjectCycleDto[] = [];
  let expandedCycleId: CycleId | null = null;
  let cycleTasksById = new Map<CycleId, TaskDto[]>();
  let carryOverTargetByCycle = new Map<CycleId, string>();

  let webhook: ProjectGithubWebhookDto | null = null;
  let deliveries: GithubWebhookDeliveryDto[] = [];
  let generatedSecretBanner: { secret: string; path: string } | null = null;

  let loadSeq = 0;
  let triageSeq = 0;
  let cycleSeq = 0;
  let webhookSeq = 0;
  const similarSeqByTaskId = new Map<TaskPublicId, number>();
  let destroyed = false;
  let busy = false;
  let isComposing = false;
  let pendingRenderAfterCompose = false;
  let webhookSecretDraft = "";
  const domListeners = new AbortController();

  const root = el("div", {
    cls: "prood-dev-flow-view",
    attrs: { "data-testid": "dev-flow-view" },
  });
  root.addEventListener(
    "compositionstart",
    () => {
      isComposing = true;
    },
    { signal: domListeners.signal },
  );
  root.addEventListener(
    "compositionend",
    () => {
      isComposing = false;
      if (pendingRenderAfterCompose) {
        pendingRenderAfterCompose = false;
        render();
      }
    },
    { signal: domListeners.signal },
  );

  function ctxKey(): string {
    return `${workspaceId}:${project.id}:${userId}`;
  }

  function getTriageDraft(): TriageCreateDraft {
    let draft = triageDraftByKey.get(ctxKey());
    if (!draft) {
      draft = { title: "", description: "" };
      triageDraftByKey.set(ctxKey(), draft);
    }
    return draft;
  }

  function getCycleDraft(): CycleCreateDraft {
    let draft = cycleDraftByKey.get(ctxKey());
    if (!draft) {
      const dates = defaultCycleDates();
      draft = {
        name: "",
        startsOn: dates.startsOn,
        endsOn: dates.endsOn,
        status: "upcoming",
      };
      cycleDraftByKey.set(ctxKey(), draft);
    }
    return draft;
  }

  function getWebhookDraft(): WebhookFormDraft {
    let draft = webhookDraftByKey.get(ctxKey());
    if (!draft) {
      draft = {
        repositoryFullName: webhook?.repositoryFullName ?? "",
        enabled: webhook?.enabled ?? true,
        prOpenedStatusId: webhook?.prOpenedStatusId ?? "",
        prMergedStatusId: webhook?.prMergedStatusId ?? "",
        issueClosedStatusId: webhook?.issueClosedStatusId ?? "",
        triageNewIssues: webhook?.triageNewIssues ?? false,
        rotateSecret: false,
      };
      webhookDraftByKey.set(ctxKey(), draft);
    }
    return draft;
  }

  function translateError<T>(res: ApiCallResult<T>): string {
    if (res.ok) return "";
    return translateApiError(i18n, res.messageKey);
  }

  async function loadAll(options?: { silent?: boolean }): Promise<void> {
    if (destroyed) return;
    const seq = ++loadSeq;
    const expectedKey = ctxKey();
    const targetProjectId = project.id;
    const targetTriageFilter = triageFilter;
    triageCursor = null;
    const silent = options?.silent === true && !loading;
    if (!silent) {
      loading = true;
      render();
    }

    const [triageRes, cyclesRes, webhookRes, deliveriesRes] = await Promise.all(
      [
        listProjectTriageTasks(targetProjectId, targetTriageFilter, 50),
        listProjectCycles(targetProjectId),
        getProjectGithubWebhook(targetProjectId),
        listProjectGithubWebhookDeliveries(targetProjectId, 20),
      ],
    );
    if (destroyed || seq !== loadSeq || ctxKey() !== expectedKey) return;
    loading = false;

    const fetchErrors: string[] = [];
    if (triageRes.ok) {
      triageTasks = triageRes.data.tasks;
      sources = triageRes.data.sourceLinksByTask ?? {};
      triageCursor = triageRes.data.nextCursor ?? null;
      triageCounts = triageRes.data.counts;
    } else {
      clearDeniedTriage(triageRes.status);
      fetchErrors.push(translateError(triageRes));
    }

    if (cyclesRes.ok) {
      cycles = cyclesRes.data.cycles;
    } else {
      fetchErrors.push(translateError(cyclesRes));
    }
    if (webhookRes.ok) {
      webhook = webhookRes.data.webhook;
      if (!webhookDraftEditedByKey.has(expectedKey)) {
        if (webhook) {
          webhookDraftByKey.set(expectedKey, {
            repositoryFullName: webhook.repositoryFullName,
            enabled: webhook.enabled,
            prOpenedStatusId: webhook.prOpenedStatusId ?? "",
            prMergedStatusId: webhook.prMergedStatusId ?? "",
            issueClosedStatusId: webhook.issueClosedStatusId ?? "",
            triageNewIssues: webhook.triageNewIssues,
            rotateSecret: false,
          });
        } else {
          webhookDraftByKey.delete(expectedKey);
        }
      }
    } else {
      fetchErrors.push(translateError(webhookRes));
    }
    if (deliveriesRes.ok) {
      deliveries = deliveriesRes.data.deliveries;
    } else {
      fetchErrors.push(translateError(deliveriesRes));
    }

    if (fetchErrors.length > 0) {
      if (!error) {
        error = fetchErrors[0]!;
      }
    } else if (!silent) {
      error = "";
    } else {
      error = "";
    }

    const targetCycleId = expandedCycleId;
    if (targetCycleId) {
      const stillExists = cycles.some((c) => c.id === targetCycleId);
      if (stillExists) {
        const tasksRes = await listProjectTasks(targetProjectId, {
          status: "",
          assignee: "",
          dueBucket: "",
          completion: "all",
          includeSubtasks: true,
          asOfDate: "",
          cycle: targetCycleId,
        });
        if (destroyed || seq !== loadSeq || ctxKey() !== expectedKey) return;
        if (tasksRes.ok) {
          cycleTasksById.set(targetCycleId, tasksRes.data.tasks);
        }
      } else {
        expandedCycleId = null;
      }
    }
    render();
  }

  async function submitTriageCreate(): Promise<void> {
    if (!canWriteProject(project) || busy) return;
    const draft = getTriageDraft();
    const trimmed = draft.title.trim();
    if (!trimmed) return;
    busy = true;
    try {
      const seq = ++triageSeq;
      const expectedKey = ctxKey();
      const res = await createTask(project.id, {
        title: trimmed,
        description: draft.description.trim(),
        triageState: "pending",
      });
      if (destroyed || seq !== triageSeq || ctxKey() !== expectedKey) return;
      if (!res.ok) {
        error = translateError(res);
        notice = "";
        render();
        return;
      }
      triageDraftByKey.set(expectedKey, { title: "", description: "" });
      error = "";
      triageFilter = "pending";
      await loadAll();
    } finally {
      busy = false;
    }
  }

  async function handleTriageDecision(
    task: TaskDto,
    decision: "accept" | "decline" | "snooze" | "merge" | "reopen",
    extra?: {
      cycleId?: CycleId | null;
      statusId?: StatusId | null;
      snoozedUntil?: string;
      duplicateOfTaskId?: TaskPublicId;
      markCompleted?: boolean;
    },
  ): Promise<void> {
    if (!canWriteProject(project) || busy) return;
    busy = true;
    try {
      const seq = ++triageSeq;
      const expectedKey = ctxKey();
      const res = await decideTriageTask(project.id, task.id, {
        expectedVersion: task.version,
        decision,
        ...extra,
      });
      if (destroyed || seq !== triageSeq || ctxKey() !== expectedKey) return;
      if (!res.ok) {
        error = translateError(res);
        notice = "";
        render();
        return;
      }
      similarByTaskId.delete(task.id);
      error = "";
      await loadAll();
    } finally {
      busy = false;
    }
  }

  async function handleFindSimilar(task: TaskDto): Promise<void> {
    const seq = (similarSeqByTaskId.get(task.id) ?? 0) + 1;
    similarSeqByTaskId.set(task.id, seq);
    const expectedKey = ctxKey();
    similarLoadingIds.add(task.id);
    render();
    const res = await findSimilarTasks(task.id, {
      scope: "project",
      limit: 5,
    });
    if (
      destroyed ||
      similarSeqByTaskId.get(task.id) !== seq ||
      ctxKey() !== expectedKey
    ) {
      return;
    }
    similarLoadingIds.delete(task.id);
    if (res.ok) {
      similarByTaskId.set(task.id, res.data.items);
    } else {
      error = translateError(res);
    }
    render();
  }

  async function submitCreateCycle(): Promise<void> {
    if (!canWriteProject(project) || busy) return;
    const draft = getCycleDraft();
    if (!draft.name.trim()) return;
    busy = true;
    try {
      const seq = ++cycleSeq;
      const expectedKey = ctxKey();
      const res = await createProjectCycle(project.id, {
        name: draft.name.trim(),
        startsOn: draft.startsOn,
        endsOn: draft.endsOn,
        status: draft.status,
      });
      if (destroyed || seq !== cycleSeq || ctxKey() !== expectedKey) return;
      if (!res.ok) {
        error = translateError(res);
        notice = "";
        render();
        return;
      }
      const dates = defaultCycleDates();
      cycleDraftByKey.set(expectedKey, {
        name: "",
        startsOn: dates.startsOn,
        endsOn: dates.endsOn,
        status: "upcoming",
      });
      error = "";
      await loadAll();
    } finally {
      busy = false;
    }
  }

  async function handleStartCycle(cycle: ProjectCycleDto): Promise<void> {
    if (!canWriteProject(project) || busy) return;
    busy = true;
    try {
      const seq = ++cycleSeq;
      const expectedKey = ctxKey();
      const res = await updateProjectCycle(project.id, cycle.id, {
        expectedVersion: cycle.version,
        status: "active",
      });
      if (destroyed || seq !== cycleSeq || ctxKey() !== expectedKey) return;
      if (!res.ok) {
        error = translateError(res);
        render();
        return;
      }
      error = "";
      await loadAll();
    } finally {
      busy = false;
    }
  }

  async function handleCompleteCycle(cycle: ProjectCycleDto): Promise<void> {
    if (!canWriteProject(project) || busy) return;
    busy = true;
    try {
      const seq = ++cycleSeq;
      const expectedKey = ctxKey();
      const carryOver = carryOverTargetByCycle.get(cycle.id) || "";
      const res = await completeProjectCycle(project.id, cycle.id, {
        expectedVersion: cycle.version,
        carryOverCycleId: (carryOver || null) as CycleId | null,
      });
      if (destroyed || seq !== cycleSeq || ctxKey() !== expectedKey) return;
      if (!res.ok) {
        error = translateError(res);
        render();
        return;
      }
      error = "";
      await loadAll();
    } finally {
      busy = false;
    }
  }

  async function handleDeleteCycle(cycle: ProjectCycleDto): Promise<void> {
    if (!canWriteProject(project) || busy) return;
    busy = true;
    try {
      const seq = ++cycleSeq;
      const expectedKey = ctxKey();
      const res = await deleteProjectCycle(project.id, cycle.id, cycle.version);
      if (destroyed || seq !== cycleSeq || ctxKey() !== expectedKey) return;
      if (!res.ok) {
        error = translateError(res);
        render();
        return;
      }
      error = "";
      await loadAll();
    } finally {
      busy = false;
    }
  }

  async function toggleCycleTasks(cycleId: CycleId): Promise<void> {
    if (expandedCycleId === cycleId) {
      expandedCycleId = null;
      render();
      return;
    }
    expandedCycleId = cycleId;
    const seq = ++cycleSeq;
    const expectedKey = ctxKey();
    const res = await listProjectTasks(project.id, {
      status: "",
      assignee: "",
      dueBucket: "",
      completion: "all",
      includeSubtasks: true,
      asOfDate: "",
      cycle: cycleId,
    });
    if (destroyed || seq !== cycleSeq || ctxKey() !== expectedKey) return;
    if (res.ok) {
      cycleTasksById.set(cycleId, res.data.tasks);
    }
    render();
  }

  async function submitSaveWebhook(): Promise<void> {
    if (!canManageProject(project) || busy) return;
    busy = true;
    try {
      const draft = getWebhookDraft();
      const seq = ++webhookSeq;
      const expectedKey = ctxKey();
      const res = await upsertProjectGithubWebhook(project.id, {
        ...(webhook ? { expectedVersion: webhook.version } : {}),
        repositoryFullName: draft.repositoryFullName.trim(),
        enabled: draft.enabled,
        prOpenedStatusId: (draft.prOpenedStatusId || null) as StatusId | null,
        prMergedStatusId: (draft.prMergedStatusId || null) as StatusId | null,
        issueClosedStatusId: (draft.issueClosedStatusId || null) as StatusId | null,
        triageNewIssues: draft.triageNewIssues,
        ...(webhookSecretDraft.trim() ? { secret: webhookSecretDraft.trim() } : {}),
        ...(draft.rotateSecret ? { rotateSecret: true } : {}),
      });
      if (destroyed || seq !== webhookSeq || ctxKey() !== expectedKey) return;
      if (!res.ok) {
        error = translateError(res);
        notice = "";
        render();
        return;
      }
      webhook = res.data.webhook;
      webhookSecretDraft = "";
      if (res.data.generatedSecret && webhook) {
        generatedSecretBanner = {
          secret: res.data.generatedSecret,
          path: webhook.webhookPath,
        };
      }
      if (webhook) {
        webhookDraftByKey.set(expectedKey, {
          repositoryFullName: webhook.repositoryFullName,
          enabled: webhook.enabled,
          prOpenedStatusId: webhook.prOpenedStatusId ?? "",
          prMergedStatusId: webhook.prMergedStatusId ?? "",
          issueClosedStatusId: webhook.issueClosedStatusId ?? "",
          triageNewIssues: webhook.triageNewIssues,
          rotateSecret: false,
        });
      }
      webhookDraftEditedByKey.delete(expectedKey);
      error = "";
      await loadAll();
    } finally {
      busy = false;
    }
  }

  async function handleDeleteWebhook(): Promise<void> {
    if (!canManageProject(project) || !webhook || busy) return;
    busy = true;
    try {
      const seq = ++webhookSeq;
      const expectedKey = ctxKey();
      const res = await deleteProjectGithubWebhook(project.id, webhook.version);
      if (destroyed || seq !== webhookSeq || ctxKey() !== expectedKey) return;
      if (!res.ok) {
        error = translateError(res);
        render();
        return;
      }
      webhook = null;
      webhookSecretDraft = "";
      generatedSecretBanner = null;
      webhookDraftByKey.delete(expectedKey);
      webhookDraftEditedByKey.delete(expectedKey);
      error = "";
      await loadAll();
    } finally {
      busy = false;
    }
  }

  function renderTriageTab(canWrite: boolean): HTMLElement {
    const { t } = i18n;
    const container = el("div", {
      cls: "prood-portfolios-tab-content",
      attrs: { "data-dev-flow-panel": "triage" },
    });

    const filterRow = el("div", { cls: "prood-portfolios-tabs" });
    const filters: TriageFilterState[] = [
      "pending",
      "snoozed",
      "accepted",
      "declined",
      "merged",
    ];
    for (const f of filters) {
      const countSuffix =
        f === "pending"
          ? ` (${triageCounts.pending})`
          : f === "snoozed"
            ? ` (${triageCounts.snoozed})`
            : "";
      filterRow.appendChild(
        el("button", {
          type: "button",
          cls: `prood-portfolios-tab${triageFilter === f ? " is-active" : ""}`,
          attrs: { "data-triage-filter": f },
          text: `${t(`devFlow.triage.${f}`)}${countSuffix}`,
          on: {
            click: () => {
              if (triageFilter === f) return;
              triageFilter = f;
              void loadAll();
            },
          },
        }),
      );
    }
    container.appendChild(filterRow);

    if (canWrite) {
      const draft = getTriageDraft();
      const titleInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: draft.title,
        attrs: {
          "data-triage-create-title": true,
          "aria-label": t("devFlow.triage.titleLabel"),
          placeholder: t("devFlow.triage.titleLabel"),
        },
        on: {
          input: () => {
            getTriageDraft().title = titleInput.value;
          },
        },
      });
      const descInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: draft.description,
        attrs: {
          "data-triage-create-desc": true,
          "aria-label": t("devFlow.triage.descLabel"),
          placeholder: t("devFlow.triage.descLabel"),
        },
        on: {
          input: () => {
            getTriageDraft().description = descInput.value;
          },
        },
      });
      container.appendChild(
        el(
          "form",
          {
            cls: "prood-portfolios-create-form",
            attrs: { "data-triage-create-form": true },
            on: {
              submit: (e) => {
                e.preventDefault();
                void submitTriageCreate();
              },
            },
          },
          el("h2", { cls: "prood-view-subtitle", text: t("devFlow.triage.addTitle") }),
          el(
            "div",
            { cls: "prood-portfolios-form-grid" },
            titleInput,
            descInput,
            el("button", {
              type: "submit",
              cls: "prood-btn-primary",
              attrs: { "data-triage-create-submit": true },
              text: t("devFlow.triage.addButton"),
            }),
          ),
        ),
      );
    }

    if (triageTasks.length === 0) {
      container.appendChild(
        el("p", {
          cls: "prood-muted",
          attrs: { "data-triage-empty": true },
          text: t("devFlow.triage.empty"),
        }),
      );
      return container;
    }

    const activeCycle = cycles.find((c) => c.status === "active") ?? null;
    const listEl = el("div", {
      cls: "prood-dev-flow-list",
      attrs: { "data-triage-list": true },
    });

    for (const task of triageTasks) {
      const snoozeVal = snoozeDates.get(task.id) ?? defaultSnoozeDateIso();
      const snoozeInput = el("input", {
        type: "date",
        cls: "prood-input",
        val: snoozeVal,
        disabled: !canWrite,
        attrs: {
          "data-triage-snooze-date": task.id,
          "aria-label": t("devFlow.triage.snooze"),
        },
        on: {
          change: () => {
            snoozeDates.set(task.id, snoozeInput.value);
          },
        },
      });

      const similarItems = similarByTaskId.get(task.id);
      const isSimilarLoading = similarLoadingIds.has(task.id);

      const card = el(
        "article",
        {
          cls: "prood-dev-flow-card",
          attrs: { "data-triage-item": task.id },
        },
        el(
          "div",
          { cls: "prood-dev-flow-card-head" },
          el(
            "div",
            { cls: "prood-dev-flow-actions" },
            task.issueKey
              ? el("code", { cls: "prood-key-badge", text: task.issueKey })
              : null,
            el("button", {
              type: "button",
              cls: "prood-link-button",
              attrs: { "data-triage-open-task": task.id },
              text: task.title,
              on: {
                click: () => opts.onOpenTask?.(task.id),
              },
            }),
            el("span", {
              cls: "prood-triage-badge",
              text: t(`devFlow.triage.state.${task.triageState}`),
            }),
          ),
          el("span", {
            cls: "prood-muted",
            text: task.triageSnoozedUntil
              ? `→ ${task.triageSnoozedUntil}`
              : task.triageMergedIntoTaskId ?? "",
          }),
        ),
        sourceRecords(sources[task.id], t),
        task.description
          ? el("p", { cls: "prood-muted", text: task.description })
          : null,
        el(
          "div",
          { cls: "prood-dev-flow-actions" },
          canWrite && task.triageState !== "accepted"
            ? el("button", {
                type: "button",
                cls: "prood-btn-primary prood-btn-compact",
                attrs: { "data-triage-accept": task.id },
                text: t("devFlow.triage.accept"),
                on: {
                  click: () =>
                    void handleTriageDecision(task, "accept", {
                      ...(activeCycle && !task.cycleId
                        ? { cycleId: activeCycle.id }
                        : {}),
                    }),
                },
              })
            : null,
          canWrite && task.triageState !== "declined"
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: { "data-triage-decline": task.id },
                text: t("devFlow.triage.decline"),
                on: { click: () => void handleTriageDecision(task, "decline") },
              })
            : null,
          canWrite
            ? el(
                "div",
                { cls: "prood-dev-flow-actions" },
                snoozeInput,
                el("button", {
                  type: "button",
                  cls: "prood-btn-secondary prood-btn-compact",
                  attrs: { "data-triage-snooze": task.id },
                  text: t("devFlow.triage.snooze"),
                  on: {
                    click: () =>
                      void handleTriageDecision(task, "snooze", {
                        snoozedUntil: snoozeInput.value || defaultSnoozeDateIso(),
                      }),
                  },
                }),
              )
            : null,
          canWrite && task.triageState !== "pending"
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                attrs: { "data-triage-reopen": task.id },
                text: t("devFlow.triage.reopen"),
                on: { click: () => void handleTriageDecision(task, "reopen") },
              })
            : null,
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: isSimilarLoading,
            attrs: { "data-triage-find-similar": task.id },
            text: t("devFlow.triage.findSimilar"),
            on: { click: () => void handleFindSimilar(task) },
          }),
        ),
        similarItems !== undefined
          ? el(
              "div",
              {
                cls: "prood-dev-flow-similar-box",
                attrs: { "data-triage-similar-list": task.id },
              },
              similarItems.length === 0
                ? el("span", { cls: "prood-muted", text: t("devFlow.triage.noSimilar") })
                : null,
              ...similarItems.map((item) =>
                el(
                  "div",
                  { cls: "prood-dev-flow-card-head" },
                  el(
                    "span",
                    { cls: "prood-dev-flow-actions" },
                    el("button", {
                      type: "button",
                      cls: "prood-link-button",
                      text: `${item.task.issueKey ? `${item.task.issueKey} ` : ""}${item.task.title}`,
                      on: { click: () => opts.onOpenTask?.(item.task.id) },
                    }),
                    el("span", {
                      cls: "prood-count",
                      text: t("taskPane.devFlow.similarityScore", {
                        percent: Math.round(item.score * 100),
                      }),
                    }),
                  ),
                  canWrite && task.triageState !== "merged"
                    ? el("button", {
                        type: "button",
                        cls: "prood-btn-secondary prood-btn-compact",
                        attrs: {
                          "data-triage-merge": task.id,
                          "data-triage-merge-target": item.task.id,
                        },
                        text: t("devFlow.triage.mergeDuplicate"),
                        on: {
                          click: () =>
                            void handleTriageDecision(task, "merge", {
                              duplicateOfTaskId: item.task.id,
                              markCompleted: true,
                            }),
                        },
                      })
                    : null,
                ),
              ),
            )
          : null,
      );
      listEl.appendChild(card);
    }

    container.appendChild(listEl);
    if (triageCursor) {
      const cursor = triageCursor;
      const more = el("button", { type: "button", cls: "prood-btn", text: t("search.next") });
      more.onclick = async () => {
        const seq = loadSeq;
        more.disabled = true;
        const page = await listProjectTriageTasks(project.id, triageFilter, 50, cursor);
        if (destroyed || seq !== loadSeq || cursor !== triageCursor) return;
        if (page.ok) {
          triageTasks.push(...page.data.tasks);
          Object.assign(sources, page.data.sourceLinksByTask);
          triageCursor = page.data.nextCursor ?? null;
          error = "";
        } else {
          clearDeniedTriage(page.status);
          error = translateError(page);
        }
        render();
      };
      container.appendChild(more);
    }
    return container;
  }

  function renderCyclesTab(canWrite: boolean): HTMLElement {
    const { t } = i18n;
    const container = el("div", {
      cls: "prood-portfolios-tab-content",
      attrs: { "data-dev-flow-panel": "cycles" },
    });

    if (canWrite) {
      const draft = getCycleDraft();
      const nameInput = el("input", {
        type: "text",
        cls: "prood-input",
        val: draft.name,
        attrs: {
          "data-cycle-name-input": true,
          "aria-label": t("devFlow.cycles.nameLabel"),
          placeholder: t("devFlow.cycles.nameLabel"),
        },
        on: { input: () => { getCycleDraft().name = nameInput.value; } },
      });
      const startInput = el("input", {
        type: "date",
        cls: "prood-input",
        val: draft.startsOn,
        attrs: {
          "data-cycle-start-input": true,
          "aria-label": t("devFlow.cycles.startsOnLabel"),
        },
        on: { change: () => { getCycleDraft().startsOn = startInput.value; } },
      });
      const endInput = el("input", {
        type: "date",
        cls: "prood-input",
        val: draft.endsOn,
        attrs: {
          "data-cycle-end-input": true,
          "aria-label": t("devFlow.cycles.endsOnLabel"),
        },
        on: { change: () => { getCycleDraft().endsOn = endInput.value; } },
      });
      const statusSelect = el(
        "select",
        {
          cls: "prood-select",
          attrs: {
            "data-cycle-status-select": true,
            "aria-label": t("devFlow.cycles.statusLabel"),
          },
          on: {
            change: () => {
              getCycleDraft().status = statusSelect.value as "upcoming" | "active";
            },
          },
        },
        el("option", {
          val: "upcoming",
          text: t("devFlow.cycles.status.upcoming"),
          selected: draft.status === "upcoming",
        }),
        el("option", {
          val: "active",
          text: t("devFlow.cycles.status.active"),
          selected: draft.status === "active",
        }),
      );
      container.appendChild(
        el(
          "form",
          {
            cls: "prood-portfolios-create-form",
            attrs: { "data-cycle-create-form": true },
            on: {
              submit: (e) => {
                e.preventDefault();
                void submitCreateCycle();
              },
            },
          },
          el("h2", { cls: "prood-view-subtitle", text: t("devFlow.cycles.createTitle") }),
          el(
            "div",
            { cls: "prood-portfolios-form-grid" },
            nameInput,
            startInput,
            endInput,
            statusSelect,
            el("button", {
              type: "submit",
              cls: "prood-btn-primary",
              attrs: { "data-cycle-create-submit": true },
              text: t("devFlow.cycles.createButton"),
            }),
          ),
        ),
      );
    }

    if (cycles.length === 0) {
      container.appendChild(
        el("p", {
          cls: "prood-muted",
          attrs: { "data-cycles-empty": true },
          text: t("devFlow.cycles.empty"),
        }),
      );
      return container;
    }

    const hasActiveCycle = cycles.some((c) => c.status === "active");
    const listEl = el("div", {
      cls: "prood-dev-flow-list",
      attrs: { "data-cycles-list": true },
    });

    for (const cycle of cycles) {
      const isExpanded = expandedCycleId === cycle.id;
      const carryCandidates = cycles.filter(
        (other) => other.id !== cycle.id && other.status !== "completed",
      );
      const selectedCarry = carryOverTargetByCycle.get(cycle.id) ?? "";
      const carrySelect = el(
        "select",
        {
          cls: "prood-select",
          disabled: !canWrite,
          attrs: {
            "data-cycle-carryover": cycle.id,
            "aria-label": t("devFlow.cycles.carryOverNone"),
          },
          on: {
            change: () => {
              carryOverTargetByCycle.set(cycle.id, carrySelect.value);
            },
          },
        },
        el("option", {
          val: "",
          text: t("devFlow.cycles.carryOverNone"),
          selected: selectedCarry === "",
        }),
        ...carryCandidates.map((cand) =>
          el("option", {
            val: cand.id,
            text: `#${cand.number} · ${cand.name}`,
            selected: cand.id === selectedCarry,
          }),
        ),
      );

      const cycleTasks = cycleTasksById.get(cycle.id) ?? [];
      listEl.appendChild(
        el(
          "article",
          {
            cls: "prood-dev-flow-card",
            attrs: { "data-cycle-card": cycle.id },
          },
          el(
            "div",
            { cls: "prood-dev-flow-card-head" },
            el(
              "div",
              { cls: "prood-dev-flow-actions" },
              el("strong", { text: `#${cycle.number} · ${cycle.name}` }),
              el("span", {
                cls: "prood-triage-badge",
                text: t(`devFlow.cycles.status.${cycle.status}`),
              }),
              el("span", {
                cls: "prood-muted",
                text: `${cycle.startsOn} → ${cycle.endsOn}`,
              }),
            ),
            el("span", {
              cls: "prood-count",
              attrs: { "data-cycle-progress-text": cycle.id },
              text: t("devFlow.cycles.progressSummary", {
                completed: cycle.completedTasks,
                total: cycle.totalTasks,
                percent: cycle.completionPercent,
              }),
            }),
          ),
          el("progress", {
            cls: "prood-dev-flow-progress",
            attrs: {
              max: 100,
              value: Math.max(0, Math.min(100, cycle.completionPercent)),
              "aria-label": t("devFlow.cycles.progressSummary", {
                completed: cycle.completedTasks,
                total: cycle.totalTasks,
                percent: cycle.completionPercent,
              }),
            },
          }),
          el(
            "div",
            { cls: "prood-dev-flow-actions" },
            canWrite && cycle.status === "upcoming" && !hasActiveCycle
              ? el("button", {
                  type: "button",
                  cls: "prood-btn-primary prood-btn-compact",
                  attrs: { "data-cycle-start": cycle.id },
                  text: t("devFlow.cycles.start"),
                  on: { click: () => void handleStartCycle(cycle) },
                })
              : null,
            canWrite && cycle.status !== "completed"
              ? el(
                  "div",
                  { cls: "prood-dev-flow-actions" },
                  carryCandidates.length > 0 ? carrySelect : null,
                  el("button", {
                    type: "button",
                    cls: "prood-btn-secondary prood-btn-compact",
                    attrs: { "data-cycle-complete": cycle.id },
                    text: t("devFlow.cycles.complete"),
                    on: { click: () => void handleCompleteCycle(cycle) },
                  }),
                )
              : null,
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: { "data-cycle-toggle-tasks": cycle.id },
              text: isExpanded
                ? t("devFlow.cycles.hideTasks")
                : t("devFlow.cycles.viewTasks"),
              on: { click: () => void toggleCycleTasks(cycle.id) },
            }),
            canWrite
              ? el("button", {
                  type: "button",
                  cls: "prood-btn-secondary prood-btn-compact",
                  attrs: { "data-cycle-delete": cycle.id },
                  text: t("devFlow.cycles.delete"),
                  on: { click: () => void handleDeleteCycle(cycle) },
                })
              : null,
          ),
          isExpanded
            ? el(
                "div",
                {
                  cls: "prood-dev-flow-similar-box",
                  attrs: { "data-cycle-tasks-panel": cycle.id },
                },
                cycleTasks.length === 0
                  ? el("span", { cls: "prood-muted", text: t("devFlow.cycles.noTasks") })
                  : null,
                ...cycleTasks.map((ct) =>
                  el(
                    "div",
                    { cls: "prood-gh-link-row" },
                    el("button", {
                      type: "button",
                      cls: "prood-link-button",
                      text: `${ct.issueKey ? `${ct.issueKey} ` : ""}${ct.title}`,
                      on: { click: () => opts.onOpenTask?.(ct.id) },
                    }),
                    el("span", {
                      cls: "prood-muted",
                      text: ct.completedAt ? "✓" : "",
                    }),
                  ),
                ),
              )
            : null,
        ),
      );
    }

    container.appendChild(listEl);
    return container;
  }

  function renderWebhookTab(): HTMLElement {
    const { t } = i18n;
    const isAdmin = canManageProject(project);
    const draft = getWebhookDraft();

    const container = el("div", {
      cls: "prood-portfolios-tab-content",
      attrs: { "data-dev-flow-panel": "webhook" },
    });

    if (generatedSecretBanner) {
      container.appendChild(
        el(
          "div",
          {
            cls: "prood-status-banner",
            attrs: { "data-gh-generated-banner": true },
          },
          el("strong", { text: t("devFlow.webhook.generatedBanner") }),
          " ",
          el("code", {
            attrs: { "data-gh-generated-secret": true },
            text: generatedSecretBanner.secret,
          }),
          " · ",
          el("code", {
            attrs: { "data-gh-webhook-path": true },
            text: generatedSecretBanner.path,
          }),
        ),
      );
    }

    const repoInput = el("input", {
      type: "text",
      cls: "prood-input",
      val: draft.repositoryFullName,
      disabled: !isAdmin,
      attrs: {
        "data-gh-repo-input": true,
        placeholder: "owner/repo",
      },
      on: {
        input: () => {
          webhookDraftEditedByKey.add(ctxKey());
          getWebhookDraft().repositoryFullName = repoInput.value;
        },
      },
    });
    const enabledCheck = el("input", {
      type: "checkbox",
      checked: draft.enabled,
      disabled: !isAdmin,
      attrs: { "data-gh-enabled-checkbox": true },
      on: {
        change: () => {
          webhookDraftEditedByKey.add(ctxKey());
          getWebhookDraft().enabled = enabledCheck.checked;
        },
      },
    });
    const triageNewCheck = el("input", {
      type: "checkbox",
      checked: draft.triageNewIssues,
      disabled: !isAdmin,
      attrs: { "data-gh-triage-issues-checkbox": true },
      on: {
        change: () => {
          webhookDraftEditedByKey.add(ctxKey());
          getWebhookDraft().triageNewIssues = triageNewCheck.checked;
        },
      },
    });
    const rotateCheck = el("input", {
      type: "checkbox",
      checked: draft.rotateSecret,
      disabled: !isAdmin,
      attrs: { "data-gh-rotate-checkbox": true },
      on: {
        change: () => {
          webhookDraftEditedByKey.add(ctxKey());
          getWebhookDraft().rotateSecret = rotateCheck.checked;
        },
      },
    });
    const secretInput = el("input", {
      type: "password",
      cls: "prood-input",
      val: webhookSecretDraft,
      disabled: !isAdmin,
      attrs: {
        "data-gh-secret-input": true,
        placeholder: "whsec_... (>= 16 chars)",
      },
      on: {
        input: () => {
          webhookDraftEditedByKey.add(ctxKey());
          webhookSecretDraft = secretInput.value;
        },
      },
    });

    function buildStatusSelect(
      keyAttr: string,
      selectedVal: string,
      onChange: (val: string) => void,
    ): HTMLSelectElement {
      const sel = el(
        "select",
        {
          cls: "prood-select",
          disabled: !isAdmin,
          attrs: { [keyAttr]: true },
          on: {
            change: () => {
              webhookDraftEditedByKey.add(ctxKey());
              onChange(sel.value);
            },
          },
        },
        el("option", {
          val: "",
          text: t("devFlow.webhook.noTransition"),
          selected: selectedVal === "",
        }),
        ...project.statuses.map((s) =>
          el("option", {
            val: s.id,
            text: s.name,
            selected: s.id === selectedVal,
          }),
        ),
      );
      sel.value = selectedVal;
      return sel;
    }

    const prOpenSelect = buildStatusSelect(
      "data-gh-pr-opened-select",
      draft.prOpenedStatusId,
      (v) => { getWebhookDraft().prOpenedStatusId = v; },
    );
    const prMergedSelect = buildStatusSelect(
      "data-gh-pr-merged-select",
      draft.prMergedStatusId,
      (v) => { getWebhookDraft().prMergedStatusId = v; },
    );
    const issueClosedSelect = buildStatusSelect(
      "data-gh-issue-closed-select",
      draft.issueClosedStatusId,
      (v) => { getWebhookDraft().issueClosedStatusId = v; },
    );

    const form = el(
      "form",
      {
        cls: "prood-portfolios-create-form",
        attrs: { "data-gh-webhook-form": true },
        on: {
          submit: (e) => {
            e.preventDefault();
            void submitSaveWebhook();
          },
        },
      },
      el("h2", { cls: "prood-view-subtitle", text: t("devFlow.webhook.title") }),
      !isAdmin
        ? el("p", { cls: "prood-muted", text: t("devFlow.webhook.adminNotice") })
        : null,
      webhook
        ? el(
            "p",
            { cls: "prood-count" },
            `${t("devFlow.webhook.endpointLabel")}: `,
            el("code", {
              attrs: { "data-gh-webhook-path": true },
              text: webhook.webhookPath,
            }),
            ` · ${t("devFlow.webhook.secretHintLabel")}: `,
            el("code", { text: webhook.secretHint }),
          )
        : null,
      el(
        "div",
        { cls: "prood-portfolios-form-grid" },
        el("label", { cls: "prood-field" }, el("span", { text: t("devFlow.webhook.repoLabel") }), repoInput),
        el("label", { cls: "prood-field" }, el("span", { text: t("devFlow.webhook.prOpenedLabel") }), prOpenSelect),
        el("label", { cls: "prood-field" }, el("span", { text: t("devFlow.webhook.prMergedLabel") }), prMergedSelect),
        el("label", { cls: "prood-field" }, el("span", { text: t("devFlow.webhook.issueClosedLabel") }), issueClosedSelect),
        el("label", { cls: "prood-field" }, el("span", { text: t("devFlow.webhook.secretLabel") }), secretInput),
      ),
      el(
        "label",
        { cls: "prood-checkbox-row" },
        enabledCheck,
        el("span", { text: t("devFlow.webhook.enabledLabel") }),
      ),
      el(
        "label",
        { cls: "prood-checkbox-row" },
        triageNewCheck,
        el("span", { text: t("devFlow.webhook.triageNewIssues") }),
      ),
      webhook
        ? el(
            "label",
            { cls: "prood-checkbox-row" },
            rotateCheck,
            el("span", { text: t("devFlow.webhook.rotateSecret") }),
          )
        : null,
      el(
        "div",
        { cls: "prood-dev-flow-actions" },
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: !isAdmin,
          attrs: { "data-gh-webhook-save": true },
          text: t("devFlow.webhook.save"),
        }),
        webhook && isAdmin
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary",
              attrs: { "data-gh-webhook-delete": true },
              text: t("devFlow.webhook.delete"),
              on: { click: () => void handleDeleteWebhook() },
            })
          : null,
      ),
    );
    container.appendChild(form);

    container.appendChild(
      el("h3", { cls: "prood-view-subtitle", text: t("devFlow.webhook.deliveriesTitle") }),
    );
    if (deliveries.length === 0) {
      container.appendChild(
        el("p", { cls: "prood-muted", text: t("devFlow.webhook.deliveriesEmpty") }),
      );
    } else {
      const ul = el("div", {
        cls: "prood-dev-flow-list",
        attrs: { "data-gh-deliveries-list": true },
      });
      for (const d of deliveries) {
        ul.appendChild(
          el(
            "div",
            { cls: "prood-dev-flow-card", attrs: { "data-gh-delivery-id": d.deliveryId } },
            el(
              "div",
              { cls: "prood-dev-flow-card-head" },
              el("strong", { text: `${d.eventName}${d.action ? `.${d.action}` : ""}` }),
              el("span", { cls: "prood-triage-badge", text: d.outcome }),
            ),
            el("span", {
              cls: "prood-muted",
              text: `${d.deliveryId} · matched=${d.matchedTaskIds.length} · transitioned=${d.transitionedTaskIds.length}`,
            }),
          ),
        );
      }
      container.appendChild(ul);
    }

    return container;
  }

  function render(): void {
    if (isComposing) {
      pendingRenderAfterCompose = true;
      return;
    }
    pendingRenderAfterCompose = false;
    const savedFocus = captureFocusState(root);
    const { t } = i18n;
    const canWrite = canWriteProject(project);
    const header = el(
      "div",
      { cls: "prood-portfolios-header" },
      el(
        "div",
        { cls: "prood-portfolios-header-top" },
        el(
          "div",
          {},
          el("h1", { cls: "prood-view-title", text: t("devFlow.title") }),
          el("p", { cls: "prood-muted", text: t("devFlow.subtitle") }),
        ),
        loading ? el("span", { cls: "prood-count", text: t("auth.loading") }) : null,
      ),
      el(
        "div",
        { cls: "prood-portfolios-tabs", attrs: { role: "tablist" } },
        ...(["triage", "cycles", "webhook"] as const).map((tab) =>
          el("button", {
            type: "button",
            cls: `prood-portfolios-tab${activeTab === tab ? " is-active" : ""}`,
            attrs: {
              role: "tab",
              "aria-selected": String(activeTab === tab),
              "data-dev-flow-tab": tab,
            },
            text: t(`devFlow.tab.${tab}`),
            on: {
              click: () => {
                if (activeTab === tab) return;
                activeTab = tab;
                error = "";
                notice = "";
                render();
              },
            },
          }),
        ),
      ),
    );

    const body =
      activeTab === "triage"
        ? renderTriageTab(canWrite)
        : activeTab === "cycles"
          ? renderCyclesTab(canWrite)
          : renderWebhookTab();

    const banner = alertBanner(error, notice);
    root.replaceChildren(header, ...(banner ? [banner] : []), body);
    restoreFocusState(root, savedFocus);
  }

  const onRealtimeRefresh = (event: Event) => {
    const detail = (event as CustomEvent<{ projectId?: string | null }>)?.detail;
    if (detail?.projectId && detail.projectId !== project.id) {
      return;
    }
    void loadAll({ silent: true });
  };
  if (typeof window !== "undefined") {
    window.addEventListener("prood:dev-flow-refresh", onRealtimeRefresh);
  }

  render();
  void loadAll();

  return {
    element: root,
    setContext(ctx: DevFlowViewContext): void {
      const prevKey = ctxKey();
      workspaceId = ctx.workspaceId;
      project = ctx.project;
      userId = ctx.userId;
      const nextKey = ctxKey();
      if (prevKey !== nextKey) {
        triageTasks = [];
        sources = {};
        cycles = [];
        webhook = null;
        deliveries = [];
        webhookSecretDraft = "";
        generatedSecretBanner = null;
        expandedCycleId = null;
        cycleTasksById.clear();
        similarByTaskId.clear();
        similarLoadingIds.clear();
        similarSeqByTaskId.clear();
        snoozeDates.clear();
        carryOverTargetByCycle.clear();
        error = "";
        notice = "";
        render();
        void loadAll();
      } else {
        render();
      }
    },
    setI18n(nextI18n: I18nInstance): void {
      i18n = nextI18n;
      render();
    },
    refresh(): void {
      void loadAll({ silent: true });
    },
    destroy(): void {
      destroyed = true;
      webhookSecretDraft = "";
      domListeners.abort();
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:dev-flow-refresh", onRealtimeRefresh);
      }
    },
  };
}
