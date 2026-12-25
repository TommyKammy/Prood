import type { TaskDto } from "@prood/contracts";
import { el, fieldGroup } from "../dom.js";
import type { TaskPanePlacementsController } from "./placements-and-actions.js";
import type { TaskPanePropertiesController } from "./properties-form.js";
import type { PaneFields } from "./state.js";
import type { TaskPaneSectionHost } from "./types.js";

type GroupKey = "fields" | "related" | "requests";

export interface ExtraGroups {
  task: TaskDto;
  fields: PaneFields;
  comparison: HTMLElement;
  formBody: HTMLElement;
  readOnly: boolean;
  fieldsLocked: boolean;
  canWrite: boolean;
  t: TaskPaneSectionHost["t"];
  properties: Pick<TaskPanePropertiesController, "dateField">;
  placements: Pick<
    TaskPanePlacementsController,
    "handleCopy" | "handleDelete" | "renderMoveForm" | "renderMemberships" | "addWork"
  >;
}

export function renderExtraGroups({
  task, fields, comparison, formBody, readOnly, fieldsLocked,
  canWrite, t, properties, placements,
}: ExtraGroups) {
  const { start, section, cycle, estimate, actual, kind, progress, progressRange, completedAt } = fields;
  const disclosure = (
    key: GroupKey,
    label: string,
    summary: string | null,
    ...children: (Node | null)[]
  ) => {
    const previous = formBody.querySelector<HTMLDetailsElement>(
      "[data-pane-group=" + key + "]",
    );
    return el(
      "details",
      {
        cls: "prood-pane-group",
        attrs: {
          "data-pane-group": key,
          "data-has-items": previous?.dataset.hasItems,
          open: previous?.open,
        },
      },
      el(
        "summary",
        {},
        el("span", { cls: "prood-pane-group-label", text: label }),
        el("span", {
          cls: "prood-pane-group-badge",
          attrs: { "data-pane-group-badge": key, hidden: true },
        }),
        key === "related"
          ? el("span", {
              cls: "prood-pane-group-warning",
              attrs: { "data-task-pane-blockers": true, hidden: true },
            })
          : null,
        summary ? el("span", { cls: "prood-pane-group-hint", text: summary }) : null,
      ),
      el("div", { cls: "prood-pane-group-body" }, ...children),
    );
  };

  return el(
    "div",
    { cls: "prood-pane-extras" },
    disclosure(
      "fields",
      t("taskPane.moreFields"),
      t("taskPane.moreFieldsHint"),
      el(
        "div",
        { cls: "prood-pane-properties prood-pane-properties-secondary" },
        properties.dateField(
          "start",
          start,
          t("taskPane.startOn"),
          t("taskPane.clearStart"),
          readOnly,
          fieldsLocked,
        ),
        fieldGroup(
          "prood-task-pane-section",
          t("taskPane.section"),
          section,
        ),
        el(
          "div",
          { cls: "prood-field prood-pane-effort" },
          el(
            "div",
            { cls: "prood-pane-effort-inputs" },
            fieldGroup(
              "prood-task-pane-estimate",
              t("planning.estimate"),
              estimate,
            ),
            fieldGroup(
              "prood-task-pane-actual",
              t("planning.actual"),
              actual,
            ),
          ),
          comparison,
        ),
      ),
      el(
        "div",
        { cls: "prood-task-pane-grid prood-task-pane-prop-grid" },
        fieldGroup("prood-task-pane-cycle", t("taskPane.cycle"), cycle),
        fieldGroup("prood-task-pane-kind", t("taskPane.kind"), kind),
        fieldGroup(
          "prood-task-pane-progress",
          t("taskPane.progress"),
          el(
            "div",
            { cls: "prood-task-pane-progress-row" },
            progressRange,
            progress,
          ),
        ),
      ),
      fieldGroup(
        "prood-task-pane-completed-at",
        t("taskPane.completedAt"),
        completedAt,
      ),
      el(
        "section",
        { cls: "prood-task-pane-section" },
        el("h2", {
          cls: "prood-view-subtitle",
          text: t("taskPane.customFields.title"),
        }),
        el("div", { attrs: { "data-task-pane-custom-fields": true } }),
      ),
      el(
        "section",
        { cls: "prood-task-pane-section" },
        el("h2", {
          cls: "prood-view-subtitle",
          text: t("taskPane.recurrence.title"),
        }),
        el("div", { attrs: { "data-task-pane-recurrence": true } }),
      ),
      el(
        "section",
        { cls: "prood-task-pane-section" },
        el("h2", {
          cls: "prood-view-subtitle",
          text: t("taskPane.devFlow.githubLinks"),
        }),
        el("div", { attrs: { "data-task-pane-github-links": true } }),
      ),
      el(
        "section",
        { cls: "prood-task-pane-section" },
        el("h2", {
          cls: "prood-view-subtitle",
          text: t("taskPane.devFlow.similarIssues"),
        }),
        el("div", { attrs: { "data-task-pane-similar-tasks": true } }),
      ),
      readOnly ? null : renderActions(placements, t, fieldsLocked),
    ),
    disclosure(
      "related",
      t("taskPane.related"),
      t("taskPane.relatedHint"),
      el(
        "section",
        { cls: "prood-task-pane-section" },
        el("h2", {
          cls: "prood-view-subtitle",
          text: t("taskPane.attachments"),
        }),
        el("div", {
          cls: "prood-task-pane-attachments",
          attrs: { "data-task-pane-attachments": true },
        }),
        el("div", { attrs: { "data-task-pane-attachment-upload": true } }),
      ),
      el(
        "section",
        { cls: "prood-task-pane-section" },
        el("h2", {
          cls: "prood-view-subtitle",
          text: t("taskPane.dependencies"),
        }),
        el("div", { attrs: { "data-task-pane-deps": true } }),
      ),
      el("div", { attrs: { "data-task-pane-automation": true } }),
      canWrite
        ? el(
            "div",
            { cls: "inv-row task-work-log" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: fieldsLocked,
              attrs: { "data-work-add": true },
              text: "+ " + t("workLog.add"),
              on: { click: () => placements.addWork() },
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: fieldsLocked,
              attrs: { "data-work-details": true },
              text: t("workLog.details"),
              on: { click: () => placements.addWork(true) },
            }),
            task.actualHours != null &&
              el("small", {
                cls: "prood-muted",
                text: t("workLog.split", {
                  dated: task.loggedHours ?? 0,
                  unknown:
                    Math.round((task.actualHours - (task.loggedHours ?? 0)) * 100) /
                    100,
                }),
              }),
          )
        : null,
      placements.renderMemberships(task),
    ),
    disclosure(
      "requests",
      t("taskPane.requests"),
      null,
      el(
        "section",
        { cls: "prood-task-pane-section" },
        el("h2", {
          cls: "prood-view-subtitle",
          text: t("taskPane.approvals"),
        }),
        el("div", { attrs: { "data-task-pane-approvals": true } }),
      ),
      el("section", {
        cls: "prood-due-change-region prood-task-pane-section",
        attrs: {
          role: "region",
          "aria-label": t("taskPane.dueChange.region"),
          "data-task-pane-due-change": true,
        },
      }),
    ),
  );
}

