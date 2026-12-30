import type {
  AiExecutionLogDto,
  UpdateWorkspaceAiSettingsRequest,
  WorkspaceAiPublicAvailabilityDto,
  WorkspaceAiSettingsResponse,
} from "@prood/contracts";
import {
  AI_PURPOSES, CLOUD_MODELS, type CloudProvider, type CloudRoutes,
  DEFAULT_AI_TIMEOUT_MS,
  MAX_AI_TIMEOUT_MS,
  MIN_AI_TIMEOUT_MS,
  isValidAiBudgetMicros,
  isValidAiTimeoutMs,
  isValidAiTokenLimit,
  type AiExecutionOutcome,
  type AiProviderKind,
  type AiPurpose,
  type UserId,
  type WorkspaceId,
  type WorkspaceRole,
} from "@prood/domain";
import {
  getWorkspaceAiSettings, testCloudConnection,
  listAiExecutions,
  updateWorkspaceAiSettings,
} from "./ai-api.js";
import { el, fieldGroup } from "./dom.js";
import {
  translateApiError,
  type I18nInstance,
  type MessageKey,
} from "./i18n/messages.js";

export interface AiSettingsSectionOptions {
  userId?: UserId;
  workspaceId: WorkspaceId;
  workspaceRole: WorkspaceRole | null;
  i18n: I18nInstance;
  onAvailabilityChanged?: (availability: WorkspaceAiPublicAvailabilityDto) => void;
}

interface AiSettingsDraft {
  enabled: boolean;
  providerKind: AiProviderKind;
  baseUrl: string;
  cloudKeys: Partial<Record<CloudProvider,string|null>>;
  routes: CloudRoutes;
  apiKey: string;
  clearApiKey: boolean;
  models: Record<AiPurpose, string>;
  budgetUsd: string;
  tokenLimit: string;
  timeoutMs: string;
}

function formatUsdFromMicros(micros: number): string {
  const usd = micros / 1_000_000;
  return `$${usd.toFixed(usd < 0.01 && usd > 0 ? 6 : 4)}`;
}

function purposeLabelKey(purpose: AiPurpose): MessageKey {
  return `ai.settings.model.${purpose}` as MessageKey;
}

function outcomeLabelKey(outcome: AiExecutionOutcome): MessageKey {
  return `ai.settings.outcome.${outcome}` as MessageKey;
}

function draftFromSettings(
  settings: NonNullable<WorkspaceAiSettingsResponse["settings"]>,
): AiSettingsDraft {
  const models: Record<AiPurpose, string> = {
    task_summary: settings.models.task_summary ?? "",
    note_draft: settings.models.note_draft ?? "",
    search_assist: settings.models.search_assist ?? "",
    automation_rule_draft: settings.models.automation_rule_draft ?? "",
  };
  return {
    enabled: settings.enabled,
    providerKind: settings.providerKind,
    baseUrl: settings.baseUrl ?? "",
    cloudKeys: {}, routes: {...settings.cloud?.routes},
    apiKey: "",
    clearApiKey: false,
    models,
    budgetUsd:
      settings.monthlyBudgetMicros !== null
        ? String(settings.monthlyBudgetMicros / 1_000_000)
        : "",
    tokenLimit:
      settings.monthlyTokenLimit !== null
        ? String(settings.monthlyTokenLimit)
        : "",
    timeoutMs: String(settings.timeoutMs || DEFAULT_AI_TIMEOUT_MS),
  };
}

class AiSettingsController {
  readonly element: HTMLElement;
  private readonly headingHost: HTMLElement;
  private readonly body: HTMLElement;
  private readonly usageHost: HTMLElement;
  private readonly executionsHost: HTMLElement;
  private opts: AiSettingsSectionOptions;
  private renderedLocale: string;
  private loadSeq = 0;
  private monitoringSeq = 0;
  private lastMonitoringAt = 0;
  private disposed = false;
  private loading = false;
  private saving = false;
  private notice = "";
  private error = "";
  private errorCanReload = false;
  private data: WorkspaceAiSettingsResponse | null = null;
  private draft: AiSettingsDraft | null = null;
  private executions: AiExecutionLogDto[] = [];

