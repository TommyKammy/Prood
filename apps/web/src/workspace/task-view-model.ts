import { sourceGroup } from "../source-filters.js";
import { businessNow } from "../business-clock.js";
import { japanDate } from "@prood/domain";
import { isTaskCompleted, getDueBucketDateBounds, isValidIsoDate } from "@prood/domain";
import type {
  CustomFieldDefinitionDto,
  ProjectDto,
  ProjectMemberDto,
  ProjectSectionDto,
  ProjectViewLayoutDto,
  TaskDto,
} from "@prood/contracts";
import type {
  CustomFieldId,
  ProjectViewColumnId,
  ProjectViewGroupBy,
  ProjectViewSortBy,
  ProjectViewSortDir,
  ProjectViewSubGroupBy,
  SectionId,
  StatusId,
  TaskPublicId,
} from "@prood/domain";
import type { I18nInstance } from "../i18n/messages.js";

export const DEFAULT_LIST_DATA_COLUMNS = [
  "section",
  "status",
  "assignee",
  "startOn",
  "dueOn",
  "progress",
] as const;

export type ListDataColumnId = (typeof DEFAULT_LIST_DATA_COLUMNS)[number];

const LIST_DATA_COLUMN_SET = new Set<string>(DEFAULT_LIST_DATA_COLUMNS);

export interface NormalizedViewLayout {
  groupBy: ProjectViewGroupBy;
  groupByFieldId?: CustomFieldId | null;
  boardCardFields?: CustomFieldId[];
  subGroupBy: ProjectViewSubGroupBy;
  subGroupByFieldId?: CustomFieldId | null;
  sortBy: ProjectViewSortBy;
  sortDir: ProjectViewSortDir;
  hiddenColumns: ProjectViewColumnId[];
  columnOrder: ProjectViewColumnId[];
  subtasksExpanded: boolean;
  showEmptyGroups: boolean;
}

export interface TaskViewGroup {
  key: string;
  sectionId: SectionId | null;
  statusId: StatusId | null;
  section: ProjectSectionDto | null;
  label: string;
  tasks: TaskDto[];
  optionColor?: string | null;
}

export function normalizeViewLayout(
  layout?: ProjectViewLayoutDto,
  defaultGroupBy: ProjectViewGroupBy = "section",
): NormalizedViewLayout {
  return {
    groupBy: layout?.groupBy ?? defaultGroupBy,
    ...(layout?.groupByFieldId !== undefined
      ? { groupByFieldId: layout.groupByFieldId }
      : {}),
    ...(layout?.boardCardFields
      ? { boardCardFields: [...layout.boardCardFields] }
      : {}),
    subGroupBy: layout?.subGroupBy ?? "none",
    ...(layout?.subGroupByFieldId !== undefined && { subGroupByFieldId: layout.subGroupByFieldId }),
    sortBy: layout?.sortBy ?? "manual",
    sortDir: layout?.sortDir ?? "asc",
    hiddenColumns: layout?.hiddenColumns ? [...layout.hiddenColumns] : [],
    columnOrder: layout?.columnOrder ? [...layout.columnOrder] : [],
    subtasksExpanded: layout?.subtasksExpanded !== false,
    showEmptyGroups: layout?.showEmptyGroups !== false,
  };
}

/**
 * Resolves the display order of configurable List data columns from `columnOrder`,
 * appending any default columns not yet present cleanly.
 */
export function resolveOrderedListColumns(
  columnOrder?: readonly ProjectViewColumnId[],
  visibility?: Readonly<Partial<Record<ListDataColumnId, boolean>>>,
): ListDataColumnId[] {
  const ordered: ListDataColumnId[] = [];
  const seen = new Set<string>();
  for (const entry of columnOrder ?? []) {
    if (LIST_DATA_COLUMN_SET.has(entry) && !seen.has(entry)) {
      seen.add(entry);
      ordered.push(entry as ListDataColumnId);
    }
  }
  for (const col of DEFAULT_LIST_DATA_COLUMNS) {
    if (!seen.has(col)) {
      seen.add(col);
      ordered.push(col);
    }
  }
  if (!visibility) {
    return ordered;
  }
  return ordered.filter((col) => visibility[col] !== false);
}

