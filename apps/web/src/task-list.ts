import type { ProjectDto, ProjectMemberDto, TaskDto } from "@prood/contracts";
import type { StatusId, TaskPublicId } from "@prood/domain";
import type { TaskFilterState } from "./api.js";
import { createCopyControl } from "./clipboard.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import {
  loadProjectMembersCached,
  peekProjectMembersCached,
} from "./task-api.js";

export interface TaskListViewOptions {
  project: ProjectDto;
  tasks: TaskDto[];
  i18n: I18nInstance;
  draftTitle: string;
  draftStatusId: StatusId | "";
  creating: boolean;
  createError: string;
  createNotice: string;
  loadError: string;
  highlightedTaskId: TaskPublicId | null;
  filters?: TaskFilterState;
  selectedTaskId?: TaskPublicId | null;
  onDraftChange: (title: string, statusId: StatusId | "") => void;
  onSubmitCreate: (title: string, statusId: StatusId | null) => void;
  onFiltersChange?: (filters: TaskFilterState) => void;
  onResetFilters?: () => void;
  onSelectTask?: (taskId: TaskPublicId) => void;
}

function appendAssigneeOptions(
  select: HTMLSelectElement,
  projectId: string,
  members: ProjectMemberDto[],
  selected: string,
  t: I18nInstance["t"],
): void {
  const options: HTMLOptionElement[] = [
    el("option", {
      val: "",
      text: t("filter.assigneeAll"),
      selected: selected === "",
    }),
    el("option", {
      val: "me",
      text: t("filter.assigneeMe"),
      selected: selected === "me",
    }),
    el("option", {
      val: "unassigned",
      text: t("filter.assigneeUnassigned"),
      selected: selected === "unassigned",
    }),
  ];
  for (const member of members) {
    options.push(
      el("option", {
        val: member.userId,
        text: `${member.displayName} (${member.email})`,
        selected: selected === member.userId,
      }),
    );
  }
  if (
    selected !== "" &&
    selected !== "me" &&
    selected !== "unassigned" &&
    !members.some((member) => member.userId === selected)
  ) {
    const label = selected.includes(",")
      ? selected
          .split(",")
          .map((token) => {
            if (token === "me") return t("filter.assigneeMe");
            if (token === "unassigned") return t("filter.assigneeUnassigned");
            const member = members.find((item) => item.userId === token);
            return member ? `${member.displayName} (${member.email})` : token;
          })
          .join(", ")
      : selected;
    options.push(el("option", { val: selected, text: label, selected: true }));
  }
  select.replaceChildren(...options);
  select.value = selected;
  void projectId;
}