  constructor(opts: AiSettingsSectionOptions) {
    this.opts = opts;
    this.renderedLocale = opts.i18n.getLocale();
    this.element = el("section", {
      cls: "prood-panel prood-stack",
      attrs: { "data-ai-settings-section": true },
    });
    this.headingHost = el("div");
    this.body = el("div", { cls: "prood-stack" });
    this.usageHost = el("div", { cls: "prood-stack" });
    this.executionsHost = el("div", { cls: "prood-stack" });
    this.element.append(this.headingHost, this.body);
    this.renderHeading();
    this.body.replaceChildren(
      el("p", { cls: "prood-count", text: this.opts.i18n.t("ai.settings.loading") }),
    );
    void this.load();
  }

  matchesScope(opts: AiSettingsSectionOptions): boolean {
    return (
      this.opts.workspaceId === opts.workspaceId &&
      this.opts.workspaceRole === opts.workspaceRole &&
      (this.opts.userId ?? "") === (opts.userId ?? "")
    );
  }

  dispose(): void {
    this.disposed = true;
    this.loadSeq += 1;
    this.monitoringSeq += 1;
  }

  sync(opts: AiSettingsSectionOptions): void {
    this.opts = opts;
    const nextLocale = opts.i18n.getLocale();
    if (nextLocale !== this.renderedLocale) {
      this.renderedLocale = nextLocale;
      this.renderHeading();
      this.renderState();
    }
    if (!this.data && !this.loading && !this.saving) {
      this.error = "";
      void this.load();
    } else if (this.data && !this.saving && Date.now() - this.lastMonitoringAt > 1_000) {
      void this.refreshMonitoring();
    }
  }

  private renderUsage(): void {
    const { t } = this.opts.i18n;
    const usage = this.data?.usage;
    if (!usage) {
      this.usageHost.replaceChildren();
      return;
    }
    this.usageHost.replaceChildren(
      el("h3", { cls: "prood-view-subtitle", text: t("ai.settings.usageTitle") }),
      el(
        "div",
        { cls: "prood-ai-usage-grid", attrs: { "data-ai-usage-summary": true } },
        el(
          "div",
          { cls: "prood-ai-usage-card" },
          el("span", { cls: "prood-count", text: t("ai.settings.usageExecutions") }),
          el("span", { cls: "prood-ai-usage-value", text: String(usage.executionCount) }),
        ),
        el(
          "div",
          { cls: "prood-ai-usage-card" },
          el("span", { cls: "prood-count", text: t("ai.settings.usageTokens") }),
          el("span", { cls: "prood-ai-usage-value", text: usage.totalTokens.toLocaleString() }),
        ),
        el(
          "div",
          { cls: "prood-ai-usage-card" },
          el("span", { cls: "prood-count", text: t("ai.settings.usageCost") }),
          el("span", {
            cls: "prood-ai-usage-value",
            text: formatUsdFromMicros(usage.estimatedCostMicros),
          }),
        ),
      ),
    );
  }

  private async refreshMonitoring(): Promise<void> {
    if (this.disposed || !this.data?.isAdminView) return;
    const seq = ++this.monitoringSeq;
    this.lastMonitoringAt = Date.now();
    const [settingsRes, execRes] = await Promise.all([
      getWorkspaceAiSettings(this.opts.workspaceId),
      listAiExecutions(this.opts.workspaceId, 20),
    ]);
    if (this.disposed || seq !== this.monitoringSeq) return;
    if (settingsRes.ok && settingsRes.data?.usage && this.data) {
      this.data = { ...this.data, usage: settingsRes.data.usage };
      this.renderUsage();
    }
    if (execRes.ok) {
      this.executions = execRes.data.executions;
      this.renderExecutions();
    }
  }

  private renderHeading(): void {
    const { t } = this.opts.i18n;
    this.headingHost.replaceChildren(
      el("h2", { cls: "prood-view-subtitle", text: t("ai.settings.title") }),
      el("p", { cls: "prood-count", text: t("ai.settings.subtitle") }),
    );
  }

