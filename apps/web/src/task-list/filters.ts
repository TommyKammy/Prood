import { sourceOptions } from "../source-filters.js";
import { isTaskDueFilter, TASK_DUE_FILTERS, TASK_DUE_QUICK_FILTERS } from "@prood/domain";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import type { TaskFilterState } from "../api.js";
import { loadProjectMembersCached, peekProjectMembersCached } from "../task-api.js";
import { appendAssigneeOptions, appendCreatedByOptions, type TaskListViewOptions } from "./state.js";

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
  return raw
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean)
    .map((token) => isTaskDueFilter(token) ? t(`filter.due.${token}`) : token)
    .join(", ");
}

function filterField(
  labelFor: string,
  labelText: string,
  control: HTMLElement,
): HTMLElement {
  return el(
    "span",
    { cls: "prood-filter-item" },
    el("label", { cls: "prood-sr-only", attrs: { for: labelFor }, text: labelText }),
    control,
  );
}

/** Renders a Billables-style quick-filter pill strip for one-click List filtering. */
export function renderQuickFilterPills(
  opts: Pick<
    TaskListViewOptions,
    "i18n" | "filters" | "onFiltersChange"
  >,
): HTMLElement {
  const { t } = opts.i18n;
  const current: TaskFilterState = opts.filters ?? {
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

  const emitPatch = (patch: Partial<TaskFilterState>) => {
    opts.onFiltersChange?.({ ...current, ...patch });
  };

  const isMe = current.assignee === "me";
  const isIncomplete = current.completion === "incomplete";

  const pill = (
    key: string,
    label: string,
    active: boolean,
    onClick: () => void,
  ) =>
    el("button", {
      type: "button",
      cls: active ? "prood-quick-filter-pill is-active" : "prood-quick-filter-pill",
      attrs: {
        "data-quick-filter": key,
        "aria-pressed": String(active),
      },
      text: label,
      on: { click: onClick },
    });

  return el(
    "div",
    {
      cls: "prood-quick-filters",
      attrs: {
        "data-task-quick-filters": true,
        role: "group",
        "aria-label": t("aria.taskFilters"),
      },
    },
    pill("me", t("filter.assigneeMe"), isMe, () =>
      emitPatch({ assignee: isMe ? "" : "me" }),
    ),
    ...TASK_DUE_QUICK_FILTERS.map((due) => {
      const active = current.dueBucket === due;
      return pill(due, t(`filter.due.${due}`), active, () =>
        emitPatch({ dueBucket: active ? "" : due }),
      );
    }),
    pill("incomplete", t("filter.completionIncomplete"), isIncomplete, () =>
      emitPatch({ completion: isIncomplete ? "all" : "incomplete" }),
    ),
  );
}

/** The List stages individual conditions. Other views apply their controls immediately. */
export function renderFilterBar(
  opts: Pick<
    TaskListViewOptions,
    | "project" | "i18n" | "filters" | "sections" | "unsectioned" | "customFields" | "onFiltersChange"
    | "onResetFilters"
  > & {tasks?: readonly unknown[]},
  mode: "instant" | "submit" = "instant",
  draft: Map<string, string[]> = new Map(),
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
  let customFilters = current.cf;
  const emit = () => {
    const author = mode === "submit" && !draft.has("createdBy") ? current.createdBy : createdBySelect.value;
    opts.onFiltersChange?.({
      status: status.value,
      ...(sectionSelect
        ? { section: sectionSelect.value }
        : current.section
          ? { section: current.section }
          : {}),
      assignee: mode === "submit" && !draft.has("assignee") ? current.assignee : assignee.value,
      ...(source.value && {source: source.value}),
      ...(author ? { createdBy: author } : {}),
      dueBucket: dueBucket.value,
      taskKind: mode === "submit" && !draft.has("taskKind") ? current.taskKind : taskKind.value,
      completion: completion.value as TaskFilterState["completion"],
      includeSubtasks: includeSubtasks.checked,
      asOfDate: current.asOfDate,
      ...(current.triage ? { triage: current.triage } : {}),
      ...(current.cycle ? { cycle: current.cycle } : {}),
      ...(customFilters?.length ? { cf: customFilters } : {}),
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

  if (mode === "submit" || sections.length > 0 || (current.section ?? "") !== "") {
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
                  ? opts.unsectioned?.name || t("sections.noSection")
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
        text: opts.unsectioned?.name || t("sections.noSection"),
        selected: currentSection === "none",
      }),
      extraSection,
    );
    if (mode === "instant") sectionSelect.addEventListener("change", emit);
  }

  const assignee = el("select", {
    id: "prood-filter-assignee",
    cls: "prood-select",
    attrs: { "data-task-filter": "assignee" },
  });
  const source = el("select", { cls: "prood-select", id: "prood-filter-source", attrs: { "data-task-filter": "source" } },
    ...sourceOptions(opts.tasks ?? [], draft.get("source")?.[0] ?? current.source ?? "", t));
  source.value = current.source ?? "";
  const createdBySelect = el("select", {
    id: "prood-filter-created-by",
    cls: "prood-select",
    attrs: { "data-task-filter": "createdBy" },
  });
  function populatePeople(select: HTMLSelectElement, value: string) {
    const cached = peekProjectMembersCached(project.id);
    const populate = select === assignee ? appendAssigneeOptions : appendCreatedByOptions;
    populate(select, cached?.members ?? [], value, t);
    if (!cached?.fresh) {
      void loadProjectMembersCached(project.id).then(members => {
        if (select.isConnected) populate(select, members, select.value, t);
      });
    }
  }
  if (mode === "instant") {
    populatePeople(assignee, current.assignee);
    populatePeople(createdBySelect, current.createdBy ?? "");
  }
  const extraDueBucketOption =
    current.dueBucket !== "" && !isTaskDueFilter(current.dueBucket)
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
    ...TASK_DUE_FILTERS.map((bucket) =>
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
    source,
    createdBySelect,
    dueBucket,
    taskKind,
    completion,
    includeSubtasks,
  ]) {
    if (mode === "instant") control.addEventListener("change", emit);
  }
  const cfFilterControls: HTMLElement[] = [];
  let readCustomFilter: (() => void) | undefined;
  let prepareCustomFilter: ((value: string) => void) | undefined;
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
    const valueSlot = el("div", { cls: "prood-cf-filter-value" });
    const attrs = { "data-filter-cf-value": true, "aria-label": t("filter.customFieldValuePlaceholder") };
    const input = () => el("input", {
      id: "prood-filter-cf-value", type: "text", cls: "prood-input prood-input-compact",
      attrs: { ...attrs, placeholder: t("filter.customFieldValuePlaceholder") },
    });
    let cfValueInput: HTMLInputElement | HTMLSelectElement = input();
    valueSlot.append(cfValueInput);
    if (mode === "submit") {
      prepareCustomFilter = (value: string) => {
        const def = customFieldDefs.find(d => d.id === cfFieldSelect.value);
        const kind = def?.fieldType;
        if (def && (kind === "user" || kind === "boolean" || kind === "single_select" || kind === "multi_select")) {
          const select = el("select", { cls: "prood-select prood-select-compact",
            id: "prood-filter-cf-value", attrs: { ...attrs, "aria-label": def.name } });
          const add = (id: string, text: string) => select.append(el("option", { val: id, text, selected: value === id }));
          add("", t("cf.pickValue"));
          add("__empty__", t("taskPane.customFields.unset"));
          if (kind === "user") {
            select.disabled = true;
            void loadProjectMembersCached(project.id).then(items => {
              if (cfValueInput !== select) return;
              for (const member of items) add(member.userId, member.displayName);
              select.disabled = false;
            });
          } else if (kind === "boolean") {
            add("true", t("taskPane.customFields.boolTrue"));
            add("false", t("taskPane.customFields.boolFalse"));
          } else {
            for (const opt of def.options) add(opt.id, opt.label);
          }
          cfValueInput = select;
        } else {
          cfValueInput = input();
          if (kind === "number") cfValueInput.inputMode = "decimal";
          cfValueInput.value = value;
        }
        valueSlot.replaceChildren(cfValueInput);
      };
      cfFieldSelect.addEventListener("change", () => prepareCustomFilter?.(""));
    }
    readCustomFilter = () => {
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
      const prevCf = (customFilters ?? []).filter(
        (entry) => !entry.startsWith(`${fieldId}:`),
      );
      customFilters = [...prevCf, token];
    };
    cfFilterControls.push(
      filterField("prood-filter-cf-field", t("filter.customField"), cfFieldSelect),
      valueSlot,
    );
    if (mode === "instant") cfFilterControls.push(el("button", {
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-filter-cf-apply": true },
      text: t("filter.customFieldApply"),
      on: { click: () => {
        readCustomFilter?.();
        if (customFilters !== current.cf) emit();
      } },
    }));
  }

  const reset = el("button", {
    cls: "prood-btn-secondary prood-btn-compact",
    attrs: { "data-task-filter-reset": true },
    text: t("filter.reset"),
    on: { click: () => opts.onResetFilters?.() },
  });
  const form = el(
    "form",
    {
      cls: "prood-task-filters",
      attrs: {
        "data-task-filter-bar": true,
        "aria-label": t("aria.taskFilters"),
      },
      on: { submit: (event) => {
        event.preventDefault();
        if (mode === "submit") {
          readCustomFilter?.();
          emit();
        }
      } },
    },
  );
  const fields: Array<[string, string, HTMLSelectElement]> = [
    ...(project.statuses.length || current.status ? [["status", t("filter.status"), status] as [string, string, HTMLSelectElement]] : []),
    ...(sectionSelect ? [["section", t("filter.section"), sectionSelect] as [string, string, HTMLSelectElement]] : []),
    ["assignee", t("filter.assignee"), assignee],
    ["source", t("origin.filter"), source],
    ["createdBy", t("filter.createdBy"), createdBySelect],
    ["dueBucket", t("filter.dueBucket"), dueBucket],
    ["taskKind", t("filter.taskKind"), taskKind],
    ["completion", t("filter.completion"), completion],
  ];
  const subtaskCheck = el("label", { cls: "prood-checkbox-row prood-filter-check" },
    includeSubtasks, el("span", { text: t("filter.includeSubtasks") }));
  if (mode === "instant") {
    form.append(...fields.map(([, label, select]) => filterField(select.id, label, select)),
      ...cfFilterControls, subtaskCheck, reset);
    return form;
  }

  // List only. Keep the quick filters independent of the draft submitted by Apply.
  const rows = el("div", { cls: "prood-filter-rows" });
  const choices = el("div", {
    cls: "prood-filter-choices",
    attrs: { hidden: true, role: "group", "aria-label": t("filter.add"), "data-filter-choices": true },
  });
  const apply = el("button", {
    type: "submit", cls: "prood-btn-primary prood-btn-compact",
    attrs: { hidden: true, "data-list-apply": true }, text: t("list.tools.apply"),
  });
  const add = el("button", {
    cls: "prood-list-tool", text: "+ " + t("filter.add"),
    attrs: { "data-filter-add": true, "aria-expanded": "false", "aria-label": t("filter.add") },
    on: { click: () => {
      choices.hidden = !choices.hidden;
      add.setAttribute("aria-expanded", String(!choices.hidden));
      if (!choices.hidden) choices.querySelector<HTMLButtonElement>("button:not([hidden])")?.focus();
    } },
  });

  const editors = new Map<string, () => void>();
  function choice(key: string, label: string, ...nodes: HTMLElement[]) {
    const option = el("button", {
      cls: "prood-popover-item", text: label, attrs: { "data-filter-choice": key },
      on: { click: () => show(true) },
    });
    function show(focus = false) {
      choices.hidden = true;
      add.setAttribute("aria-expanded", "false");
      option.hidden = true;
      add.hidden = !choices.querySelector("button:not([hidden])");
      const row = el("div", { cls: "prood-filter-row", attrs: { "data-filter-row": key } }, ...nodes);
      const controls = () => Array.from(row.querySelectorAll<HTMLInputElement | HTMLSelectElement>("input, select"));
      const read = () => controls().map(c => c === includeSubtasks ? String(includeSubtasks.checked) : c.value);
      function restore(values: string[]) {
        controls().forEach((control, index) => {
          const value = values[index] ?? "";
          if (control === includeSubtasks) includeSubtasks.checked = value === "true";
          else control.value = value;
        });
      }
      if (key === "assignee") populatePeople(assignee, draft.get(key)?.[0] ?? current.assignee);
      if (key === "createdBy") populatePeople(createdBySelect, draft.get(key)?.[0] ?? current.createdBy ?? "");
      const original = read();
      const saved = draft.get(key);
      if (saved) restore(saved);
      if (key === "cf") prepareCustomFilter?.(saved?.[1] ?? "");
      draft.set(key, saved ?? read());
      row.addEventListener("input", () => draft.set(key, read()));
      row.addEventListener("change", () => draft.set(key, read()));
      row.append(el("button", {
        cls: "prood-icon-btn", text: "×", attrs: { "aria-label": t("action.cancel") + " " + label },
        on: { click: () => {
          restore(original);
          draft.delete(key);
          row.remove();
          option.hidden = add.hidden = false;
          apply.hidden = !rows.childElementCount;
          add.focus();
        } },
      }));
      rows.append(row);
      apply.hidden = false;
      if (focus) controls()[0]?.focus();
    }
    editors.set(key, show);
    choices.append(option);
  }
  for (const [key, label, select] of fields) {
    choice(key, label, el("label", { attrs: { for: select.id }, text: label }), select);
  }
  choice("includeSubtasks", t("filter.includeSubtasks"), subtaskCheck);
  if (cfFilterControls.length) choice("cf", t("filter.customField"), ...cfFilterControls);
  for (const key of draft.keys()) editors.get(key)?.();
  reset.className = "prood-list-tool";
  form.append(rows, el("div", { cls: "prood-filter-actions" }, add, reset, apply), choices);
  return form;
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
    | "unsectioned"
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
          ? opts.unsectioned?.name || t("sections.noSection")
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
  if (filters.source) {
    chips.push({
      key: "source",
      label: `${t("origin.filter")}: ${sourceOptions(opts.tasks, filters.source, t).find(o => o.value === filters.source)?.text}`,
      clear: () => opts.onFiltersChange?.({ ...filters, source: "" }),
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
  // These filters can also be inherited from a saved view or a deep link.
  if (filters.cycle) {
    chips.push({
      key: "cycle",
      label: `${t("devFlow.tab.cycles")}: ${filters.cycle}`,
      clear: () => opts.onFiltersChange?.({ ...filters, cycle: "" }),
    });
  }
  if (filters.triage) {
    chips.push({
      key: "triage",
      label: `${t("devFlow.tab.triage")}: ${filters.triage}`,
      clear: () => opts.onFiltersChange?.({ ...filters, triage: "" }),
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
    const displayVal = rawVal === "__empty__" ? t("taskPane.customFields.unset")
      : def?.fieldType === "boolean" ? t(rawVal === "true" ? "taskPane.customFields.boolTrue" : "taskPane.customFields.boolFalse")
      : def?.fieldType === "user" ? localizeUserFilterValue(rawVal, opts, t)
      : def?.options.find((o) => o.id === rawVal)?.label ?? rawVal;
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