export function renderFilterBar(
  opts: Pick<
    TaskListViewOptions,
    "project" | "i18n" | "filters" | "onFiltersChange" | "onResetFilters"
  >,
): HTMLElement {
  const { project, i18n, filters } = opts;
  const { t } = i18n;
  const current: TaskFilterState = filters ?? {
    status: "",
    assignee: "",
    dueBucket: "",
    completion: "all",
    includeSubtasks: true,
    asOfDate: "",
  };
  const emit = () => {
    opts.onFiltersChange?.({
      status: status.value,
      assignee: assignee.value,
      dueBucket: dueBucket.value,
      completion: completion.value as TaskFilterState["completion"],
      includeSubtasks: includeSubtasks.checked,
      asOfDate: current.asOfDate,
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
  const assignee = el("select", {
    id: "prood-filter-assignee",
    cls: "prood-select",
    attrs: { "data-task-filter": "assignee" },
  });
  const cached = peekProjectMembersCached(project.id);
  appendAssigneeOptions(
    assignee,
    project.id,
    cached?.members ?? [],
    current.assignee,
    t,
  );
  if (!cached?.fresh) {
    void loadProjectMembersCached(project.id).then((members) => {
      if (typeof document !== "undefined" && assignee.isConnected) {
        appendAssigneeOptions(
          assignee,
          project.id,
          members,
          assignee.value,
          t,
        );
      }
    });
  }
  const dueBucketValues = ["overdue", "today", "next_7_days", "later", "none"] as const;
  const knownDueBuckets = new Set<string>(dueBucketValues);
  const extraDueBucketOption =
    current.dueBucket !== "" && !knownDueBuckets.has(current.dueBucket)
      ? el("option", {
          val: current.dueBucket,
          text: current.dueBucket
            .split(",")
            .map((token) =>
              knownDueBuckets.has(token)
                ? t(`filter.due.${token as (typeof dueBucketValues)[number]}`)
                : token,
            )
            .join(", "),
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
    ...dueBucketValues.map((bucket) =>
      el("option", {
        val: bucket,
        text: t(`filter.due.${bucket}`),
        selected: current.dueBucket === bucket,
      }),
    ),
    extraDueBucketOption,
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
  for (const control of [status, assignee, dueBucket, completion, includeSubtasks]) {
    control.addEventListener("change", emit);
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
    fieldGroup("prood-filter-assignee", t("filter.assignee"), assignee),
    fieldGroup("prood-filter-due", t("filter.dueBucket"), dueBucket),
    fieldGroup("prood-filter-completion", t("filter.completion"), completion),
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

function approvalBadge(
  task: TaskDto,
  t: I18nInstance["t"],
): HTMLElement | null {
  const status = task.approvalStatus;
  if (!status || status === "cancelled") return null;
  const key =
    status === "pending"
      ? "approval.badge.pending"
      : status === "approved"
        ? "approval.badge.approved"
        : status === "expired"
          ? "approval.badge.expired"
          : "approval.badge.rejected";
  return el("span", {
    cls: `prood-approval-badge is-${status}`,
    attrs: { "data-approval-badge": status },
    text: t(key),
  });
}

export function renderTaskListView(opts: TaskListViewOptions): HTMLElement {
  const { project, tasks, i18n } = opts;
  const { t, formatTaskCount } = i18n;

  const titleRow = el(
    "div",
    { cls: "prood-view-title-row" },
    el("h1", { cls: "prood-view-title", text: project.name }),
    el("span", {
      cls: "prood-badge",
      attrs: { "data-project-kind": project.kind },
      text: t(
        project.kind === "development"
          ? "project.kind.development"
          : "project.kind.general",
      ),
    }),
    el("span", {
      cls: "prood-badge",
      text: t(
        project.visibility === "private"
          ? "project.visibility.private"
          : "project.visibility.workspace",
      ),
    }),
    project.devSettings
      ? el("code", {
          cls: "prood-key-badge",
          attrs: { "data-project-prefix": project.devSettings.prefix },
          text: project.devSettings.prefix,
        })
      : null,
  );

  const countEl = opts.loadError
    ? null
    : el("p", {
        cls: "prood-count",
        attrs: { "data-task-count": String(tasks.length) },
        text: formatTaskCount(tasks.length),
      });

  const container = el(
    "section",
    { cls: "prood-panel", attrs: { "aria-label": t("aria.taskList") } },
    el("div", { cls: "prood-view-header" }, titleRow, countEl),
  );

  container.appendChild(renderFilterBar(opts));

  if (project.myRole !== "viewer") {
    const titleInput = el("input", {
      id: "prood-new-task-title",
      cls: "prood-input",
      type: "text",
      required: true,
      placeholder: t("task.titlePlaceholder"),
      val: opts.draftTitle,
      attrs: { "data-task-title-input": true },
    });
    const statusSelect = el(
      "select",
      {
        id: "prood-new-task-status",
        cls: "prood-select",
        attrs: { "data-task-status-select": true },
      },
      ...project.statuses.map((st) =>
        el("option", {
          val: st.id,
          text: st.name,
          selected: opts.draftStatusId === st.id,
        }),
      ),
    );
    const emitDraft = () =>
      opts.onDraftChange(
        titleInput.value,
        (statusSelect.value as StatusId | "") || "",
      );
    titleInput.addEventListener("input", emitDraft);
    statusSelect.addEventListener("change", emitDraft);

    const form = el(
      "form",
      {
        cls: "prood-inline-form",
        attrs: { "data-create-task-form": true },
        on: {
          submit: (e) => {
            e.preventDefault();
            opts.onSubmitCreate(
              titleInput.value,
              (statusSelect.value || null) as StatusId | null,
            );
          },
        },
      },
      fieldGroup(
        "prood-new-task-title",
        t("task.titleLabel"),
        titleInput,
        "prood-field prood-grow",
      ),
      fieldGroup(
        "prood-new-task-status",
        t("task.statusLabel"),
        statusSelect,
        "prood-field prood-status-col",
      ),
      el("button", {
        type: "submit",
        cls: "prood-btn-primary",
        disabled: opts.creating,
        attrs: { "data-create-task-submit": true },
        text: opts.creating ? t("task.creating") : t("action.createTask"),
      }),
    );
    container.appendChild(form);
  } else {
    container.appendChild(
      el("p", {
        cls: "prood-notice",
        attrs: { "data-readonly-notice": true },
        text: t("task.readOnlyNotice"),
      }),
    );
  }

  const notice = alertBanner(opts.createError, opts.createNotice);
  if (notice) container.appendChild(notice);

  if (opts.loadError) {
    container.appendChild(
      el("p", {
        cls: "prood-auth-feedback",
        attrs: { role: "alert", "data-task-load-error": true },
        text: opts.loadError,
      }),
    );
    return container;
  }

  if (tasks.length === 0) {
    container.appendChild(
      el(
        "section",
        { cls: "prood-empty" },
        el("h2", { text: t("empty.tasks.title") }),
        el("p", { text: t("empty.tasks.description") }),
      ),
    );
    return container;
  }

  const showKeyColumn =
    project.kind === "development" ||
    project.devSettings !== null ||
    tasks.some((item) => item.issueKey !== null);
  const statusById = new Map(project.statuses.map((st) => [st.id, st.name]));
  const columns = showKeyColumn
    ? [
        t("task.col.key"),
        t("task.col.title"),
        t("task.col.status"),
        t("task.col.assignee"),
        t("task.col.publicId"),
      ]
    : [
        t("task.col.title"),
        t("task.col.status"),
        t("task.col.assignee"),
        t("task.col.publicId"),
      ];

  const rows = tasks.map((task) => {
    const keyCell = showKeyColumn
      ? el(
          "td",
          { attrs: { "data-label": t("task.col.key") } },
          task.issueKey
            ? el(
                "div",
                { cls: "prood-id-cell" },
                el("code", {
                  id: `key-${task.id}`,
                  cls: "prood-key-badge",
                  attrs: { "data-task-key": task.issueKey },
                  text: task.issueKey,
                }),
                createCopyControl({
                  targetId: `key-${task.id}`,
                  buttonText: t("action.copyKey"),
                  screenReaderSuffix: task.issueKey,
                  copyKind: "key",
                }),
              )
            : "—",
        )
      : null;

    return el(
      "tr",
      {
        cls:
          opts.highlightedTaskId === task.id || opts.selectedTaskId === task.id
            ? "prood-row-highlight"
            : undefined,
        attrs: {
          "data-task-row": task.id,
          ...(opts.onSelectTask
            ? {
                tabindex: 0,
                "aria-label": t("aria.taskRow", { title: task.title }),
              }
            : {}),
        },
        on: opts.onSelectTask
          ? {
              click: (event) => {
                const target = event.target as Element | null;
                if (target?.closest("button, a, input, select, textarea")) return;
                opts.onSelectTask!(task.id);
              },
              keydown: (event) => {
                if (
                  isImeComposing(event as KeyboardEvent) ||
                  event.target !== event.currentTarget
                ) {
                  return;
                }
                const key = (event as KeyboardEvent).key;
                if (key === "Enter" || key === " ") {
                  event.preventDefault();
                  opts.onSelectTask!(task.id);
                }
              },
            }
          : undefined,
      },
      keyCell,
      el(
        "th",
        { attrs: { scope: "row" } },
        el("span", { cls: "prood-task-title", text: task.title }),
        approvalBadge(task, t),
      ),
      el("td", {
        attrs: {
          "data-label": t("task.col.status"),
          "data-task-status": task.statusId ?? "",
        },
        text: (task.statusId && statusById.get(task.statusId)) || "—",
      }),
      el("td", {
        attrs: {
          "data-label": t("task.col.assignee"),
          "data-task-assignee": task.assigneeId ?? "",
        },
        text: task.assigneeDisplayName ?? task.assigneeId ?? "—",
      }),
      el(
        "td",
        { attrs: { "data-label": t("task.col.publicId") } },
        el(
          "div",
          { cls: "prood-id-cell" },
          el("code", {
            id: `id-${task.id}`,
            cls: "prood-mono",
            attrs: { "data-task-public-id": task.id },
            text: task.id,
          }),
          createCopyControl({
            targetId: `id-${task.id}`,
            buttonText: t("action.copyId"),
            screenReaderSuffix: task.id,
            copyKind: "id",
          }),
        ),
      ),
    );
  });

  const table = el(
    "table",
    { cls: "prood-table" },
    el("caption", {
      id: "prood-task-table-caption",
      cls: "prood-sr-only",
      text: t("task.tableCaption"),
    }),
    el(
      "thead",
      {},
      el(
        "tr",
        {},
        ...columns.map((c) => el("th", { attrs: { scope: "col" }, text: c })),
      ),
    ),
    el("tbody", {}, ...rows),
  );

  container.appendChild(
    el(
      "div",
      {
        cls: "prood-table-wrap",
        attrs: {
          tabindex: 0,
          role: "region",
          "aria-labelledby": "prood-task-table-caption",
        },
      },
      table,
    ),
  );
  return container;
}
