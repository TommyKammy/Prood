import { sql, type RawBuilder, type SqlBool } from "kysely";
import {
  getDueBucketDateBounds,
  getTaskDueWeekBounds,
  type ProjectId,
  type ResolvedTaskFilter,
} from "@prood/domain";
import type { DbDriverKind } from "@prood/contracts";

/**
 * Maximum descendant traversal depth resolved by the recursive scope CTE.
 * Kept deeper than the application's write-path parent cap so read-side
 * filters remain a superset for all values the write path can create.
 */
export const MAX_PARENT_HOPS = 64;

/** Table alias used by every generated task-filter SQL fragment. */
export const TASK_FILTER_TASK_ALIAS = "tasks";

/** Table alias used by every generated task-filter SQL fragment. */
export const TASK_FILTER_STATUS_ALIAS = "project_statuses";

function bindList(values: readonly string[]): RawBuilder<unknown> {
  return sql`(${sql.join(
    values.map((value) => sql`${value}`),
    sql`, `,
  )})`;
}

function joinOr(parts: readonly RawBuilder<unknown>[]): RawBuilder<unknown> {
  return sql`(${sql.join(parts, sql` OR `)})`;
}

function dueBucketConditions(
  filter: ResolvedTaskFilter,
): RawBuilder<unknown>[] {
  const { today, next7DaysEnd } = getDueBucketDateBounds(filter.asOfDate);
  const conditions: RawBuilder<unknown>[] = [];
  for (const bucket of filter.dueBuckets) {
    switch (bucket) {
      case "overdue":
        conditions.push(
          sql`(${sql.ref(
            `${TASK_FILTER_TASK_ALIAS}.due_on`,
          )} IS NOT NULL AND ${sql.ref(
            `${TASK_FILTER_TASK_ALIAS}.due_on`,
          )} < ${today})`,
        );
        break;
      case "today":
        conditions.push(
          sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.due_on`)} = ${today}`,
        );
        break;
      case "this_week":
      case "next_week": {
        const { start, end } = getTaskDueWeekBounds(filter.asOfDate, bucket);
        conditions.push(
          sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.due_on`)} BETWEEN ${start} AND ${end}`,
        );
        break;
      }
      case "next_7_days":
        conditions.push(
          sql`(${sql.ref(
            `${TASK_FILTER_TASK_ALIAS}.due_on`,
          )} > ${today} AND ${sql.ref(
            `${TASK_FILTER_TASK_ALIAS}.due_on`,
          )} <= ${next7DaysEnd})`,
        );
        break;
      case "later":
        conditions.push(
          sql`${sql.ref(
            `${TASK_FILTER_TASK_ALIAS}.due_on`,
          )} > ${next7DaysEnd}`,
        );
        break;
      case "none":
        conditions.push(
          sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.due_on`)} IS NULL`,
        );
        break;
    }
  }
  return conditions;
}

/**
 * Builds the driver-independent WHERE fragment shared by the task list and the
 * dashboard aggregate. It always enforces `tasks.deleted_at IS NULL`, resolves
 * completion through the joined `project_statuses` row, and combines each
 * requested dimension with OR semantics.
 *
 * Callers must LEFT JOIN `project_statuses` on `project_statuses.id =
 * tasks.status_id` (or the equivalent aliased join) when `completion` is not
 * `"all"`.
 */
