import {
  authorize,
  planAccess,
  type AttributeType,
  type CompiledPolicy,
  type PlanCondition,
  type PrincipalSnapshot,
  type QueryPlan,
  type Rule,
  type RuleMatchProvider,
  type Scalar,
} from "@accesskit-js/core";
import {
  attributesOf,
  checkMapping,
  checkRls,
  pageOf,
  whereOf,
  withAuthzContext,
  type PlanMapping,
  type Unsupported,
} from "@accesskit-js/plan-kysely";
import { sql, type Kysely, type RawBuilder, type SqlBool } from "kysely";

export {
  authorize,
  attributesOf,
  checkMapping,
  checkRls,
  pageOf,
  whereOf,
  withAuthzContext,
  type PlanMapping,
  type Rule,
  type RuleMatchProvider,
  type Unsupported,
};

export interface SqliteAttributeMapping {
  readonly column: string;
  readonly type: AttributeType;
}

export interface SqlitePlanMapping {
  readonly tenantColumn: string;
  readonly idColumn: string;
  readonly attributes: Readonly<Record<string, SqliteAttributeMapping>>;
}

const COLUMN_NAME_REGEX = /^[a-z_][a-z0-9_]{0,62}$/;
const MAX_SCALAR_BYTES = 2048;
const MIN_SAFE_INT = Number.MIN_SAFE_INTEGER;
const MAX_SAFE_INT = Number.MAX_SAFE_INTEGER;

const isWellFormedUnicode = (s: string): boolean => !/\p{Cs}/u.test(s);

function bindSqliteValue(v: unknown, type: AttributeType): Scalar | number | undefined {
  if (type === "string") {
    return typeof v === "string" && isWellFormedUnicode(v) ? v : undefined;
  }
  if (type === "boolean") {
    return typeof v === "boolean" ? (v ? 1 : 0) : undefined;
  }
  if (type === "integer") {
    return Number.isSafeInteger(v) ? (v as number) : undefined;
  }
  return undefined;
}

/**
 * Generates an AccessKit `QueryPlan` for a compiled Prood resource policy (`read`/`list`).
 */
export function buildProodAccessQueryPlan(
  compiled: CompiledPolicy,
  principal: PrincipalSnapshot,
  action = "read",
  subjectType = "task",
): QueryPlan {
  return planAccess(
    compiled,
    principal,
    subjectType,
    action,
    principal.accessEpoch,
  );
}

/**
 * Turns a `QueryPlan` from `@accesskit-js/core` into a bound-parameter Kysely `RawBuilder<SqlBool>`
 * matching SQLite reference adapter semantics (`COLLATE BINARY`, validity checks, safe negation).
 */
