import { el, fieldGroup } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import type { TaskFilterState } from "../api.js";
import { loadProjectMembersCached, peekProjectMembersCached } from "../task-api.js";
import { appendAssigneeOptions, appendCreatedByOptions, type TaskListViewOptions } from "./state.js";

const DUE_BUCKET_VALUES = [
  "overdue",
  "today",
  "next_7_days",
  "later",
  "none",
] as const;

function localizeUserFilterValue(
  raw: string,
  opts: Pick<TaskListViewOptions, "project" | "tasks">,
  t: I18nInstance["t"],
): string {
  const members = peekProjectMembersCached(opts.project.id)?.members ?? [];
  const nameByUserId = new Map<string, string>(
    members.map((m) => [m.userId, m.displayName]),
  );
  for (const task of opts.tasks ?? []) {
    if (task.assigneeId && task.assigneeDisplayName && !nameByUserId.has(task.assigneeId)) {
      nameByUserId.set(task.assigneeId, task.assigneeDisplayName);
    }
  }
  return raw
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => {
      if (token === "me") return t("filter.assigneeMe");
      if (token === "unassigned") return t("filter.assigneeUnassigned");
      return nameByUserId.get(token) ?? token;
    })
    .join(", ");
}

function localizeDueBucketValue(raw: string, t: I18nInstance["t"]): string {
  const known = new Set<string>(DUE_BUCKET_VALUES);
  return raw
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) =>
      known.has(token)
        ? t(`filter.due.${token as (typeof DUE_BUCKET_VALUES)[number]}`)
        : token,
    )
    .join(", ");
}