export function buildTaskFilterCondition(
  filter: ResolvedTaskFilter,
  driver?: DbDriverKind,
  sectionColumn = `${TASK_FILTER_TASK_ALIAS}.section_id`,
): RawBuilder<SqlBool> {
  const conditions: RawBuilder<unknown>[] = [
    sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.deleted_at`)} IS NULL`,
  ];

  if (!filter.includeSubtasks) {
    conditions.push(
      sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.parent_task_id`)} IS NULL`,
    );
  }

  if (filter.completion === "completed") {
    conditions.push(
      sql`(${sql.ref(
        `${TASK_FILTER_TASK_ALIAS}.completed_at`,
      )} IS NOT NULL OR ${sql.ref(
        `${TASK_FILTER_STATUS_ALIAS}.category`,
      )} = 'done')`,
    );
  } else if (filter.completion === "incomplete") {
    conditions.push(
      sql`(${sql.ref(
        `${TASK_FILTER_TASK_ALIAS}.completed_at`,
      )} IS NULL AND (${sql.ref(
        `${TASK_FILTER_STATUS_ALIAS}.category`,
      )} IS NULL OR ${sql.ref(
        `${TASK_FILTER_STATUS_ALIAS}.category`,
      )} != 'done'))`,
    );
  }

  if (filter.status !== null) {
    const statusParts: RawBuilder<unknown>[] = [];
    if (filter.status.statusIds.length > 0) {
      statusParts.push(
        sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.status_id`)} IN ${bindList(
          filter.status.statusIds,
        )}`,
      );
    }
    if (filter.status.includeNoStatus) {
      statusParts.push(
        sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.status_id`)} IS NULL`,
      );
    }
    if (statusParts.length > 0) {
      conditions.push(joinOr(statusParts));
    }
  }

  if (filter.section !== null) {
    const sectionParts: RawBuilder<unknown>[] = [];
    if (filter.section.sectionIds.length > 0) {
      sectionParts.push(
        sql`${sql.ref(sectionColumn)} IN ${bindList(
          filter.section.sectionIds,
        )}`,
      );
    }
    if (filter.section.includeNoSection) {
      sectionParts.push(
        sql`${sql.ref(sectionColumn)} IS NULL`,
      );
    }
    if (sectionParts.length > 0) {
      conditions.push(joinOr(sectionParts));
    }
  }

  if (filter.assignee !== null) {
    const assigneeParts: RawBuilder<unknown>[] = [];
    if (filter.assignee.assigneeIds.length > 0) {
      assigneeParts.push(
        sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.assignee_id`)} IN ${bindList(
          filter.assignee.assigneeIds,
        )}`,
      );
    }
    if (filter.assignee.includeUnassigned) {
      assigneeParts.push(
        sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.assignee_id`)} IS NULL`,
      );
    }
    if (assigneeParts.length > 0) {
      conditions.push(joinOr(assigneeParts));
    }
  }

  if (filter.createdBy !== null && filter.createdBy.userIds.length > 0) {
    conditions.push(
      sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.created_by`)} IN ${bindList(
        filter.createdBy.userIds,
      )}`,
    );
  }

  if (filter.dueBuckets.length > 0) {
    conditions.push(joinOr(dueBucketConditions(filter)));
  }

  if (filter.taskKinds.length > 0) {
    conditions.push(
      sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.task_kind`)} IN ${bindList(
        filter.taskKinds,
      )}`,
    );
  }

  if (filter.cycle !== undefined && filter.cycle !== null) {
    const cycleParts: RawBuilder<unknown>[] = [];
    if (filter.cycle.cycleIds.length > 0) {
      cycleParts.push(
        sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.cycle_id`)} IN ${bindList(
          filter.cycle.cycleIds,
        )}`,
      );
    }
    if (filter.cycle.includeNoCycle) {
      cycleParts.push(
        sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.cycle_id`)} IS NULL`,
      );
    }
    if (cycleParts.length > 0) {
      conditions.push(joinOr(cycleParts));
    }
  }

  if (filter.triageStates && filter.triageStates.length > 0) {
    const stateRef = sql.ref(`${TASK_FILTER_TASK_ALIAS}.triage_state`);
    const snoozeRef = sql.ref(`${TASK_FILTER_TASK_ALIAS}.triage_snoozed_until`);
    const triageParts: RawBuilder<unknown>[] = [];
    const literalStates: string[] = [];
    for (const st of filter.triageStates) {
      if (st === "pending") {
        triageParts.push(
          sql`(${stateRef} = 'pending' OR (${stateRef} = 'snoozed' AND ${snoozeRef} IS NOT NULL AND ${snoozeRef} <= ${filter.asOfDate}))`,
        );
      } else if (st === "snoozed") {
        triageParts.push(
          sql`(${stateRef} = 'snoozed' AND (${snoozeRef} IS NULL OR ${snoozeRef} > ${filter.asOfDate}))`,
        );
      } else {
        literalStates.push(st);
      }
    }
    if (literalStates.length > 0) {
      triageParts.push(sql`${stateRef} IN ${bindList(literalStates)}`);
    }
    if (triageParts.length > 0) {
      conditions.push(joinOr(triageParts));
    }
  }

  if (filter.customFields && filter.customFields.length > 0) {
    const taskIdRef = sql.ref(`${TASK_FILTER_TASK_ALIAS}.id`);
    for (const clause of filter.customFields) {
      if (clause.isEmpty) {
        conditions.push(
          sql`NOT EXISTS (
            SELECT 1 FROM task_custom_field_values cfv
            WHERE cfv.task_id = ${taskIdRef}
              AND cfv.field_id = ${clause.fieldId}
              AND (
                cfv.text_value IS NOT NULL
                OR cfv.number_value IS NOT NULL
                OR cfv.date_value IS NOT NULL
                OR cfv.user_value IS NOT NULL
                OR cfv.bool_value IS NOT NULL
                OR cfv.option_id IS NOT NULL
                OR EXISTS (
                  SELECT 1 FROM task_custom_field_multi_options cfmo
                  WHERE cfmo.task_id = cfv.task_id
                    AND cfmo.field_id = cfv.field_id
                )
              )
          )`,
        );
        continue;
      }

      switch (clause.fieldType) {
        case "text":
          conditions.push(
            driver === "postgres"
              ? sql`EXISTS (
                  SELECT 1 FROM task_custom_field_values cfv
                  WHERE cfv.task_id = ${taskIdRef}
                    AND cfv.field_id = ${clause.fieldId}
                    AND cfv.text_value IS NOT NULL
                    AND md5(cfv.text_value) = md5(${clause.textValue ?? ""})
                    AND cfv.text_value = ${clause.textValue ?? ""}
                )`
              : sql`EXISTS (
                  SELECT 1 FROM task_custom_field_values cfv
                  WHERE cfv.task_id = ${taskIdRef}
                    AND cfv.field_id = ${clause.fieldId}
                    AND cfv.text_value = ${clause.textValue ?? ""}
                )`,
          );
          break;
        case "number":
          conditions.push(
            sql`EXISTS (
              SELECT 1 FROM task_custom_field_values cfv
              WHERE cfv.task_id = ${taskIdRef}
                AND cfv.field_id = ${clause.fieldId}
                AND cfv.number_value = ${clause.numberValue ?? 0}
            )`,
          );
          break;
        case "date":
          conditions.push(
            sql`EXISTS (
              SELECT 1 FROM task_custom_field_values cfv
              WHERE cfv.task_id = ${taskIdRef}
                AND cfv.field_id = ${clause.fieldId}
                AND cfv.date_value = ${clause.dateValue ?? ""}
            )`,
          );
          break;
        case "user":
          conditions.push(
            sql`EXISTS (
              SELECT 1 FROM task_custom_field_values cfv
              WHERE cfv.task_id = ${taskIdRef}
                AND cfv.field_id = ${clause.fieldId}
                AND cfv.user_value = ${clause.userValue ?? ""}
            )`,
          );
          break;
        case "boolean":
          conditions.push(
            sql`EXISTS (
              SELECT 1 FROM task_custom_field_values cfv
              WHERE cfv.task_id = ${taskIdRef}
                AND cfv.field_id = ${clause.fieldId}
                AND cfv.bool_value = ${clause.boolValue ? 1 : 0}
            )`,
          );
          break;
        case "single_select":
          conditions.push(
            sql`EXISTS (
              SELECT 1 FROM task_custom_field_values cfv
              WHERE cfv.task_id = ${taskIdRef}
                AND cfv.field_id = ${clause.fieldId}
                AND cfv.option_id = ${clause.optionId ?? ""}
            )`,
          );
          break;
        case "multi_select":
          conditions.push(
            sql`EXISTS (
              SELECT 1 FROM task_custom_field_multi_options cfmo
              WHERE cfmo.task_id = ${taskIdRef}
                AND cfmo.field_id = ${clause.fieldId}
                AND cfmo.option_id = ${clause.optionId ?? ""}
            )`,
          );
          break;
      }
    }
  }

  return sql<SqlBool>`(${sql.join(conditions, sql` AND `)})`;
}