export function sqliteWhereOf(
  plan: QueryPlan,
  mapping: SqlitePlanMapping,
): { readonly status: "ok"; readonly where: RawBuilder<SqlBool> } | Unsupported {
  if (plan.status !== "ok") {
    return { status: "unsupported", reason: `plan_${plan.reasonCode}` };
  }
  const allCols = [
    mapping.tenantColumn,
    mapping.idColumn,
    ...Object.values(mapping.attributes).map((a) => a.column),
  ];
  if (!allCols.every((c) => COLUMN_NAME_REGEX.test(c))) {
    return { status: "unsupported", reason: "column_name" };
  }
  if (typeof plan.tenantId !== "string" || !isWellFormedUnicode(plan.tenantId)) {
    return { status: "unsupported", reason: "tenant" };
  }

  const parts: RawBuilder<SqlBool>[] = [];
  const tenantRef = sql.ref(mapping.tenantColumn);
  const idRef = sql.ref(mapping.idColumn);
  parts.push(sql<SqlBool>`${tenantRef} = ${plan.tenantId}`);
  parts.push(
    sql<SqlBool>`(typeof(${idRef}) = 'text' AND instr(CAST(${idRef} AS BLOB), x'00') = 0 AND length(${idRef}) BETWEEN 1 AND 256 AND ${idRef} NOT GLOB '*[^!-~]*')`,
  );

  const columns = new Map<string, SqliteAttributeMapping>();
  for (const { name, type } of plan.attributes) {
    const mapped = Object.hasOwn(mapping.attributes, name)
      ? mapping.attributes[name]
      : undefined;
    if (!mapped) continue;
    if (mapped.type !== type) {
      return { status: "unsupported", reason: "attribute_type" };
    }
    columns.set(name, mapped);
    const colRef = sql.ref(mapped.column);
    if (type === "integer") {
      parts.push(
        sql<SqlBool>`(${colRef} IS NULL OR (typeof(${colRef}) = 'integer' AND ${colRef} BETWEEN ${MIN_SAFE_INT} AND ${MAX_SAFE_INT}))`,
      );
    } else if (type === "string") {
      parts.push(
        sql<SqlBool>`(${colRef} IS NULL OR (typeof(${colRef}) = 'text' AND instr(CAST(${colRef} AS BLOB), x'00') = 0 AND length(CAST(${colRef} AS BLOB)) <= ${MAX_SCALAR_BYTES}))`,
      );
    } else if (type === "boolean") {
      parts.push(
        sql<SqlBool>`(${colRef} IS NULL OR (typeof(${colRef}) = 'integer' AND ${colRef} IN (0, 1)))`,
      );
    }
  }

  for (const reqAttr of plan.requiredAttributes) {
    const m = columns.get(reqAttr);
    if (!m) {
      return { status: "ok", where: sql<SqlBool>`0 = 1` };
    }
    parts.push(sql<SqlBool>`${sql.ref(m.column)} IS NOT NULL`);
  }

  const compileGroups = (
    gs: readonly (readonly PlanCondition[])[],
  ): RawBuilder<SqlBool>[] | undefined => {
    const out: RawBuilder<SqlBool>[] = [];
    for (const g of gs) {
      const conds: RawBuilder<SqlBool>[] = [];
      for (const cond of g) {
        const m = columns.get(cond.field);
        if (!m) return undefined;
        const rawVals =
          cond.op === "eq"
            ? [cond.value]
            : cond.op === "in"
              ? cond.values
              : undefined;
        if (!rawVals || rawVals.length === 0) return undefined;
        const bound: Array<Scalar | number> = [];
        for (const v of rawVals) {
          const b = bindSqliteValue(v, m.type);
          if (b === undefined) return undefined;
          bound.push(b);
        }
        const colRef = sql.ref(m.column);
        const lhs =
          m.type === "string" ? sql`${colRef} COLLATE BINARY` : colRef;
        if (bound.length === 1 && cond.op === "eq") {
          conds.push(sql<SqlBool>`${lhs} = ${bound[0]}`);
        } else {
          conds.push(sql<SqlBool>`${lhs} IN (${sql.join(bound)})`);
        }
      }
      out.push(
        conds.length === 0
          ? sql<SqlBool>`1 = 1`
          : sql<SqlBool>`(${sql.join(conds, sql` AND `)})`,
      );
    }
    return out;
  };

  const grants = compileGroups(plan.anyGrant);
  if (!grants || grants.length === 0) {
    return { status: "unsupported", reason: "grant_condition" };
  }
  parts.push(sql<SqlBool>`(${sql.join(grants, sql` OR `)})`);

  const denies = compileGroups(plan.noDeny);
  if (!denies) {
    return { status: "unsupported", reason: "deny_condition" };
  }
  if (denies.length > 0) {
    parts.push(sql<SqlBool>`NOT (${sql.join(denies, sql` OR `)})`);
  }

  return {
    status: "ok",
    where: sql<SqlBool>`(${sql.join(parts, sql` AND `)})`,
  };
}

/**
 * Executes a validated Kysely SQL QueryPlan check over a named table/view returning matching IDs.
 */
export async function executeAccessKitIdPlanQuery(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: Kysely<any>,
  viewName: string,
  whereClause: RawBuilder<SqlBool>,
): Promise<string[]> {
  const result = await sql<{ id: string }>`
    SELECT id FROM ${sql.table(viewName)} WHERE ${whereClause} ORDER BY id
  `.execute(db);
  return result.rows.map((row) => row.id);
}

/**
 * Runs a SQL statement (used cleanly by contract tests verifying views and PostgreSQL RLS context).
 */
export async function executeRawSql(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: Kysely<any>,
  statement: string,
): Promise<void> {
  await sql.raw(statement).execute(db);
}

/**
 * Checks transaction-local `current_setting` and verifies post-TX reset on PostgreSQL.
 */
export async function readCurrentSettingInDb(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  db: Kysely<any>,
  settingName: string,
): Promise<string | null> {
  const res = await sql<{ val: string | null }>`
    SELECT nullif(current_setting(${settingName}, true), '') AS val
  `.execute(db);
  return res.rows[0]?.val ?? null;
}