function compareManual(a: TaskDto, b: TaskDto): number {
  if (a.sortOrder !== b.sortOrder) {
    return a.sortOrder < b.sortOrder ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function compareNullableStrings(
  a: string | null,
  b: string | null,
  dir: ProjectViewSortDir,
): number {
  if (a === b) return 0;
  if (a === null || a === "") return 1;
  if (b === null || b === "") return -1;
  const cmp = a.localeCompare(b);
  return dir === "desc" ? -cmp : cmp;
}

export function sortTasksForView(
  tasks: readonly TaskDto[],
  project: ProjectDto,
  sortBy: ProjectViewSortBy,
  sortDir: ProjectViewSortDir,
): TaskDto[] {
  if (sortBy === "manual") {
    return [...tasks].sort(compareManual);
  }
  const statusPos = new Map(project.statuses.map((s) => [s.id, s.position]));
  return [...tasks].sort((a, b) => {
    let cmp = 0;
    if (sortBy === "due") {
      cmp = compareNullableStrings(a.dueOn, b.dueOn, sortDir);
    } else if (sortBy === "start") {
      cmp = compareNullableStrings(a.startOn, b.startOn, sortDir);
    } else if (sortBy === "assignee") {
      const aName = a.assigneeDisplayName ?? a.assigneeId ?? null;
      const bName = b.assigneeDisplayName ?? b.assigneeId ?? null;
      cmp = compareNullableStrings(aName, bName, sortDir);
    } else if (sortBy === "status") {
      const aPos = a.statusId !== null ? (statusPos.get(a.statusId) ?? 9999) : 9999;
      const bPos = b.statusId !== null ? (statusPos.get(b.statusId) ?? 9999) : 9999;
      cmp = aPos - bPos;
      if (sortDir === "desc") cmp = -cmp;
    } else if (sortBy === "progress") {
      cmp = a.progress - b.progress;
      if (sortDir === "desc") cmp = -cmp;
    } else if (sortBy === "title") {
      cmp = a.title.localeCompare(b.title);
      if (sortDir === "desc") cmp = -cmp;
    } else if (sortBy === "createdAt") {
      cmp = compareNullableStrings(a.createdAt, b.createdAt, sortDir);
    } else if (sortBy === "updatedAt") {
      cmp = compareNullableStrings(a.updatedAt, b.updatedAt, sortDir);
    } else if (sortBy === "completedAt") {
      cmp = compareNullableStrings(a.completedAt, b.completedAt, sortDir);
    }
    return cmp !== 0 ? cmp : compareManual(a, b);
  });
}

function classifyDueBucket(
  dueOn: string | null,
  todayIso: string,
  weekEndIso: string,
): "overdue" | "today" | "next_7_days" | "later" | "none" {
  if (!dueOn) return "none";
  if (dueOn < todayIso) return "overdue";
  if (dueOn === todayIso) return "today";
  if (dueOn <= weekEndIso) return "next_7_days";
  return "later";
}

export function resolveWorkspaceTodayIso(timezone?: string | null): string {
  const now = businessNow();
  if (timezone && timezone.trim() !== "") {
    try {
      const formatted = new Intl.DateTimeFormat("en-CA", {
        timeZone: timezone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(now);
      if (/^\d{4}-\d{2}-\d{2}$/.test(formatted)) {
        return formatted;
      }
    } catch {
      // Fall back to JST YYYY-MM-DD if an unknown timezone string is supplied.
    }
  }
  return japanDate(now);
}

interface GroupFields {
  customFields?: readonly CustomFieldDefinitionDto[];
  members?: readonly ProjectMemberDto[];
}

/** Group list and board tasks while preserving manual order. */
export function groupTasksForView(
  tasks: readonly TaskDto[],
  project: ProjectDto,
  sections: readonly ProjectSectionDto[],
  layout: NormalizedViewLayout,
  i18n: I18nInstance,
  asOfDate?: string,
  workspaceTimezone?: string | null,
  unsectionedGroup?: ProjectSectionDto,
  extra?: GroupFields,
): TaskViewGroup[] {
  const { t } = i18n;
  const sorted = sortTasksForView(tasks, project, layout.sortBy, layout.sortDir);

  if (layout.groupBy === "custom_field" && layout.groupByFieldId) {
    const def = (extra?.customFields ?? []).find(
      (f) => f.deletedAt === null && f.id === layout.groupByFieldId,
    );
    if (
      def &&
      (def.fieldType === "single_select" ||
        def.fieldType === "multi_select" ||
        def.fieldType === "boolean" ||
        def.fieldType === "user")
    ) {
      const unsetLabel = t("board.cf.unset");
      if (def.fieldType === "single_select") {
        const activeOpts = def.options.filter((o) => !o.archived);
        const optIds = new Set(activeOpts.map((o) => o.id));
        const groups: TaskViewGroup[] = activeOpts.map((o) => ({
          key: `cf:${o.id}`,
          sectionId: null,
          statusId: null,
          section: null,
          label: o.label,
          optionColor: o.color ?? null,
          tasks: sorted.filter((task) => task.customFields?.[def.id] === o.id),
        }));
        groups.push({
          key: "cf:__unset__",
          sectionId: null,
          statusId: null,
          section: null,
          label: unsetLabel,
          tasks: sorted.filter((task) => {
            const v = task.customFields?.[def.id];
            return typeof v !== "string" || !optIds.has(v as never);
          }),
        });
        return layout.showEmptyGroups ? groups : groups.filter((g) => g.tasks.length > 0 || g.key === "cf:__unset__");
      }
      if (def.fieldType === "multi_select") {
        const activeOpts = def.options.filter((o) => !o.archived);
        const optIds = new Set(activeOpts.map((o) => o.id));
        const groups: TaskViewGroup[] = activeOpts.map((o) => ({
          key: `cf:${o.id}`,
          sectionId: null,
          statusId: null,
          section: null,
          label: o.label,
          optionColor: o.color ?? null,
          tasks: sorted.filter((task) => {
            const v = task.customFields?.[def.id];
            return Array.isArray(v) && v.includes(o.id);
          }),
        }));
        groups.push({
          key: "cf:__unset__",
          sectionId: null,
          statusId: null,
          section: null,
          label: unsetLabel,
          tasks: sorted.filter((task) => {
            const v = task.customFields?.[def.id];
            return !Array.isArray(v) || !v.some((id) => optIds.has(id as never));
          }),
        });
        return layout.showEmptyGroups ? groups : groups.filter((g) => g.tasks.length > 0 || g.key === "cf:__unset__");
      }
      if (def.fieldType === "boolean") {
        const groups: TaskViewGroup[] = [
          {
            key: "cf:true",
            sectionId: null,
            statusId: null,
            section: null,
            label: t("board.cf.boolTrue"),
            tasks: sorted.filter((task) => task.customFields?.[def.id] === true),
          },
          {
            key: "cf:false",
            sectionId: null,
            statusId: null,
            section: null,
            label: t("board.cf.boolFalse"),
            tasks: sorted.filter((task) => task.customFields?.[def.id] === false),
          },
          {
            key: "cf:__unset__",
            sectionId: null,
            statusId: null,
            section: null,
            label: unsetLabel,
            tasks: sorted.filter((task) => typeof task.customFields?.[def.id] !== "boolean"),
          },
        ];
        return layout.showEmptyGroups ? groups : groups.filter((g) => g.tasks.length > 0 || g.key === "cf:__unset__");
      }
      // user field
      const memberName = new Map(
        (extra?.members ?? []).map((m) => [m.userId, m.displayName]),
      );
      const userIds = Array.from(
        new Set(
          sorted
            .map((task) => task.customFields?.[def.id])
            .filter((v): v is string => typeof v === "string" && v.length > 0),
        ),
      );
      const groups: TaskViewGroup[] = userIds.map((uid) => ({
        key: `cf:${uid}`,
        sectionId: null,
        statusId: null,
        section: null,
        label: memberName.get(uid as never) ?? uid,
        tasks: sorted.filter((task) => task.customFields?.[def.id] === uid),
      }));
      groups.push({
        key: "cf:__unset__",
        sectionId: null,
        statusId: null,
        section: null,
        label: unsetLabel,
        tasks: sorted.filter((task) => {
          const v = task.customFields?.[def.id];
          return typeof v !== "string" || v.length === 0;
        }),
      });
      return groups;
    }
  }

  if (layout.groupBy === "section") {
    const orderedSections = [...sections].sort((a, b) =>
      a.sortOrder !== b.sortOrder
        ? a.sortOrder < b.sortOrder
          ? -1
          : 1
        : a.id.localeCompare(b.id),
    );
    const knownSectionIds = new Set<string>(orderedSections.map((s) => s.id));
    const groups: TaskViewGroup[] = orderedSections.map((sec) => ({
      key: sec.id,
      sectionId: sec.id,
      statusId: null,
      section: sec,
      label: sec.name,
      tasks: sorted.filter((task) => task.sectionId === sec.id),
    }));
    const unsectioned = sorted.filter(
      (task) => task.sectionId === null || !knownSectionIds.has(task.sectionId),
    );
    if (
      unsectioned.length > 0 ||
      orderedSections.length === 0 ||
      layout.showEmptyGroups
    ) {
      const next = unsectionedGroup?.version
        ? orderedSections.findIndex(section => section.sortOrder > unsectionedGroup.sortOrder ||
            (section.sortOrder === unsectionedGroup.sortOrder && section.id > unsectionedGroup.id))
        : -1;
      groups.splice(next < 0 ? groups.length : next, 0, {
        key: "none",
        sectionId: null,
        statusId: null,
        section: null,
        label: unsectionedGroup?.name || t("sections.noSection"),
        tasks: unsectioned,
      });
    }
    return layout.showEmptyGroups || groups.length === 0
      ? groups
      : groups.filter((g) => g.tasks.length > 0);
  }

  if (layout.groupBy === "status") {
    const knownStatusIds = new Set<string>(project.statuses.map((s) => s.id));
    const orderedStatuses = [...project.statuses].sort(
      (a, b) => a.position - b.position,
    );
    const groups: TaskViewGroup[] = orderedStatuses.map((status) => ({
      key: status.id,
      sectionId: null,
      statusId: status.id,
      section: null,
      label: status.name,
      tasks: sorted.filter((task) => task.statusId === status.id),
    }));
    const orphaned = sorted.filter(
      (task) => task.statusId === null || !knownStatusIds.has(task.statusId),
    );
    if (orphaned.length > 0) {
      groups.push({
        key: "none",
        sectionId: null,
        statusId: null,
        section: null,
        label: t("board.column.noStatus"),
        tasks: orphaned,
      });
    }
    return layout.showEmptyGroups
      ? groups
      : groups.filter((g) => g.tasks.length > 0);
  }

  // An unavailable custom field must never silently turn into due-date groups.
  return groupDisplayItems(
    sorted, layout.groupBy === "custom_field" ? "none" : layout.groupBy, project.name,
    i18n, layout.showEmptyGroups, asOfDate && isValidIsoDate(asOfDate) ? asOfDate : resolveWorkspaceTodayIso(workspaceTimezone),
    isTaskCompleted,
  ).map(group => ({ ...group, sectionId: null, statusId: null, section: null }));
}

export type DisplayAxis = "sourceApp" | "sourceType" | "sourcePurpose" | "assignee" | "due" | "completion" | "none";

// Linked cards expose only shared metadata. Bucket them together with native
// cards so a linked-only column survives the hide-empty filter.
export function groupDisplayItems<T extends Pick<TaskDto, "assigneeId" | "assigneeDisplayName" | "dueOn">>(
  items: readonly T[], axis: DisplayAxis, name: string, { t }: I18nInstance,
  showEmpty: boolean, today: string, completed: (task: T) => boolean,
): Array<{ key: string; label: string; tasks: T[] }> {
  if (axis === "none") return [{ key: "all", label: name, tasks: [...items] }];
  const groups = new Map<string, { key: string; label: string; tasks: T[] }>();
  function bucket(key: string, label: string) {
    let entry = groups.get(key);
    if (!entry) {
      entry = { key, label, tasks: [] };
      groups.set(key, entry);
    }
    return entry;
  }
  if (axis.startsWith("source")) {
    for (const item of items) {
      const group = sourceGroup(item, axis, t("origin.human"));
      bucket(group.key, group.label).tasks.push(item);
    }
    return [...groups.values()].sort((a, b) => a.label.localeCompare(b.label));
  }
  if (axis === "assignee") {
    for (const item of items) {
      bucket(item.assigneeId ?? "unassigned", item.assigneeId
        ? item.assigneeDisplayName || item.assigneeId : t("taskPane.unassigned")).tasks.push(item);
    }
    return [...groups.values()].sort((a, b) => {
      if (a.key === "unassigned") return 1;
      if (b.key === "unassigned") return -1;
      return a.label.localeCompare(b.label) || a.key.localeCompare(b.key);
    });
  }
  if (axis === "completion") {
    const open = bucket("incomplete", t("filter.completionIncomplete"));
    const done = bucket("completed", t("filter.completionCompleted"));
    for (const item of items) (completed(item) ? done : open).tasks.push(item);
  } else {
    for (const key of ["overdue", "today", "next_7_days", "later", "none"] as const) {
      bucket(key, t(`filter.due.${key}`));
    }
    const { next7DaysEnd: end } = getDueBucketDateBounds(today);
    for (const item of items) groups.get(classifyDueBucket(item.dueOn, today, end))!.tasks.push(item);
  }
  return [...groups.values()].filter(group => showEmpty || group.tasks.length > 0);
}

/**
 * Partitions a single group's tasks into secondary sub-groups for List and Board
 * (status, assignee, due, completion or custom field), returning `null` when sub-grouping is disabled
 * or matches the primary axis.
 */
export function subGroupTasksForView(
  tasks: readonly TaskDto[],
  project: ProjectDto,
  layout: Pick<
    NormalizedViewLayout,
    "groupBy" | "groupByFieldId" | "subGroupBy" | "subGroupByFieldId" | "sortBy" | "sortDir"
  >,
  i18n: I18nInstance,
  asOfDate?: string,
  workspaceTimezone?: string | null,
  extra?: GroupFields,
): TaskViewGroup[] | null {
  if (
    layout.subGroupBy === "none" ||
    layout.groupBy === "none" ||
    (layout.subGroupBy === layout.groupBy &&
      (layout.groupBy !== "custom_field" || layout.groupByFieldId === layout.subGroupByFieldId))
  ) {
    return null;
  }
  return groupTasksForView(
    tasks,
    project,
    [],
    {
      groupBy: layout.subGroupBy,
      groupByFieldId: layout.subGroupByFieldId ?? null,
      subGroupBy: "none",
      sortBy: layout.sortBy,
      sortDir: layout.sortDir,
      hiddenColumns: [],
      columnOrder: [],
      subtasksExpanded: true,
      showEmptyGroups: false,
    },
    i18n,
    asOfDate,
    workspaceTimezone,
    undefined,
    extra,
  ).filter(group => group.tasks.length > 0);
}

/**
 * Computes `beforeTaskId` / `afterTaskId` neighbors when dropping a task into a
 * section or list group, matching `computeBoardDropNeighbors`.
 */
export function computeListDropNeighbors(
  groupTasks: readonly TaskDto[],
  draggedTaskId: TaskPublicId,
  targetTaskId: TaskPublicId | null,
  position: "before" | "after" | "end",
): { beforeTaskId: TaskPublicId | null; afterTaskId: TaskPublicId | null } | null {
  const siblings = groupTasks.filter((task) => task.id !== draggedTaskId);
  let insertAt = siblings.length;
  if (position !== "end") {
    const targetIndex = siblings.findIndex((task) => task.id === targetTaskId);
    if (targetIndex < 0) return null;
    insertAt = position === "before" ? targetIndex : targetIndex + 1;
  }
  return {
    beforeTaskId: insertAt > 0 ? siblings[insertAt - 1]!.id : null,
    afterTaskId: insertAt < siblings.length ? siblings[insertAt]!.id : null,
  };
}

/**
 * Computes `beforeSectionId` / `afterSectionId` neighbors when moving a section
 * one slot up/left or down/right.
 */
export function computeSectionReorderNeighbors(
  sections: readonly ProjectSectionDto[],
  sectionId: SectionId,
  direction: "up" | "down",
): { beforeSectionId: SectionId | null; afterSectionId: SectionId | null; expectedBeforeVersion?: number; expectedAfterVersion?: number } | null {
  const ordered = [...sections].sort((a, b) =>
    a.sortOrder !== b.sortOrder
      ? a.sortOrder < b.sortOrder
        ? -1
        : 1
      : a.id.localeCompare(b.id),
  );
  const index = ordered.findIndex((sec) => sec.id === sectionId);
  if (index < 0) return null;
  if (direction === "up") {
    if (index === 0) return null;
    return {
      beforeSectionId: index > 1 ? ordered[index - 2]!.id : null,
      afterSectionId: ordered[index - 1]!.id,
      expectedAfterVersion: ordered[index - 1]!.version,
      ...(index > 1 ? { expectedBeforeVersion: ordered[index - 2]!.version } : {}),
    };
  }
  if (index >= ordered.length - 1) return null;
  return {
    beforeSectionId: ordered[index + 1]!.id,
    expectedBeforeVersion: ordered[index + 1]!.version,
    ...(ordered[index + 2] ? { expectedAfterVersion: ordered[index + 2]!.version } : {}),
    afterSectionId: index + 2 < ordered.length ? ordered[index + 2]!.id : null,
  };
}