/**
 * Builds the shared SQL boolean expression classifying whether a joined task
 * row is completed (`1`) or incomplete (`0`). Mirrors `buildTaskFilterCondition`
 * so dashboard counts and filtered task lists can never drift.
 */
export function buildTaskCompletionCaseSql(): RawBuilder<number> {
  return sql<number>`CASE WHEN ${sql.ref(
    `${TASK_FILTER_TASK_ALIAS}.completed_at`,
  )} IS NOT NULL OR ${sql.ref(
    `${TASK_FILTER_STATUS_ALIAS}.category`,
  )} = 'done' THEN 1 ELSE 0 END`;
}

/**
 * Builds the shared SQL CASE expression classifying `tasks.due_on` into one of
 * the five `15a` due-date buckets for `asOfDate`.
 */
export function buildTaskDueBucketCaseSql(
  asOfDate: string,
): RawBuilder<string> {
  const { today, next7DaysEnd } = getDueBucketDateBounds(asOfDate);
  const dueCol = sql.ref(`${TASK_FILTER_TASK_ALIAS}.due_on`);
  return sql<string>`CASE
    WHEN ${dueCol} IS NULL THEN 'none'
    WHEN ${dueCol} < ${today} THEN 'overdue'
    WHEN ${dueCol} = ${today} THEN 'today'
    WHEN ${dueCol} <= ${next7DaysEnd} THEN 'next_7_days'
    ELSE 'later'
  END`;
}