  private renderExecutions(): void {
    const { t } = this.opts.i18n;
    const nodes: HTMLElement[] = [
      el("h3", { cls: "prood-view-subtitle", text: t("ai.settings.executionsTitle") }),
    ];
    if (this.executions.length === 0) {
      nodes.push(
        el("p", {
          cls: "prood-count",
          attrs: { "data-ai-executions-empty": true },
          text: t("ai.settings.executionsEmpty"),
        }),
      );
    } else {
      nodes.push(
        el(
          "div",
          { cls: "prood-ai-executions-wrap" },
          el(
            "table",
            {
              cls: "prood-ai-executions-table",
              attrs: { "data-ai-executions-list": true },
            },
            el(
              "thead",
              {},
              el(
                "tr",
                {},
                el("th", { text: t("ai.settings.execPurpose") }),
                el("th", { text: t("ai.settings.execModel") }),
                el("th", { text: t("ai.settings.execOutcome") }),
                el("th", { text: t("ai.settings.execTokens") }),
                el("th", { text: t("ai.settings.execTime") }),
              ),
            ),
            el(
              "tbody",
              {},
              ...this.executions.map((ex) =>
                el(
                  "tr",
                  {
                    attrs: {
                      "data-ai-execution-id": ex.id,
                      "data-ai-execution-purpose": ex.purpose,
                      "data-ai-execution-outcome": ex.outcome,
                    },
                  },
                  el("td", { text: ex.purpose==="task_summary" && ex.targetType==="workspace"
                    ? t("ai.cloud.test") : ex.purpose==="task_summary" && ex.outcome==="succeeded" && !ex.resultProposalId
                      && Object.values(CLOUD_MODELS).some(m=>ex.model===m || ex.model.startsWith(m+"-"))
                      ? t("ai.cloud.worker") : t(purposeLabelKey(ex.purpose)) }),
                  el("td", {}, el("code", { cls: "prood-mono", text: ex.model })),
                  el("td", { text: t(outcomeLabelKey(ex.outcome)) }),
                  el("td", { text: String(ex.totalTokens) }),
                  el("td", {
                    cls: "prood-date-token",
                    text: ex.createdAt.slice(0, 19).replace("T", " "),
                  }),
                ),
              ),
            ),
          ),
        ),
      );
    }
    this.executionsHost.replaceChildren(...nodes);
  }