/** Renders the shared List & Board task filter bar. */
export function renderFilterBar(
  opts: Pick<
    TaskListViewOptions,
    | "project"
    | "i18n"
    | "filters"
    | "sections"
    | "customFields"
    | "onFiltersChange"
    | "onResetFilters"
  >,
): HTMLElement {
  const { project, i18n, filters } = opts;
  const { t } = i18n;
  const sections = opts.sections ?? [];
  const customFieldDefs = (opts.customFields ?? []).filter(
    (f) => f.deletedAt === null,
  );
  const current: TaskFilterState = filters ?? {
    status: "",
    section: "",
    assignee: "",
    createdBy: "",
    dueBucket: "",
    taskKind: "",
    completion: "all",
    includeSubtasks: true,
    asOfDate: "",
    cf: [],
  };
  let sectionSelect: HTMLSelectElement | null = null;
  const emit = () => {
    opts.onFiltersChange?.({
      status: status.value,
      ...(sectionSelect
        ? { section: sectionSelect.value }
        : current.section
          ? { section: current.section }
          : {}),
      assignee: assignee.value,
      ...(createdBySelect.value ? { createdBy: createdBySelect.value } : {}),
      dueBucket: dueBucket.value,
      taskKind: taskKind.value,
      completion: completion.value as TaskFilterState["completion"],
      includeSubtasks: includeSubtasks.checked,
      asOfDate: current.asOfDate,
      ...(current.cf && current.cf.length > 0 ? { cf: current.cf } : {}),
    });
  };

  const knownStatusIds = new Set<string>(project.statuses.map((item) => item.id));
  const extraStatusOption =
    current.status !== "" &&
    current.status !== "none" &&
    !knownStatusIds.has(current.status)
      ? el("option", {
          val: current.status,
          text: current.status
            .split(",")
            .map((token) =>
              token === "none"
                ? t("taskPane.statusNone")
                : (project.statuses.find((item) => item.id === token)?.name ??
                  token),
            )
            .join(", "),
          selected: true,
        })
      : null;
  const status = el(
    "select",
    {
      id: "prood-filter-status",
      cls: "prood-select",
      attrs: { "data-task-filter": "status" },
    },
    el("option", {
      val: "",
      text: t("filter.statusAll"),
      selected: current.status === "",
    }),
    ...project.statuses.map((item) =>
      el("option", {
        val: item.id,
        text: item.name,
        selected: current.status === item.id,
      }),
    ),
    el("option", {
      val: "none",
      text: t("taskPane.statusNone"),
      selected: current.status === "none",
    }),
    extraStatusOption,
  );

  if (sections.length > 0 || (current.section ?? "") !== "") {
    const knownSectionIds = new Set<string>(sections.map((s) => s.id));
    const currentSection = current.section ?? "";
    const extraSection =
      currentSection !== "" &&
      currentSection !== "none" &&
      !knownSectionIds.has(currentSection)
        ? el("option", {
            val: currentSection,
            text: currentSection
              .split(",")
              .map((token) =>
                token === "none"
                  ? t("sections.noSection")
                  : (sections.find((item) => item.id === token)?.name ?? token),
              )
              .join(", "),
            selected: true,
          })
        : null;
    sectionSelect = el(
      "select",
      {
        id: "prood-filter-section",
        cls: "prood-select",
        attrs: { "data-task-filter": "section" },
      },
      el("option", {
        val: "",
        text: t("filter.sectionAll"),
        selected: currentSection === "",
      }),
      ...sections.map((sec) =>
        el("option", {
          val: sec.id,
          text: sec.name,
          selected: currentSection === sec.id,
        }),
      ),
      el("option", {
        val: "none",
        text: t("sections.noSection"),
        selected: currentSection === "none",
      }),
      extraSection,
    );
    sectionSelect.addEventListener("change", emit);
  }

  const assignee = el("select", {
    id: "prood-filter-assignee",
    cls: "prood-select",
    attrs: { "data-task-filter": "assignee" },
  });
  const createdBySelect = el("select", {
    id: "prood-filter-created-by",
    cls: "prood-select",
    attrs: { "data-task-filter": "createdBy" },
  });
  const currentCreatedBy = current.createdBy ?? "";
  const cached = peekProjectMembersCached(project.id);
  appendAssigneeOptions(
    assignee,
    cached?.members ?? [],
    current.assignee,
    t,
  );
  appendCreatedByOptions(
    createdBySelect,
    cached?.members ?? [],
    currentCreatedBy,
    t,
  );
  if (!cached?.fresh) {
    void loadProjectMembersCached(project.id).then((members) => {
      if (typeof document === "undefined") return;
      if (assignee.isConnected) {
        appendAssigneeOptions(assignee, members, assignee.value, t);
      }
      if (createdBySelect.isConnected) {
        appendCreatedByOptions(
          createdBySelect,
          members,
          createdBySelect.value,
          t,
        );
      }
    });
  }
  const knownDueBuckets = new Set<string>(DUE_BUCKET_VALUES);
  const extraDueBucketOption =
    current.dueBucket !== "" && !knownDueBuckets.has(current.dueBucket)
      ? el("option", {
          val: current.dueBucket,
          text: localizeDueBucketValue(current.dueBucket, t),
          selected: true,
        })
      : null;
  const dueBucket = el(
    "select",
    {
      id: "prood-filter-due",
      cls: "prood-select",
      attrs: { "data-task-filter": "dueBucket" },
    },
    el("option", {
      val: "",
      text: t("filter.dueAll"),
      selected: current.dueBucket === "",
    }),
    ...DUE_BUCKET_VALUES.map((bucket) =>
      el("option", {
        val: bucket,
        text: t(`filter.due.${bucket}`),
        selected: current.dueBucket === bucket,
      }),
    ),
    extraDueBucketOption,
  );
  const currentTaskKind = current.taskKind ?? "";
  const taskKind = el(
    "select",
    {
      id: "prood-filter-task-kind",
      cls: "prood-select",
      attrs: { "data-task-filter": "taskKind" },
    },
    el("option", {
      val: "",
      text: t("filter.taskKindAll"),
      selected: currentTaskKind === "",
    }),
    el("option", {
      val: "task",
      text: t("task.kind.task"),
      selected: currentTaskKind === "task",
    }),
    el("option", {
      val: "milestone",
      text: t("task.kind.milestone"),
      selected: currentTaskKind === "milestone",
    }),
  );
  const completion = el(
    "select",
    {
      id: "prood-filter-completion",
      cls: "prood-select",
      attrs: { "data-task-filter": "completion" },
    },
    el("option", {
      val: "all",
      text: t("filter.completionAll"),
      selected: current.completion === "all",
    }),
    el("option", {
      val: "incomplete",
      text: t("filter.completionIncomplete"),
      selected: current.completion === "incomplete",
    }),
    el("option", {
      val: "completed",
      text: t("filter.completionCompleted"),
      selected: current.completion === "completed",
    }),
  );
  const includeSubtasks = el("input", {
    id: "prood-filter-subtasks",
    type: "checkbox",
    checked: current.includeSubtasks,
    attrs: { "data-task-filter": "includeSubtasks" },
  });
  for (const control of [
    status,
    assignee,
    createdBySelect,
    dueBucket,
    taskKind,
    completion,
    includeSubtasks,
  ]) {
    control.addEventListener("change", emit);
  }
  const cfFilterControls: HTMLElement[] = [];
  if (customFieldDefs.length > 0) {
    const cfFieldSelect = el(
      "select",
      {
        id: "prood-filter-cf-field",
        cls: "prood-input prood-input-compact",
        attrs: { "data-filter-cf-field": true },
      },
      el("option", { val: "", text: t("filter.customFieldAny") }),
      ...customFieldDefs.map((def) =>
        el("option", { val: def.id, text: def.name }),
      ),
    );
    const cfValueInput = el("input", {
      id: "prood-filter-cf-value",
      type: "text",
      cls: "prood-input prood-input-compact",
      attrs: {
        "data-filter-cf-value": true,
        "aria-label": t("filter.customFieldValuePlaceholder"),
        placeholder: t("filter.customFieldValuePlaceholder"),
      },
    });
    const cfApplyBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-filter-cf-apply": true },
      text: t("filter.customFieldApply"),
      on: {
        click: () => {
          const fieldId = cfFieldSelect.value;
          const def = customFieldDefs.find((d) => d.id === fieldId);
          const rawVal =
            def?.fieldType === "text"
              ? cfValueInput.value
              : cfValueInput.value.trim();
          if (!fieldId || rawVal.length === 0) return;
          let resolvedTokenVal = rawVal;
          if (
            def &&
            (def.fieldType === "single_select" ||
              def.fieldType === "multi_select") &&
            rawVal !== "__empty__"
          ) {
            const byLabel = def.options.find(
              (o) =>
                o.label.toLocaleLowerCase("en-US") ===
                rawVal.toLocaleLowerCase("en-US"),
            );
            if (byLabel) resolvedTokenVal = byLabel.id;
          }
          const token = `${fieldId}:${resolvedTokenVal}`;
          const prevCf = (current.cf ?? []).filter(
            (entry) => !entry.startsWith(`${fieldId}:`),
          );
          opts.onFiltersChange?.({
            ...current,
            cf: [...prevCf, token],
          });
        },
      },
    });
    cfFilterControls.push(
      fieldGroup("prood-filter-cf-field", t("filter.customField"), cfFieldSelect),
      cfValueInput,
      cfApplyBtn,
    );
  }

  return el(
    "form",
    {
      cls: "prood-task-filters",
      attrs: {
        "data-task-filter-bar": true,
        "aria-label": t("aria.taskFilters"),
      },
      on: { submit: (event) => event.preventDefault() },
    },
    fieldGroup("prood-filter-status", t("filter.status"), status),
    sectionSelect
      ? fieldGroup("prood-filter-section", t("filter.section"), sectionSelect)
      : null,
    fieldGroup("prood-filter-assignee", t("filter.assignee"), assignee),
    fieldGroup("prood-filter-created-by", t("filter.createdBy"), createdBySelect),
    fieldGroup("prood-filter-due", t("filter.dueBucket"), dueBucket),
    fieldGroup("prood-filter-task-kind", t("filter.taskKind"), taskKind),
    fieldGroup("prood-filter-completion", t("filter.completion"), completion),
    ...cfFilterControls,
    el(
      "label",
      { cls: "prood-checkbox-row" },
      includeSubtasks,
      el("span", { text: t("filter.includeSubtasks") }),
    ),
    el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-task-filter-reset": true },
      text: t("filter.reset"),
      on: { click: () => opts.onResetFilters?.() },
    }),
  );
}