/**
 * Builds the project-scope predicate for a task list.
 *
 * - Without subtasks: direct, top-level, non-deleted tasks only.
 * - With subtasks: direct tasks plus descendants that inherit the project
 *   (`project_id IS NULL`) or explicitly belong to it, stopping at children
 *   owned by another project, cycles, deleted rows, and `MAX_PARENT_HOPS`.
 *   This mirrors `collectProjectTasksInTx` exactly.
 */
export function buildProjectTaskScopeCondition(
  projectId: ProjectId | readonly ProjectId[],
  includeSubtasks: boolean,
  driver: DbDriverKind,
): RawBuilder<SqlBool> {
  const projectIds = Array.isArray(projectId) ? projectId : [projectId];
  if (projectIds.length === 0) {
    return sql<SqlBool>`1 = 0`;
  }
  const projectPredicate =
    projectIds.length === 1
      ? sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.project_id`)} = ${projectIds[0]}`
      : sql`${sql.ref(`${TASK_FILTER_TASK_ALIAS}.project_id`)} IN (${sql.join(projectIds)})`;
  if (!includeSubtasks) {
    return sql<SqlBool>`(${projectPredicate} AND ${sql.ref(
      `${TASK_FILTER_TASK_ALIAS}.parent_task_id`,
    )} IS NULL)`;
  }

  const basePredicate =
    projectIds.length === 1
      ? sql`base.project_id = ${projectIds[0]}`
      : sql`base.project_id IN (${sql.join(projectIds)})`;

  const cycleGuard =
    driver === "postgres"
      ? sql`strpos(scope.path, '|' || child.id || '|') = 0`
      : sql`instr(scope.path, '|' || child.id || '|') = 0`;

  return sql<SqlBool>`(${sql.ref(
    `${TASK_FILTER_TASK_ALIAS}.id`,
  )} IN (
    WITH RECURSIVE project_scope(id, depth, path) AS (
      SELECT base.id, 0, '|' || base.id || '|'
      FROM tasks base
      WHERE ${basePredicate}
        AND base.deleted_at IS NULL
      UNION ALL
      SELECT child.id, scope.depth + 1, scope.path || child.id || '|'
      FROM tasks child
      INNER JOIN project_scope scope ON child.parent_task_id = scope.id
      WHERE scope.depth < ${MAX_PARENT_HOPS}
        AND child.deleted_at IS NULL
        AND child.project_id IS NULL
        AND ${cycleGuard}
    )
    SELECT id FROM project_scope
  ))`;
}