  private renderState(): void {
    const { t } = this.opts.i18n;
    this.body.replaceChildren();
    if (this.error) {
      const errorWrap = el("div", { cls: "prood-ai-settings-error-row" });
      errorWrap.append(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-ai-settings-error": true },
          text: this.error,
        }),
      );
      if (this.errorCanReload) {
        errorWrap.append(
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("taskPane.reloadLatest"),
            attrs: { "data-ai-settings-reload": true },
            on: {
              click: () => {
                this.error = "";
                this.errorCanReload = false;
                void this.load();
              },
            },
          }),
        );
      }
      this.body.append(errorWrap);
    }
    if (this.notice) {
      this.body.append(
        el("p", {
          cls: "prood-notice",
          attrs: { role: "status", "data-ai-settings-notice": true },
          text: this.notice,
        }),
      );
    }
    if (!this.data?.availability) return;

    if (!this.data.isAdminView || !this.data.settings) {
      const configured = this.data.availability.configuredPurposes ?? [];
      const box = el(
        "div",
        {
          cls: "prood-ai-panel",
          attrs: { "data-ai-availability-readonly": true },
        },
        el("p", {
          cls: "prood-count",
          text: t("ai.settings.adminOnlyNotice"),
        }),
        el("p", {
          cls: "prood-ai-title",
          text: this.data.availability.enabled
            ? t("ai.settings.enabledNotice")
            : t("ai.settings.disabledNotice"),
        }),
        el("p", { cls: "prood-ai-meta", text: t("ai.settings.configuredPurposes") }),
        configured.length > 0
          ? el(
              "ul",
              { cls: "prood-stack" },
              ...configured.map((purpose) =>
                el("li", { text: t(purposeLabelKey(purpose)) }),
              ),
            )
          : el("p", { cls: "prood-count", text: t("ai.settings.noneConfigured") }),
      );
      this.body.append(box);
      return;
    }

    const settings = this.data.settings;
    if (!this.draft) {
      this.draft = draftFromSettings(settings);
    }
    const draft = this.draft;

    const enabledToggle = el("input", {
      type: "checkbox",
      checked: draft.enabled,
      disabled: this.saving,
      attrs: { "data-ai-enabled-toggle": true },
      on: {
        change: () => {
          draft.enabled = enabledToggle.checked;
        },
      },
    });
    const providerSelect = el(
      "select",
      {
        id: "prood-ai-provider",
        cls: "prood-select",
        disabled: this.saving,
        attrs: { "data-ai-provider-select": true },
        on: {
          change: () => {
            draft.providerKind = providerSelect.value as AiProviderKind;
          },
        },
      },
      el("option", {
        val: "litellm",
        selected: draft.providerKind === "litellm",
        text: t("ai.settings.providerLiteLlm"),
      }),
      el("option", {
        val: "openai_compatible",
        selected: draft.providerKind === "openai_compatible",
        text: t("ai.settings.providerOpenAi"),
      }),
    );
    providerSelect.value = draft.providerKind;

    const baseUrlInput = el("input", {
      id: "prood-ai-base-url",
      type: "url",
      cls: "prood-input prood-mono",
      val: draft.baseUrl,
      disabled: this.saving,
      placeholder: t("ai.settings.baseUrlPlaceholder"),
      attrs: { "data-ai-base-url": true, maxlength: 512 },
      on: {
        input: () => {
          draft.baseUrl = baseUrlInput.value;
        },
      },
    });
    const clearKeyToggle = el("input", {
      type: "checkbox",
      checked: draft.clearApiKey,
      disabled: this.saving || !settings.hasApiKey,
      attrs: { "data-ai-clear-api-key": true },
    });
    const apiKeyInput = el("input", {
      id: "prood-ai-api-key",
      type: "password",
      cls: "prood-input prood-mono",
      val: draft.apiKey,
      disabled: this.saving || draft.clearApiKey,
      placeholder: t("ai.settings.apiKeyPlaceholder"),
      attrs: { "data-ai-api-key": true, autocomplete: "off" },
    });
    apiKeyInput.addEventListener("input", () => {
      draft.apiKey = apiKeyInput.value;
      if (draft.apiKey.length > 0 && draft.clearApiKey) {
        draft.clearApiKey = false;
        clearKeyToggle.checked = false;
      }
    });
    clearKeyToggle.addEventListener("change", () => {
      draft.clearApiKey = clearKeyToggle.checked;
      if (draft.clearApiKey) {
        draft.apiKey = "";
        apiKeyInput.value = "";
        apiKeyInput.disabled = true;
      } else {
        apiKeyInput.disabled = this.saving;
      }
    });

    const modelInputs = new Map<AiPurpose, HTMLInputElement>();
    for (const purpose of AI_PURPOSES) {
      const input = el("input", {
        id: `prood-ai-model-${purpose}`,
        type: "text",
        cls: "prood-input prood-mono",
        val: draft.models[purpose],
        disabled: this.saving,
        placeholder: t("ai.settings.modelPlaceholder"),
        attrs: { "data-ai-model": purpose, maxlength: 128 },
      });
      input.addEventListener("input", () => {
        draft.models[purpose] = input.value;
      });
      modelInputs.set(purpose, input);
    }

    const budgetInput = el("input", {
      id: "prood-ai-budget-usd",
      type: "number",
      cls: "prood-input",
      val: draft.budgetUsd,
      disabled: this.saving,
      attrs: { "data-ai-budget-usd": true, min: "0", max: "1000000", step: "any" },
      on: {
        input: () => {
          draft.budgetUsd = budgetInput.value;
        },
      },
    });
    const tokenLimitInput = el("input", {
      id: "prood-ai-token-limit",
      type: "number",
      cls: "prood-input",
      val: draft.tokenLimit,
      disabled: this.saving,
      attrs: { "data-ai-token-limit": true, min: "0", step: "1" },
      on: {
        input: () => {
          draft.tokenLimit = tokenLimitInput.value;
        },
      },
    });
    const timeoutInput = el("input", {
      id: "prood-ai-timeout-ms",
      type: "number",
      cls: "prood-input",
      val: draft.timeoutMs,
      disabled: this.saving,
      attrs: {
        "data-ai-timeout-ms": true,
        min: String(MIN_AI_TIMEOUT_MS),
        max: String(MAX_AI_TIMEOUT_MS),
        step: "1",
      },
      on: {
        input: () => {
          draft.timeoutMs = timeoutInput.value;
        },
      },
    });

    const apiKeyStatusText = settings.hasApiKey
      ? settings.apiKeyLast4
        ? t("ai.settings.apiKeyStored", { last4: settings.apiKeyLast4 })
        : t("ai.settings.apiKeyStoredGeneric")
      : t("ai.settings.apiKeyNone");

    const submit = async () => {
      // Sync live DOM values into draft before validating (covers programmatic edits).
      draft.enabled = enabledToggle.checked;
      draft.providerKind = providerSelect.value as AiProviderKind;
      draft.baseUrl = baseUrlInput.value;
      draft.clearApiKey = clearKeyToggle.checked;
      draft.apiKey = draft.clearApiKey ? "" : apiKeyInput.value;
      for (const purpose of AI_PURPOSES) {
        draft.models[purpose] = modelInputs.get(purpose)!.value;
      }
      draft.budgetUsd = budgetInput.value;
      draft.tokenLimit = tokenLimitInput.value;
      draft.timeoutMs = timeoutInput.value;

      this.error = "";
      this.errorCanReload = false;
      this.notice = "";

      let monthlyBudgetMicros: number | null = null;
      const budgetRaw = draft.budgetUsd.trim();
      if (budgetRaw !== "") {
        const parsed = Number(budgetRaw);
        const micros = Math.round(parsed * 1_000_000);
        if (!Number.isFinite(parsed) || parsed < 0 || !isValidAiBudgetMicros(micros)) {
          this.error = t("ai.settings.invalidBudget");
          this.renderState();
          return;
        }
        monthlyBudgetMicros = micros;
      }

      let monthlyTokenLimit: number | null = null;
      const tokenRaw = draft.tokenLimit.trim();
      if (tokenRaw !== "") {
        const parsed = Number(tokenRaw);
        if (!/^\d+$/.test(tokenRaw) || !isValidAiTokenLimit(parsed)) {
          this.error = t("ai.settings.invalidTokenLimit");
          this.renderState();
          return;
        }
        monthlyTokenLimit = parsed;
      }

      const timeoutStr = draft.timeoutMs.trim();
      const timeoutNum = Number(timeoutStr);
      if (!/^\d+$/.test(timeoutStr) || !isValidAiTimeoutMs(timeoutNum)) {
        this.error = t("ai.settings.invalidTimeout", {
          min: MIN_AI_TIMEOUT_MS,
          max: MAX_AI_TIMEOUT_MS,
        });
        this.renderState();
        return;
      }

      const modelsDiff: Partial<Record<AiPurpose, string | null>> = {};
      let hasModelDiff = false;
      for (const purpose of AI_PURPOSES) {
        const val = draft.models[purpose].trim();
        const nextModel = val ? val : null;
        const prevModel = settings.models[purpose] ?? null;
        if (settings.updatedAt === null || nextModel !== prevModel) {
          modelsDiff[purpose] = nextModel;
          hasModelDiff = true;
        }
      }

      const nextBaseUrl = draft.baseUrl.trim() || null;
      const isInitial = settings.updatedAt === null;
      const payload: UpdateWorkspaceAiSettingsRequest = {
        expectedUpdatedAt: settings.updatedAt ?? null,
        ...(Object.keys(draft.cloudKeys).length && {cloudKeys:draft.cloudKeys}),
        ...(JSON.stringify(draft.routes)!==JSON.stringify(settings.cloud?.routes ?? {}) && {cloudRoutes:draft.routes}),
        ...(isInitial || draft.enabled !== settings.enabled
          ? { enabled: draft.enabled }
          : {}),
        ...(isInitial || draft.providerKind !== settings.providerKind
          ? { providerKind: draft.providerKind }
          : {}),
        ...(isInitial || nextBaseUrl !== (settings.baseUrl ?? null)
          ? { baseUrl: nextBaseUrl }
          : {}),
        ...(hasModelDiff ? { models: modelsDiff } : {}),
        ...(isInitial || monthlyBudgetMicros !== settings.monthlyBudgetMicros
          ? { monthlyBudgetMicros }
          : {}),
        ...(isInitial || monthlyTokenLimit !== settings.monthlyTokenLimit
          ? { monthlyTokenLimit }
          : {}),
        ...(isInitial || timeoutNum !== (settings.timeoutMs || DEFAULT_AI_TIMEOUT_MS)
          ? { timeoutMs: timeoutNum }
          : {}),
        ...(draft.clearApiKey
          ? { clearApiKey: true }
          : draft.apiKey.trim()
            ? { apiKey: draft.apiKey.trim() }
            : {}),
      };

      this.saving = true;
      this.renderState();
      const seq = ++this.loadSeq;
      const res = await updateWorkspaceAiSettings(this.opts.workspaceId, payload);
      if (seq !== this.loadSeq) return;
      this.saving = false;
      if (!res.ok) {
        this.errorCanReload = res.status === 409;
        this.error = translateApiError(this.opts.i18n, res.messageKey);
        this.renderState();
        return;
      }
      this.errorCanReload = false;
      this.data = res.data;
      if (res.data.settings) {
        this.draft = draftFromSettings(res.data.settings);
      }
      this.notice = t("ai.settings.saved");
      this.opts.onAvailabilityChanged?.(res.data.availability);
      this.renderState();
    };

    const providers = ["openai", "opencode"] as const;
    const names = { openai: "OpenAI", opencode: "OpenCode" };
    const cloudFields = providers.map((p) => {
      const id = "prood-cloud-" + p;
      const stored = settings.cloud?.last4[p];
      const key = el("input", {
        id,
        type: "password",
        cls: "prood-input",
        val: draft.cloudKeys[p] ?? "",
        disabled: this.saving || draft.cloudKeys[p] === null,
        attrs: { autocomplete: "new-password", maxlength: 4096 },
        placeholder: stored ? t("ai.settings.apiKeyStored", { last4: stored }) : t("ai.settings.apiKeyNone"),
      });
      key.addEventListener("input", () => {
        if (key.value.trim()) draft.cloudKeys[p] = key.value.trim();
        else delete draft.cloudKeys[p];
      });
      const clear = el("input", {
        type: "checkbox",
        checked: draft.cloudKeys[p] === null,
        disabled: this.saving,
      });
      clear.addEventListener("change", () => {
        if (clear.checked) draft.cloudKeys[p] = null;
        else delete draft.cloudKeys[p];
        key.value = "";
        key.disabled = clear.checked;
      });
      const test = el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        text: t("ai.cloud.test"),
        disabled: this.saving || !stored || !settings.enabled,
      });
      test.addEventListener("click", async () => {
        if (!settings.updatedAt || !window.confirm(t("ai.cloud.confirm", { provider: names[p] }))) return;
        this.saving = true;
        this.error = "";
        this.notice = "";
        const seq = ++this.loadSeq;
        this.renderState();
        const res = await testCloudConnection(this.opts.workspaceId, p, settings.updatedAt);
        if (seq !== this.loadSeq) return;
        this.saving = false;
        if (res.ok) this.notice = t("ai.cloud.success", { provider: names[p] });
        else {
          this.errorCanReload = res.status === 409;
          this.error = translateApiError(this.opts.i18n, res.messageKey);
        }
        this.renderState();
        void this.refreshMonitoring();
      });
      return el(
        "div",
        {},
        fieldGroup(id, names[p] + " · " + CLOUD_MODELS[p], key),
        stored
          ? el(
              "label",
              { cls: "prood-check-label" },
              clear,
              el("span", { text: t("ai.settings.clearApiKey") }),
            )
          : null,
        test,
      );
    });
    const routeFields = ([...AI_PURPOSES, "worker"] as const).map((purpose) => {
      const id = "prood-cloud-route-" + purpose;
      const select = el(
        "select",
        { id, cls: "prood-select", disabled: this.saving },
        el("option", { val: "", text: t(purpose === "worker" ? "ai.cloud.off" : "ai.cloud.default") }),
        ...providers.map((p) => el("option", { val: p, text: names[p] + " · " + CLOUD_MODELS[p] })),
      );
      select.value = draft.routes[purpose] ?? "";
      select.addEventListener("change", () => {
        if (select.value) draft.routes[purpose] = select.value as CloudProvider;
        else delete draft.routes[purpose];
      });
      return fieldGroup(
        id,
        purpose === "worker" ? t("ai.cloud.worker") : t(purposeLabelKey(purpose)),
        select,
      );
    });

    const form = el(
      "form",
      {
        cls: "prood-settings-form prood-stack",
        attrs: { "data-ai-settings-form": true, novalidate: true },
        on: {
          submit: (ev) => {
            ev.preventDefault();
            if (this.saving) return;
            void submit();
          },
        },
      },
      el(
        "label",
        { cls: "prood-check-label" },
        enabledToggle,
        el("span", { text: t("ai.settings.enabled") }),
      ),
      el(
        "div",
        { cls: "prood-profile-grid" },
        fieldGroup("prood-ai-provider", t("ai.settings.provider"), providerSelect),
        fieldGroup("prood-ai-base-url", t("ai.settings.baseUrl"), baseUrlInput),
      ),
      fieldGroup(
        "prood-ai-api-key",
        t("ai.settings.apiKey"),
        apiKeyInput,
        "prood-field",
        el("span", {
          cls: "prood-count",
          attrs: { "data-ai-api-key-status": true },
          text: apiKeyStatusText,
        }),
      ),
      settings.hasApiKey
        ? el(
            "label",
            { cls: "prood-check-label" },
            clearKeyToggle,
            el("span", { text: t("ai.settings.clearApiKey") }),
          )
        : null,
      el("h3",{cls:"prood-view-subtitle",text:t("ai.cloud.title")}),
      el("p",{text:t("ai.cloud.help")}),
      el("div",{cls:"prood-profile-grid"},...cloudFields),
      el("div",{cls:"prood-profile-grid"},...routeFields),
      el("h3", { cls: "prood-view-subtitle", text: t("ai.settings.modelsTitle") }),
      el(
        "div",
        { cls: "prood-profile-grid" },
        ...AI_PURPOSES.map((purpose) =>
          fieldGroup(
            `prood-ai-model-${purpose}`,
            t(purposeLabelKey(purpose)),
            modelInputs.get(purpose)!,
          ),
        ),
      ),
      el("h3", { cls: "prood-view-subtitle", text: t("ai.settings.budgetTitle") }),
      el(
        "div",
        { cls: "prood-profile-grid" },
        fieldGroup("prood-ai-budget-usd", t("ai.settings.monthlyBudgetUsd"), budgetInput),
        fieldGroup("prood-ai-token-limit", t("ai.settings.monthlyTokenLimit"), tokenLimitInput),
        fieldGroup("prood-ai-timeout-ms", t("ai.settings.timeoutMs"), timeoutInput),
      ),
      el(
        "div",
        { cls: "prood-ai-actions" },
        el("button", {
          type: "submit",
          cls: "prood-btn-primary",
          disabled: this.saving,
          attrs: { "data-ai-settings-save": true },
          text: this.saving ? t("ai.settings.saving") : t("ai.settings.save"),
        }),
      ),
    );

    this.body.append(form);
    this.renderUsage();
    this.body.append(this.usageHost);
    this.renderExecutions();
    this.body.append(this.executionsHost);
  }

  private async load(): Promise<void> {
    const seq = ++this.loadSeq;
    this.loading = true;
    this.lastMonitoringAt = Date.now();
    try {
      const settingsRes = await getWorkspaceAiSettings(this.opts.workspaceId);
      if (this.disposed || seq !== this.loadSeq) return;
      if (!settingsRes.ok || !settingsRes.data?.availability) {
        this.error = settingsRes.ok
          ? this.opts.i18n.t("ai.settings.disabledNotice")
          : translateApiError(this.opts.i18n, settingsRes.messageKey);
        this.renderState();
        return;
      }
      this.data = settingsRes.data;
      if (settingsRes.data.settings) {
        this.draft = draftFromSettings(settingsRes.data.settings);
      }
      // Render settings form immediately without waiting for execution history.
      this.renderState();
      if (this.data.isAdminView) {
        const execRes = await listAiExecutions(this.opts.workspaceId, 20);
        if (this.disposed || seq !== this.loadSeq) return;
        if (execRes.ok) {
          this.executions = execRes.data.executions;
          this.renderExecutions();
        }
      }
    } finally {
      if (seq === this.loadSeq) {
        this.loading = false;
      }
    }
  }
}

const cachedAiSections = new WeakMap<Document, AiSettingsController>();

/**
 * Workspace AI Gateway settings section (Phase 27).
 * Admins can configure enablement, provider, base URL, masked API key,
 * per-purpose models, budget caps, and inspect monthly usage & recent runs.
 * Non-admin members see a read-only availability summary.
 */
export function renderAiSettingsSection(
  opts: AiSettingsSectionOptions,
): HTMLElement {
  const doc = typeof document !== "undefined" ? document : null;
  if (!doc) {
    return new AiSettingsController(opts).element;
  }
  const existing = cachedAiSections.get(doc);
  if (existing && existing.matchesScope(opts)) {
    existing.sync(opts);
    return existing.element;
  }
  existing?.dispose();
  const next = new AiSettingsController(opts);
  cachedAiSections.set(doc, next);
  return next.element;
}