function renderActions(
  placements: ExtraGroups["placements"],
  t: ExtraGroups["t"],
  fieldsLocked: boolean,
) {
  const copy = el("button", {
    cls: "prood-btn-secondary prood-btn-compact",
    disabled: fieldsLocked,
    attrs: { "data-task-pane-copy": true },
    text: t("taskPane.copy"),
    on: { click: () => void placements.handleCopy() },
  });
  const remove = el("button", {
    cls: "prood-btn-danger prood-btn-compact",
    disabled: fieldsLocked,
    attrs: { "data-task-pane-delete": true },
    text: t("taskPane.delete"),
  });
  remove.addEventListener("click", () => void placements.handleDelete(remove));
  return el(
    "section",
    {
      cls: "prood-task-pane-section prood-task-pane-actions-section",
      attrs: { "aria-label": t("taskPane.actions") },
    },
    el("div", { cls: "prood-task-pane-row" }, copy, remove),
    placements.renderMoveForm(),
  );
}

interface SectionCounts {
  customFields: number;
  recurring: boolean;
  githubLinks: number;
  pendingApprovals: number;
  activeChanges: number;
  pendingChange: boolean;
  attachments: number;
  dependencies: number;
  blockers: number;
}

export function getGroupSummary(task: TaskDto, counts: SectionCounts) {
  // The task may report a pending approval before its section finishes loading.
  const approvals = Math.max(counts.pendingApprovals, task.approvalStatus === "pending" ? 1 : 0);
  return {
    fields:
      counts.customFields +
      (counts.recurring ? 1 : 0) +
      counts.githubLinks +
      (task.startOn ? 1 : 0) +
      (task.sectionId ? 1 : 0) +
      (task.estimateHours != null ? 1 : 0) +
      (task.actualHours != null ? 1 : 0) +
      (task.cycleId ? 1 : 0) +
      (task.taskKind === "milestone" ? 1 : 0) +
      (task.progress > 0 ? 1 : 0) +
      (task.completedAt ? 1 : 0),
    related: counts.attachments + counts.dependencies,
    requests: approvals + counts.activeChanges,
    // Approved changes still count, but only a pending decision needs an alert.
    pending: approvals > 0 || counts.pendingChange,
    blockers: counts.blockers,
  };
}

export function renderGroupBadges(
  root: HTMLElement,
  t: ExtraGroups["t"],
  summary: ReturnType<typeof getGroupSummary>,
) {
  const apply = (key: GroupKey, count: number) => {
    const group = root.querySelector<HTMLDetailsElement>(
      `[data-pane-group="${key}"]`,
    );
    if (group) {
      if (key === "requests" && count > 0 && group.dataset.hasItems !== "true") {
        group.open = true;
      }
      group.dataset.hasItems = count > 0 ? "true" : "false";
    }
    const badge = root.querySelector<HTMLElement>(
      `[data-pane-group-badge="${key}"]`,
    );
    if (badge) {
      badge.textContent = String(count);
      badge.hidden = count === 0;
    }
  };
  apply("fields", summary.fields);
  apply("related", summary.related);
  apply("requests", summary.requests);
  const blockerBadge = root.querySelector<HTMLElement>("[data-task-pane-blockers]");
  if (blockerBadge) {
    blockerBadge.hidden = summary.blockers === 0;
    blockerBadge.textContent = t("taskPane.blockersCount", { count: summary.blockers });
  }
}