/** Renders active filter summary chips with localized labels and one-click clear actions. */
export function renderActiveFilterChips(
  opts: Pick<
    TaskListViewOptions,
    | "project"
    | "tasks"
    | "i18n"
    | "filters"
    | "sections"
    | "customFields"
    | "onFiltersChange"
  >,
): HTMLElement | null {
  const filters = opts.filters;
  if (!filters) return null;
  const { t } = opts.i18n;
  const chips: Array<{ key: string; label: string; clear: () => void }> = [];

  if (filters.status) {
    const label = filters.status
      .split(",")
      .map((token) =>
        token === "none"
          ? t("taskPane.statusNone")
          : (opts.project.statuses.find((s) => s.id === token)?.name ?? token),
      )
      .join(", ");
    chips.push({
      key: "status",
      label: `${t("filter.status")}: ${label}`,
      clear: () => opts.onFiltersChange?.({ ...filters, status: "" }),
    });
  }
  if (filters.section) {
    const label = filters.section
      .split(",")
      .map((token) =>
        token === "none"
          ? t("sections.noSection")
          : ((opts.sections ?? []).find((s) => s.id === token)?.name ?? token),
      )
      .join(", ");
    chips.push({
      key: "section",
      label: `${t("filter.section")}: ${label}`,
      clear: () => opts.onFiltersChange?.({ ...filters, section: "" }),
    });
  }
  if (filters.assignee) {
    chips.push({
      key: "assignee",
      label: `${t("filter.assignee")}: ${localizeUserFilterValue(filters.assignee, opts, t)}`,
      clear: () => opts.onFiltersChange?.({ ...filters, assignee: "" }),
    });
  }
  if (filters.createdBy) {
    chips.push({
      key: "createdBy",
      label: `${t("filter.createdBy")}: ${localizeUserFilterValue(filters.createdBy, opts, t)}`,
      clear: () => opts.onFiltersChange?.({ ...filters, createdBy: "" }),
    });
  }
  if (filters.dueBucket) {
    chips.push({
      key: "dueBucket",
      label: `${t("filter.dueBucket")}: ${localizeDueBucketValue(filters.dueBucket, t)}`,
      clear: () => opts.onFiltersChange?.({ ...filters, dueBucket: "" }),
    });
  }
  if (filters.taskKind) {
    const label = filters.taskKind
      .split(",")
      .map((token) =>
        token === "milestone"
          ? t("task.kind.milestone")
          : token === "task"
            ? t("task.kind.task")
            : token,
      )
      .join(", ");
    chips.push({
      key: "taskKind",
      label: `${t("filter.taskKind")}: ${label}`,
      clear: () => opts.onFiltersChange?.({ ...filters, taskKind: "" }),
    });
  }
  if (filters.completion !== "all") {
    const completionLabel =
      filters.completion === "incomplete"
        ? t("filter.completionIncomplete")
        : t("filter.completionCompleted");
    chips.push({
      key: "completion",
      label: `${t("filter.completion")}: ${completionLabel}`,
      clear: () => opts.onFiltersChange?.({ ...filters, completion: "all" }),
    });
  }
  if (!filters.includeSubtasks) {
    chips.push({
      key: "includeSubtasks",
      label: t("filter.excludeSubtasksChip"),
      clear: () => opts.onFiltersChange?.({ ...filters, includeSubtasks: true }),
    });
  }
  for (const cfToken of filters.cf ?? []) {
    const sep = cfToken.indexOf(":");
    const fieldId = sep > 0 ? cfToken.slice(0, sep) : cfToken;
    const rawVal = sep > 0 ? cfToken.slice(sep + 1) : "";
    const def = (opts.customFields ?? []).find((d) => d.id === fieldId);
    const displayVal =
      def?.options.find((o) => o.id === rawVal)?.label ?? rawVal;
    chips.push({
      key: `cf:${fieldId}`,
      label: `${def?.name ?? fieldId}: ${displayVal}`,
      clear: () =>
        opts.onFiltersChange?.({
          ...filters,
          cf: (filters.cf ?? []).filter((entry) => entry !== cfToken),
        }),
    });
  }
  if (chips.length === 0) return null;
  return el(
    "div",
    {
      cls: "prood-filter-chips",
      attrs: { "data-filter-chips": true },
    },
    ...chips.map((chip) =>
      el(
        "button",
        {
          type: "button",
          cls: "prood-filter-chip",
          attrs: { "data-filter-chip": chip.key },
          on: { click: chip.clear },
        },
        `${chip.label} ×`,
      ),
    ),
  );
}
