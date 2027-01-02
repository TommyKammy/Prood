import { businessEvents } from "../business-events.js";
import { dueAgeSeconds, extractSafeOperationId, type KyselyRepoContext, IN_CLAUSE_BATCH_SIZE, runQuery, toOutboxEventRecord } from "./shared.js";
import { sql } from "kysely";
import type {
  ApprovalOperationReflectionRecord,
  AutomationDeliveryStats,
  AutomationReceiptPurgeResult,
  CreatePublishedRuleRevisionInput,
  CreateScheduledJobRecordInput,
  CreateScheduledJobRunInput,
  EnqueueWorkflowDeliveryInput,
  HostPortCommandType,
  PublishedRuleRepository,
  PublishedRuleRevisionRecord,
  PublishedRuleSchemaKind,
  ScheduledJobRecord,
  ScheduledJobRepository,
  ScheduledJobRunRecord,
  ScheduledJobStats,
  TransactionRepositories,
  UpdateScheduledJobRecordInput,
  UpdateScheduledJobRecordResult,
  WorkflowCommandRepository,
  WorkflowCommandResultRecord,
  WorkflowDeliveryRecord,
  WorkflowDeliveryRepository,
} from "@prood/application";
import type {
  ProjectId,
  PublishedRuleRevisionId,
  ScheduledJobId,
  ScheduledJobKind,
  ScheduledJobRunId,
  ScheduledJobRunStatus,
  ScheduleMisfirePolicy,
  UserId,
  WorkflowDeliveryId,
  WorkspaceId,
} from "@prood/domain";
import type { ProodDatabase } from "../schema.js";

export function createAutomationRepositories(ctx: KyselyRepoContext) {
  const { executor, mapError, assertActive, driver } = ctx;
  // Keep well below SQLite's historical 999 bound-variable limit even though
  // each (event, rule) pair contributes two placeholders.
  const RETENTION_PAIR_CHUNK_SIZE = 200;
  function chunkPairs<T>(rows: readonly T[]): T[][] {
    const chunks: T[][] = [];
    for (let index = 0; index < rows.length; index += RETENTION_PAIR_CHUNK_SIZE) {
      chunks.push(rows.slice(index, index + RETENTION_PAIR_CHUNK_SIZE));
    }
    return chunks;
  }

  // Both the workspace host and the global HTTP worker share the same
  // durable budget. Never put retry metadata into the immutable envelope.
  const attemptLimit = 8;
  async function acquire(token: string, now: string, expires: string, workspace?: WorkspaceId) {
    const row = await runQuery(() => {
      let query = executor.selectFrom("automation_deliveries").selectAll()
        .where("run_id", "is", null).where("reason", "is", null)
        .where(eb => eb.or([eb("lease_expires_at", "is", null), eb("lease_expires_at", "<=", now)]))
        .orderBy(sql`COALESCE(lease_expires_at, '')`).orderBy("event_id").orderBy("rule_id").limit(1);
      if (workspace !== undefined) query = query.where("workspace_id", "=", workspace);
      if (driver === "postgres") query = query.forUpdate().skipLocked();
      return query.executeTakeFirst();
    }, mapError, assertActive);
    if (!row) return null;
    // A worker may have crashed during its last attempt without releasing.
    const exhausted = row.dispatch_attempts >= attemptLimit;
    await runQuery(() => executor.updateTable("automation_deliveries")
      .set(exhausted ? {
        reason: "dispatch_unknown:expired", lease_token: null, lease_expires_at: null, dispatch_uncertain: 1,
      } : {
        lease_token: token, lease_expires_at: expires, dispatch_attempts: row.dispatch_attempts + 1,
        dispatch_uncertain: row.lease_token !== null ? 1 : row.dispatch_uncertain,
      })
      .where("event_id", "=", row.event_id).where("rule_id", "=", row.rule_id)
      .returning("event_id").executeTakeFirstOrThrow(), mapError, assertActive);
    return exhausted ? null : JSON.parse(row.envelope_json);
  }

  const automation: TransactionRepositories["automation"] = {
    async rules(project) {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("automation_rules")
            .selectAll()
            .where("project_id", "=", project)
            .orderBy("rule_id")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => ({
        workspaceId: r.workspace_id as WorkspaceId,
        project,
        rule: r.rule_id,
        revision: r.revision,
        delegation: r.delegation_revision,
        actor: r.actor_user_id as UserId,
        enabled: !!r.enabled,
        definition: JSON.parse(r.definition_json),
        draflowWorkflowId: r.draflow_workflow_id,
        draflowRevision: r.draflow_revision,
        draflowReviewDigest: r.draflow_review_digest,
        httpGrantCheckedAt: r.http_grant_checked_at,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
      }));
    },
    async save(rule, expected) {
      const nowIso = rule.updatedAt ?? new Date().toISOString();
      const baseValues = {
        revision: rule.revision,
        delegation_revision: rule.delegation,
        actor_user_id: rule.actor,
        enabled: Number(rule.enabled),
        definition_json: JSON.stringify(rule.definition),
        draflow_workflow_id: rule.draflowWorkflowId ?? null,
        draflow_revision: rule.draflowRevision ?? null,
        draflow_review_digest: rule.draflowReviewDigest ?? null,
        http_grant_checked_at: rule.httpGrantCheckedAt ?? null,
        updated_at: nowIso,
      };
      if (!expected) {
        let workspaceId = rule.workspaceId;
        if (!workspaceId) {
          const projectRow = await runQuery(
            () =>
              executor
                .selectFrom("projects")
                .select("workspace_id")
                .where("id", "=", rule.project)
                .executeTakeFirst(),
            mapError,
            assertActive,
          );
          if (!projectRow) {
            return false;
          }
          workspaceId = projectRow.workspace_id as WorkspaceId;
        }
        const row = await runQuery(
          () =>
            executor
              .insertInto("automation_rules")
              .values({
                ...baseValues,
                workspace_id: workspaceId,
                project_id: rule.project,
                rule_id: rule.rule,
                created_at: rule.createdAt ?? nowIso,
              })
              .onConflict((c) => c.columns(["project_id", "rule_id"]).doNothing())
              .returning("rule_id")
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        return !!row;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_rules")
            .set(baseValues)
            .where("project_id", "=", rule.project)
            .where("rule_id", "=", rule.rule)
            .where("revision", "=", expected)
            .returning("rule_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return !!row;
    },
    async enqueue(d, reason, createdAt = new Date().toISOString()) {
      const values = {
        workspace_id: d.organization,
        project_id: d.project,
        rule_id: d.rule,
        event_id: d.event,
        envelope_json: JSON.stringify(d),
        reason,
        run_id: null,
        lease_token: null,
        lease_expires_at: null,
        created_at: createdAt,
      };
      await runQuery(
        () =>
          executor
            .insertInto("automation_deliveries")
            .values(values)
            .execute(),
        mapError,
        assertActive,
      );
    },
    async claim(workspace, token, now, expires) {
      return acquire(token, now, expires, workspace);
    },
    async confirm(d, token, run, now) {
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({ run_id: run, lease_token: null, lease_expires_at: null, dispatch_uncertain: 0 })
            .where("reason", "is", null).where("run_id", "is", null)
            .where("workspace_id", "=", d.organization)
            .where("event_id", "=", d.event)
            .where("rule_id", "=", d.rule)
            .where("lease_token", "=", token)
            .where("lease_expires_at", ">", now)
            .returning("run_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return !!row;
    },
    async routed(project, task, rule) {
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("automation_deliveries as d")
            .leftJoin("automation_receipts as a", (j) =>
              j.onRef("a.event_id", "=", "d.event_id").onRef("a.rule_id", "=", "d.rule_id"),
            )
            .select(["d.envelope_json", "d.reason", "d.run_id"])
            .where("d.project_id", "=", project)
            .where("a.run_id", "is", null);
          if (rule) query = query.where("d.rule_id", "=", rule);
          if (task)
            query = query.where(
              driver === "postgres"
                ? sql<string>`d.envelope_json::jsonb #>> '{proposal,task}'`
                : sql<string>`json_extract(d.envelope_json,'$.proposal.task')`,
              "=",
              task,
            );
          return query
            .leftJoin("outbox_events as e", "e.event_id", "d.event_id")
            .select("e.occurred_at as at")
            .orderBy("d.event_id", "desc")
            .limit(100)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map((r) => {
        const delivery = JSON.parse(r.envelope_json) as Record<string, unknown>;
        return {
          delivery: delivery as never,
          run: r.run_id,
          reason: r.reason,
          at:
            r.at ??
            (typeof delivery.at === "string" ? delivery.at : ""),
        };
      });
    },
    async members(workspace) {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workspace_memberships as m")
            .innerJoin("users as u", "u.id", "m.user_id")
            .select(["u.id", "u.display_name as name"])
            .where("m.workspace_id", "=", workspace)
            .orderBy("u.display_name")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((r) => ({ ...r, id: r.id as UserId }));
    },
    async aggregateTransition(project, task, version) {
      // Restrict the sample to this task and version. Never replay an older
      // bulk transition after an unrelated edit or an undo.
      const path = '$.taskTransitions."' + task + '"';
      const transition = driver === "postgres"
        ? sql<string>`payload_json::jsonb -> 'taskTransitions' -> ${task}::text`
        : sql<string>`json_extract(payload_json, ${path})`;
      const row = await runQuery(
        () => executor.selectFrom(businessEvents(ctx).as("outbox_events"))
          .select(sql<string>`cast(${transition} as text)`.as("sample"))
          .where("project_id", "=", project)
          .where("outcome", "=", "succeeded")
          .where(eb => eb.or([
            eb.and({ event_type: "task.bulk_updated", target_type: "project", target_id: project }),
            eb.and({ event_type: "automation.applied", target_type: "task", target_id: task }),
          ]))
          .where(driver === "postgres"
            ? sql<string>`(${transition}) ->> 'taskVersion'`
            : sql<string>`cast(json_extract(payload_json, ${path + ".taskVersion"}) as text)`,
            "=", String(version))
          .limit(1)
          .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? JSON.parse(row.sample) as Record<string, unknown> : null;
    },
    async events(project, task, rule, sampleType) {
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom(businessEvents(ctx).as("outbox_events"))
            .selectAll()
            .where("project_id", "=", project)
            .where("event_type", "in", [
              "task.created",
              "task.updated",
              "task.started",
              "task.manual",
              "automation.applied",
              "automation.denied",
              "automation.skipped",
              "automation.http.succeeded",
              "automation.http.failed",
              "automation.keep",
              "automation.undo",
              "automation.prepared",
              "automation.review",
              "automation.rule.publish",
              "automation.rule.publish.denied",
              "automation.rule.stop",
              "automation.rule.resume",
              "automation.notification.sent",
            ]);
          if (sampleType) {
            query =
              sampleType === "task.updated"
                ? query.where("event_type", "in", ["task.updated", "task.started"])
                : query.where("event_type", "=", sampleType);
            query = query.where("target_type", "=", "task").where("outcome", "=", "succeeded");
          }
          if (task) query = query.where("target_id", "=", task);
          if (rule)
            query = query.where((eb) =>
              eb.or([
                eb("target_id", "=", rule),
                eb(
                  driver === "postgres"
                    ? sql<string>`payload_json::jsonb ->> 'rule'`
                    : sql<string>`json_extract(payload_json,'$.rule')`,
                  "=",
                  rule,
                ),
              ]),
            );
          return query
            .orderBy("occurred_at", "desc")
            .orderBy("id", "desc")
            .limit(sampleType ? 1 : 100)
            .execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(toOutboxEventRecord);
    },
    async lockOperation(workspace, run) {
      // SQLite already owns the immediate transaction. PG also serializes requests that reuse
      // one operation key with different target tasks, which would otherwise lock different rows.
      if (driver === "postgres") {
        await runQuery(
          () =>
            sql`SELECT pg_advisory_xact_lock(hashtextextended(${JSON.stringify([workspace, run])},0))`.execute(
              executor,
            ),
          mapError,
          assertActive,
        );
      } else {
        assertActive?.();
      }
    },
    async operationRun(event, rule) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_receipts")
            .select("run_id")
            .where("event_id", "=", event)
            .where("rule_id", "=", rule)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row?.run_id ?? null;
    },
    async confirmed(workspace, event, rule) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_deliveries")
            .select("run_id")
            .where("workspace_id", "=", workspace)
            .where("event_id", "=", event)
            .where("rule_id", "=", rule)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row?.run_id ?? null;
    },
    async receipt(workspace, run) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_receipts")
            .select(["result_json", "decision"])
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? { ...JSON.parse(row.result_json), decision: row.decision } : null;
    },
    async record(effect, createdAt = new Date().toISOString()) {
      const values = {
        workspace_id: effect.workspace,
        run_id: effect.run,
        event_id: effect.event,
        rule_id: effect.rule,
        result_json: JSON.stringify(effect),
        decision: null,
        created_at: createdAt,
      };
      await runQuery(
        () =>
          executor
            .insertInto("automation_receipts")
            .values(values)
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
    },
    async updateEffects(workspace, run, effects) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_receipts")
            .select(["result_json"])
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return;
      const parsed = JSON.parse(row.result_json) as Record<string, unknown>;
      parsed.effects = effects;
      await runQuery(
        () =>
          executor
            .updateTable("automation_receipts")
            .set({ result_json: JSON.stringify(parsed) })
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
    },
    async decide(workspace, run, decision) {
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_receipts")
            .set({ decision })
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .where("decision", "is", null)
            .returning("run_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return !!row;
    },
    async firstCheck(d, run, status) {
      return !!(await runQuery(
        () =>
          executor
            .insertInto("automation_checks")
            .values({ event_id: d.event, rule_id: d.rule, run_id: run, status })
            .onConflict((c) =>
              c.columns(["event_id", "rule_id", "run_id", "status"]).doNothing(),
            )
            .returning("event_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      ));
    },
    async intent(workspace, event, rule) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_deliveries")
            .select("envelope_json")
            .where("workspace_id", "=", workspace)
            .where("event_id", "=", event)
            .where("rule_id", "=", rule)
            .where("reason", "is", null)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? JSON.parse(row.envelope_json) : null;
    },
    async lookup(workspace, run) {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("automation_deliveries")
            .select("envelope_json")
            .where("workspace_id", "=", workspace)
            .where("run_id", "=", run)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? JSON.parse(row.envelope_json) : null;
    },
    async claimAny(token, now, expires) {
      return acquire(token, now, expires);
    },
    async releaseLease(d, token, nextAttemptAt = null, uncertain = true, now) {
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({
              lease_token: null,
              lease_expires_at: sql<string | null>`CASE WHEN dispatch_attempts >= ${attemptLimit} THEN NULL ELSE ${nextAttemptAt} END`,
              dispatch_uncertain: uncertain ? 1 : sql<number>`dispatch_uncertain`,
              reason: sql<string | null>`CASE WHEN dispatch_attempts < ${attemptLimit} THEN NULL
                WHEN dispatch_uncertain = 1 OR ${uncertain ? 1 : 0} = 1 THEN 'dispatch_unknown:limit'
                ELSE 'dispatch_failed:limit' END`,
            })
            .$if(now !== undefined, q => q.where("lease_expires_at", ">", now!))
            .where("workspace_id", "=", d.organization)
            .where("event_id", "=", d.event)
            .where("rule_id", "=", d.rule)
            .where("run_id", "is", null)
            .where("lease_token", "=", token)
            .returning("event_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
    async failLease(d, token, reason, now) {
      const row = await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({ lease_token: null, lease_expires_at: null,
              dispatch_uncertain: reason.startsWith("dispatch_unknown:") ? 1 : sql<number>`dispatch_uncertain`,
              reason: sql<string>`CASE WHEN dispatch_uncertain = 1 THEN 'dispatch_unknown:rejected' ELSE ${reason} END`,
            })
            .$if(now !== undefined, q => q.where("lease_expires_at", ">", now!))
            .where("workspace_id", "=", d.organization)
            .where("event_id", "=", d.event)
            .where("rule_id", "=", d.rule)
            .where("run_id", "is", null)
            .where("lease_token", "=", token)
            .returning("event_id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },
    async getDeliveryStats(nowIso): Promise<AutomationDeliveryStats> {
      const res = await runQuery(
        () =>
          sql<{
            oldest_due_at: string | null;
            pending: number | string;
            leased: number | string;
            expired_leases: number | string;
            confirmed: number | string;
            held: number | string;
            failed: number | string;
          }>`
            SELECT
              MIN(CASE WHEN run_id IS NULL AND reason IS NULL
                AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})
                THEN CASE WHEN lease_expires_at > created_at THEN lease_expires_at ELSE created_at END
              END) AS oldest_due_at,
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason IS NULL AND lease_token IS NULL THEN 1 ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason IS NULL AND lease_token IS NOT NULL THEN 1 ELSE 0 END), 0) AS leased,
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason IS NULL AND lease_token IS NOT NULL AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso} THEN 1 ELSE 0 END), 0) AS expired_leases,
              COALESCE(SUM(CASE WHEN run_id IS NOT NULL THEN 1 ELSE 0 END), 0) AS confirmed,
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason IS NOT NULL AND reason LIKE 'dispatch_failed:%' THEN 1 ELSE 0 END), 0) AS failed,
              COALESCE(SUM(CASE WHEN run_id IS NULL AND reason LIKE 'dispatch_unknown:%' THEN 1 ELSE 0 END), 0) AS held
            FROM automation_deliveries
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0];
      return {
        oldestDueAgeSeconds: dueAgeSeconds(nowIso, row?.oldest_due_at),
        pending: Number(row?.pending ?? 0),
        leased: Number(row?.leased ?? 0),
        expiredLeases: Number(row?.expired_leases ?? 0),
        confirmed: Number(row?.confirmed ?? 0),
        failed: Number(row?.failed ?? 0),
        unknown: Number(row?.held ?? 0),
      };
    },
    async purgeUnconfirmedBefore(beforeIso, limit, nowIso) {
      const bounded =
        limit === undefined
          ? undefined
          : Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return 0;
      }
      const effectiveNow = nowIso ?? new Date().toISOString();
      const limitClause = bounded === undefined ? sql`` : sql`LIMIT ${bounded}`;
      const lockClause =
        driver === "postgres" ? sql`FOR UPDATE OF d SKIP LOCKED` : sql``;
      const candidateRes = await runQuery(
        () =>
          sql<{ event_id: string; rule_id: string }>`
            SELECT d.event_id, d.rule_id
            FROM automation_deliveries d
            WHERE d.run_id IS NULL
              AND d.dispatch_uncertain = 0 AND (d.lease_token IS NULL OR d.dispatch_attempts = 0)
              AND d.created_at < ${beforeIso}
              AND (d.lease_token IS NULL OR d.lease_expires_at IS NULL OR d.lease_expires_at <= ${effectiveNow})
              AND NOT EXISTS (
                SELECT 1
                FROM automation_receipts r
                WHERE r.event_id = d.event_id AND r.rule_id = d.rule_id
              )
            ORDER BY d.created_at ASC, d.event_id ASC, d.rule_id ASC
            ${limitClause}
            ${lockClause}
          `.execute(executor),
        mapError,
        assertActive,
      );
      if (candidateRes.rows.length === 0) {
        return 0;
      }
      let deletedCount = 0;
      for (const chunk of chunkPairs(candidateRes.rows)) {
        const pairs = sql.join(
          chunk.map((row) => sql`(${row.event_id}, ${row.rule_id})`),
          sql`, `,
        );
        await runQuery(
          () =>
            sql`
              DELETE FROM automation_checks
              WHERE (event_id, rule_id) IN (${pairs})
            `.execute(executor),
          mapError,
          assertActive,
        );
        const deleted = await runQuery(
          () =>
            sql<{ event_id: string }>`
              DELETE FROM automation_deliveries
              WHERE (event_id, rule_id) IN (${pairs})
                AND run_id IS NULL
                AND dispatch_uncertain = 0 AND (lease_token IS NULL OR dispatch_attempts = 0)
                AND created_at < ${beforeIso}
                AND (lease_token IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= ${effectiveNow})
                AND NOT EXISTS (
                  SELECT 1
                  FROM automation_receipts r
                  WHERE r.event_id = automation_deliveries.event_id
                    AND r.rule_id = automation_deliveries.rule_id
                )
              RETURNING event_id
            `.execute(executor),
          mapError,
          assertActive,
        );
        deletedCount += deleted.rows.length;
      }
      return deletedCount;
    },
    async purgeReceiptsBefore(
      beforeIso,
      limit,
    ): Promise<AutomationReceiptPurgeResult> {
      const bounded =
        limit === undefined
          ? undefined
          : Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return { deletedReceipts: 0, deletedChecks: 0, deletedDeliveries: 0 };
      }
      const limitClause = bounded === undefined ? sql`` : sql`LIMIT ${bounded}`;
      const candidateRes = await runQuery(
        () =>
          sql<{ event_id: string; rule_id: string; run_id: string }>`
            SELECT event_id, rule_id, run_id
            FROM automation_receipts
            WHERE created_at < ${beforeIso}
            ORDER BY created_at ASC, event_id ASC, rule_id ASC
            ${limitClause}
          `.execute(executor),
        mapError,
        assertActive,
      );
      if (candidateRes.rows.length === 0) {
        return { deletedReceipts: 0, deletedChecks: 0, deletedDeliveries: 0 };
      }
      let deletedReceipts = 0;
      let deletedChecks = 0;
      let deletedDeliveries = 0;
      // Safe order per chunk: receipts -> checks -> completed deliveries.
      for (const chunk of chunkPairs(candidateRes.rows)) {
        const pairs = sql.join(
          chunk.map((row) => sql`(${row.event_id}, ${row.rule_id})`),
          sql`, `,
        );
        const receiptsDeleted = await runQuery(
          () =>
            sql<{ event_id: string }>`
              DELETE FROM automation_receipts
              WHERE (event_id, rule_id) IN (${pairs})
                AND created_at < ${beforeIso}
              RETURNING event_id
            `.execute(executor),
          mapError,
          assertActive,
        );
        const checksDeleted = await runQuery(
          () =>
            sql<{ event_id: string }>`
              DELETE FROM automation_checks
              WHERE (event_id, rule_id) IN (${pairs})
              RETURNING event_id
            `.execute(executor),
          mapError,
          assertActive,
        );
        const deliveriesDeleted = await runQuery(
          () =>
            sql<{ event_id: string }>`
              DELETE FROM automation_deliveries
              WHERE (event_id, rule_id) IN (${pairs})
                AND run_id IS NOT NULL
                AND NOT EXISTS (
                  SELECT 1
                  FROM automation_receipts r
                  WHERE r.event_id = automation_deliveries.event_id
                    AND r.rule_id = automation_deliveries.rule_id
                )
              RETURNING event_id
            `.execute(executor),
          mapError,
          assertActive,
        );
        deletedReceipts += receiptsDeleted.rows.length;
        deletedChecks += checksDeleted.rows.length;
        deletedDeliveries += deliveriesDeleted.rows.length;
      }
      return {
        deletedReceipts,
        deletedChecks,
        deletedDeliveries,
      };
    },
  };

  const toWorkflowDeliveryRecord = (row: {
    seq: number | string;
    id: string;
    workspace_id: string;
    event_id: string;
    event_type: "operation.requested" | "approval.decision.committed";
    payload_json: string;
    attempt: number;
    lease_token: string | null;
    lease_expires_at_ms: number | string | null;
    confirmed_lease_token: string | null;
    confirmed_receipt: string | null;
    confirmed_at: string | null;
    created_at: string;
  }): WorkflowDeliveryRecord => ({
    seq: Number(row.seq),
    id: row.id as WorkflowDeliveryId,
    workspaceId: row.workspace_id as WorkspaceId,
    eventId: row.event_id,
    eventType: row.event_type,
    payloadJson: row.payload_json,
    attempt: Number(row.attempt),
    leaseToken: row.lease_token,
    leaseExpiresAtMs:
      row.lease_expires_at_ms === null ? null : Number(row.lease_expires_at_ms),
    confirmedLeaseToken: row.confirmed_lease_token,
    confirmedReceipt: row.confirmed_receipt,
    confirmedAt: row.confirmed_at,
    createdAt: row.created_at,
  });

  const workflowDeliveries: WorkflowDeliveryRepository = {
    async findConfirmedRunPayload(workspaceId, eventId, runId) {
      const row = await runQuery(
        () => executor
          .selectFrom("workflow_deliveries")
          .select("payload_json")
          .where("workspace_id", "=", workspaceId)
          .where("event_id", "=", eventId)
          .where("event_type", "=", "operation.requested")
          .where("confirmed_at", "is not", null)
          .where("confirmed_receipt", "=", `run:${runId}`)
          .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row?.payload_json ?? null;
    },

    async enqueue(
      input: EnqueueWorkflowDeliveryInput,
    ): Promise<WorkflowDeliveryRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("workflow_deliveries")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              event_id: input.eventId,
              event_type: input.eventType,
              payload_json: input.payloadJson,
              attempt: 0,
              lease_token: null,
              lease_expires_at_ms: null,
              confirmed_lease_token: null,
              confirmed_receipt: null,
              confirmed_at: null,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkflowDeliveryRecord(row);
    },

    async claimNext(input: {
      workspaceId: WorkspaceId;
      leaseToken: string;
      nowMs: number;
      leaseExpiresAtMs: number;
    }): Promise<WorkflowDeliveryRecord | null> {
      const candidate = await runQuery(
        () => {
          const base = executor
            .selectFrom("workflow_deliveries")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId)
            .where("confirmed_at", "is", null)
            .where((eb) =>
              eb.or([
                eb("lease_expires_at_ms", "is", null),
                eb("lease_expires_at_ms", "<=", input.nowMs),
              ]),
            )
            .orderBy("seq", "asc")
            .limit(1);
          return (
            driver === "postgres" ? base.forUpdate().skipLocked() : base
          ).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (!candidate) return null;
      const updated = await runQuery(
        () =>
          executor
            .updateTable("workflow_deliveries")
            .set({
              attempt: Number(candidate.attempt) + 1,
              lease_token: input.leaseToken,
              lease_expires_at_ms: input.leaseExpiresAtMs,
            })
            .where("id", "=", candidate.id)
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return toWorkflowDeliveryRecord(updated);
    },

    async confirm(input: {
      workspaceId: WorkspaceId;
      deliveryId: string;
      leaseToken: string;
      receipt: string;
      confirmedAt: string;
    }): Promise<boolean> {
      const existing = await runQuery(
        () => {
          const base = executor
            .selectFrom("workflow_deliveries")
            .selectAll()
            .where("workspace_id", "=", input.workspaceId)
            .where("id", "=", input.deliveryId);
          return (
            driver === "postgres" ? base.forUpdate() : base
          ).executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (!existing) return false;
      if (existing.confirmed_at !== null) {
        return (
          existing.confirmed_lease_token === input.leaseToken &&
          existing.confirmed_receipt === input.receipt
        );
      }
      if (existing.lease_token !== input.leaseToken) {
        return false;
      }
      await runQuery(
        () =>
          executor
            .updateTable("workflow_deliveries")
            .set({
              confirmed_lease_token: input.leaseToken,
              confirmed_receipt: input.receipt,
              confirmed_at: input.confirmedAt,
            })
            .where("id", "=", existing.id)
            .execute(),
        mapError,
        assertActive,
      );
      return true;
    },

    async purgeConfirmedBefore(beforeIso, limit = 500): Promise<number> {
      const bounded = Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return 0;
      }
      // Single chronological keyset scan across both ordinary and
      // operation.requested deliveries (parsed safely in TS, never via PG
      // ::jsonb cast, which throws on escaped NUL or out-of-range numeric
      // literals). Sustained arrivals of non-request deliveries never starve
      // older orphaned/corrupt operation.requested rows, and preserved
      // operation.requested rows never starve newer rows.
      const pageSize = Math.min(500, bounded);
      let cursorConfirmedAt: string | null = null;
      let cursorSeq: string | number | null = null;
      const eligibleIds: string[] = [];

      while (eligibleIds.length < bounded) {
        const cursorFilter: ReturnType<typeof sql> =
          cursorConfirmedAt !== null && cursorSeq !== null
            ? sql`AND (confirmed_at > ${cursorConfirmedAt} OR (confirmed_at = ${cursorConfirmedAt} AND seq > ${cursorSeq}))`
            : sql``;
        const page = await runQuery(
          () => sql<{
            id: string;
            seq: string | number;
            confirmed_at: string;
            event_type: string;
            workspace_id: string;
            payload_json: string | null;
          }>`
            SELECT
              id,
              seq,
              confirmed_at,
              event_type,
              workspace_id,
              CASE WHEN event_type = 'operation.requested' THEN payload_json ELSE NULL END AS payload_json
            FROM workflow_deliveries
            WHERE confirmed_at IS NOT NULL
              AND confirmed_at < ${beforeIso}
              ${cursorFilter}
            ORDER BY confirmed_at ASC, seq ASC
            LIMIT ${pageSize}
          `.execute(executor),
          mapError,
          assertActive,
        );
        if (page.rows.length === 0) {
          break;
        }
        const last = page.rows[page.rows.length - 1]!;
        cursorConfirmedAt = last.confirmed_at;
        cursorSeq = last.seq;

        const opRefs = new Map<string, { workspaceId: string; operationId: string }>();
        const opsByWorkspace = new Map<string, Set<string>>();
        for (const row of page.rows) {
          if (row.event_type !== "operation.requested" || !row.payload_json) continue;
          const opId = extractSafeOperationId(row.payload_json);
          if (!opId) continue;
          opRefs.set(row.id, { workspaceId: row.workspace_id, operationId: opId });
          let set = opsByWorkspace.get(row.workspace_id);
          if (!set) {
            set = new Set();
            opsByWorkspace.set(row.workspace_id, set);
          }
          set.add(opId);
        }
        const existingOps = new Set<string>();
        for (const [workspaceId, opIdSet] of opsByWorkspace) {
          const opIds = Array.from(opIdSet);
          for (let i = 0; i < opIds.length; i += 200) {
            const chunk = opIds.slice(i, i + 200);
            const rows = await runQuery(
              () =>
                executor
                  .selectFrom("approval_operations")
                  .select(["id"])
                  .where("workspace_id", "=", workspaceId)
                  .where("id", "in", chunk)
                  .execute(),
              mapError,
              assertActive,
            );
            for (const r of rows) {
              existingOps.add(`${workspaceId}\0${r.id}`);
            }
          }
        }
        for (const row of page.rows) {
          if (eligibleIds.length >= bounded) break;
          if (row.event_type !== "operation.requested") {
            eligibleIds.push(row.id);
            continue;
          }
          const ref = opRefs.get(row.id);
          if (!ref || !existingOps.has(`${ref.workspaceId}\0${ref.operationId}`)) {
            eligibleIds.push(row.id);
          }
        }
        if (page.rows.length < pageSize) {
          break;
        }
      }

      let deletedCount = 0;
      for (let i = 0; i < eligibleIds.length; i += 200) {
        const chunk = eligibleIds.slice(i, i + 200);
        const idsSql = sql.join(chunk.map((id) => sql`${id}`), sql`, `);
        const res = await runQuery(
          () => sql<{ id: string }>`
            DELETE FROM workflow_deliveries
            WHERE id IN (${idsSql})
              AND confirmed_at IS NOT NULL
              AND confirmed_at < ${beforeIso}
            RETURNING id
          `.execute(executor),
          mapError,
          assertActive,
        );
        deletedCount += res.rows.length;
      }
      return deletedCount;
    },
  };

  const workflowCommands: WorkflowCommandRepository = {
    async findResult(
      workspaceId: WorkspaceId,
      commandType: HostPortCommandType,
      commandId: string,
    ): Promise<WorkflowCommandResultRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("workflow_command_results")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("command_type", "=", commandType)
            .where("command_id", "=", commandId)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!row) return null;
      return {
        workspaceId: row.workspace_id as WorkspaceId,
        commandType: row.command_type,
        commandId: row.command_id,
        operationId: row.operation_id,
        fingerprint: row.fingerprint,
        outcomeJson: row.outcome_json,
        createdAt: row.created_at,
      };
    },

    async saveResult(
      input: WorkflowCommandResultRecord,
    ): Promise<WorkflowCommandResultRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("workflow_command_results")
            .values({
              workspace_id: input.workspaceId,
              command_type: input.commandType,
              command_id: input.commandId,
              operation_id: input.operationId,
              fingerprint: input.fingerprint,
              outcome_json: input.outcomeJson,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return {
        workspaceId: row.workspace_id as WorkspaceId,
        commandType: row.command_type,
        commandId: row.command_id,
        operationId: row.operation_id,
        fingerprint: row.fingerprint,
        outcomeJson: row.outcome_json,
        createdAt: row.created_at,
      };
    },

    async listResultsByOperation(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<WorkflowCommandResultRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("workflow_command_results")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("operation_id", "=", operationId)
            .orderBy("created_at", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        workspaceId: row.workspace_id as WorkspaceId,
        commandType: row.command_type,
        commandId: row.command_id,
        operationId: row.operation_id,
        fingerprint: row.fingerprint,
        outcomeJson: row.outcome_json,
        createdAt: row.created_at,
      }));
    },

    async createReflection(input: {
      workspaceId: WorkspaceId;
      operationId: string;
      commandId: string;
      target: string;
      status: "reflected" | "failed";
      reference: string | null;
      recordedAtMs: number;
      createdAt: string;
    }): Promise<ApprovalOperationReflectionRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("approval_operation_reflections")
            .values({
              workspace_id: input.workspaceId,
              operation_id: input.operationId,
              command_id: input.commandId,
              target: input.target,
              status: input.status,
              reference: input.reference,
              recorded_at_ms: input.recordedAtMs,
              created_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return {
        seq: Number(row.seq),
        workspaceId: row.workspace_id as WorkspaceId,
        operationId: row.operation_id,
        commandId: row.command_id,
        target: row.target,
        status: row.status,
        reference: row.reference,
        recordedAtMs: Number(row.recorded_at_ms),
        createdAt: row.created_at,
      };
    },

    async listReflections(
      workspaceId: WorkspaceId,
      operationId: string,
    ): Promise<ApprovalOperationReflectionRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("approval_operation_reflections")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("operation_id", "=", operationId)
            .orderBy("seq", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map((row) => ({
        seq: Number(row.seq),
        workspaceId: row.workspace_id as WorkspaceId,
        operationId: row.operation_id,
        commandId: row.command_id,
        target: row.target,
        status: row.status,
        reference: row.reference,
        recordedAtMs: Number(row.recorded_at_ms),
        createdAt: row.created_at,
      }));
    },
  };

  const mapScheduledJobRow = (
    row: ProodDatabase["scheduled_jobs"],
  ): ScheduledJobRecord => ({
    id: row.id as ScheduledJobId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    name: row.name,
    kind: row.kind as ScheduledJobKind,
    enabled: Number(row.enabled) === 1,
    cronExpr: row.cron_expr,
    misfirePolicy: row.misfire_policy as ScheduleMisfirePolicy,
    configJson: row.config_json,
    actorUserId: row.actor_user_id as UserId,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    leaseOwner: row.lease_owner,
    leaseToken: row.lease_token,
    leaseExpiresAt: row.lease_expires_at,
    version: Number(row.version),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });

  const mapScheduledJobRunRow = (
    row: ProodDatabase["scheduled_job_runs"],
  ): ScheduledJobRunRecord => ({
    id: row.id as ScheduledJobRunId,
    jobId: row.job_id as ScheduledJobId,
    workspaceId: row.workspace_id as WorkspaceId,
    projectId: row.project_id as ProjectId,
    slotKey: row.slot_key,
    scheduledFor: row.scheduled_for,
    status: row.status as ScheduledJobRunStatus,
    workerId: row.worker_id,
    resultJson: row.result_json,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  });

  const schedules: ScheduledJobRepository = {
    async create(input: CreateScheduledJobRecordInput): Promise<ScheduledJobRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("scheduled_jobs")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              name: input.name,
              kind: input.kind,
              enabled: input.enabled ? 1 : 0,
              cron_expr: input.cronExpr,
              misfire_policy: input.misfirePolicy,
              config_json: input.configJson,
              actor_user_id: input.actorUserId,
              next_run_at: input.nextRunAt,
              last_run_at: null,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              version: 1,
              created_at: input.createdAt,
              updated_at: input.createdAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      return mapScheduledJobRow(row);
    },

    async findById(id: ScheduledJobId): Promise<ScheduledJobRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("id", "=", id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapScheduledJobRow(row) : null;
    },

    async findByIdForUpdate(id: ScheduledJobId): Promise<ScheduledJobRecord | null> {
      const row = await runQuery(
        () => {
          let query = executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("id", "=", id);
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return row ? mapScheduledJobRow(row) : null;
    },

    async findByProjectAndName(
      projectId: ProjectId,
      name: string,
    ): Promise<ScheduledJobRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("project_id", "=", projectId)
            .where("name", "=", name)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapScheduledJobRow(row) : null;
    },

    async listByProject(projectId: ProjectId): Promise<ScheduledJobRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("project_id", "=", projectId)
            .orderBy("created_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapScheduledJobRow);
    },

    async listEnabledByWorkspaceForUpdate(
      workspaceId: WorkspaceId,
    ): Promise<ScheduledJobRecord[]> {
      const rows = await runQuery(
        () => {
          let query = executor
            .selectFrom("scheduled_jobs")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("enabled", "=", 1)
            .orderBy("id", "asc");
          if (driver === "postgres") {
            query = query.forUpdate();
          }
          return query.execute();
        },
        mapError,
        assertActive,
      );
      return rows.map(mapScheduledJobRow);
    },

    async updateWithVersion(
      input: UpdateScheduledJobRecordInput,
    ): Promise<UpdateScheduledJobRecordResult> {
      const patch: Partial<ProodDatabase["scheduled_jobs"]> = {
        version: input.expectedVersion + 1,
        lease_owner: null,
        lease_token: null,
        lease_expires_at: null,
        updated_at: input.updatedAt,
      };
      if (input.name !== undefined) patch.name = input.name;
      if (input.enabled !== undefined) patch.enabled = input.enabled ? 1 : 0;
      if (input.cronExpr !== undefined) patch.cron_expr = input.cronExpr;
      if (input.misfirePolicy !== undefined) patch.misfire_policy = input.misfirePolicy;
      if (input.configJson !== undefined) patch.config_json = input.configJson;
      if (input.actorUserId !== undefined) patch.actor_user_id = input.actorUserId;
      if (input.nextRunAt !== undefined) patch.next_run_at = input.nextRunAt;

      const updated = await runQuery(
        () =>
          executor
            .updateTable("scheduled_jobs")
            .set(patch)
            .where("id", "=", input.id)
            .where("version", "=", input.expectedVersion)
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (updated) {
        return { ok: true, record: mapScheduledJobRow(updated) };
      }
      const existing = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .select(["version"])
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (!existing) {
        return { ok: false, reason: "NOT_FOUND" };
      }
      return {
        ok: false,
        reason: "VERSION_CONFLICT",
        currentVersion: Number(existing.version),
      };
    },

    async deleteById(id: ScheduledJobId, expectedVersion: number): Promise<boolean> {
      const deleted = await runQuery(
        () =>
          executor
            .deleteFrom("scheduled_jobs")
            .where("id", "=", id)
            .where("version", "=", expectedVersion)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Boolean(deleted);
    },

    async claimNextDueJob(input): Promise<ScheduledJobRecord | null> {
      const candidate = await runQuery(
        () => {
          let query = executor
            .selectFrom("scheduled_jobs")
            .select(["id"])
            .where("enabled", "=", 1)
            .where("next_run_at", "is not", null)
            .where("next_run_at", "<=", input.nowIso)
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", input.nowIso),
              ]),
            )
            .orderBy("next_run_at", "asc")
            .orderBy("id", "asc")
            .limit(1);
          if (driver === "postgres") {
            query = query.forUpdate().skipLocked();
          }
          return query.executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      if (!candidate) {
        return null;
      }
      const claimed = await runQuery(
        () =>
          executor
            .updateTable("scheduled_jobs")
            .set({
              lease_owner: input.workerId,
              lease_token: input.leaseToken,
              lease_expires_at: input.leaseExpiresAt,
            })
            .where("id", "=", candidate.id)
            .where("enabled", "=", 1)
            .where((eb) =>
              eb.or([
                eb("lease_expires_at", "is", null),
                eb("lease_expires_at", "<=", input.nowIso),
              ]),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return claimed ? mapScheduledJobRow(claimed) : null;
    },

    async finishJobLease(input): Promise<boolean> {
      const row = await runQuery(
        () => {
          let query = executor
            .updateTable("scheduled_jobs")
            .set({
              next_run_at: input.nextRunAt,
              last_run_at: input.lastRunAt,
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: input.updatedAt,
            })
            .where("id", "=", input.id)
            .where("lease_token", "=", input.leaseToken);
          if (input.expectedVersion !== undefined) {
            query = query.where("version", "=", input.expectedVersion);
          }
          return query.returning("id").executeTakeFirst();
        },
        mapError,
        assertActive,
      );
      return Boolean(row);
    },

    async releaseJobLease(input): Promise<boolean> {
      const patch: Partial<ProodDatabase["scheduled_jobs"]> = {
        lease_owner: null,
        lease_token: null,
        lease_expires_at: input.deferUntilIso ?? null,
        updated_at: input.updatedAt,
      };
      if (input.nextRunAt !== undefined) {
        patch.next_run_at = input.nextRunAt;
      }
      const row = await runQuery(
        () =>
          executor
            .updateTable("scheduled_jobs")
            .set(patch)
            .where("id", "=", input.id)
            .where("lease_token", "=", input.leaseToken)
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Boolean(row);
    },

    async insertRunSlotIfAbsent(
      input: CreateScheduledJobRunInput,
    ): Promise<ScheduledJobRunRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("scheduled_job_runs")
            .values({
              id: input.id,
              job_id: input.jobId,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              slot_key: input.slotKey,
              scheduled_for: input.scheduledFor,
              status: input.status,
              worker_id: input.workerId,
              result_json: input.resultJson,
              started_at: input.startedAt,
              finished_at: input.finishedAt,
            })
            .onConflict((oc) => oc.columns(["job_id", "slot_key"]).doNothing())
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapScheduledJobRunRow(row) : null;
    },

    async updateRunResult(input): Promise<void> {
      await runQuery(
        () =>
          executor
            .updateTable("scheduled_job_runs")
            .set({
              status: input.status,
              result_json: input.resultJson,
              finished_at: input.finishedAt,
            })
            .where("id", "=", input.id)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
    },

    async listRunsByJob(
      jobId: ScheduledJobId,
      limit = 50,
    ): Promise<ScheduledJobRunRecord[]> {
      const capped = Math.max(1, Math.min(200, Math.trunc(limit)));
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_job_runs")
            .selectAll()
            .where("job_id", "=", jobId)
            .orderBy("started_at", "desc")
            .orderBy("id", "desc")
            .limit(capped)
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapScheduledJobRunRow);
    },

    async getStats(nowIso: string): Promise<ScheduledJobStats> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_jobs")
            .select([
              sql<string | null>`MIN(CASE WHEN enabled = 1 AND next_run_at <= ${nowIso}
                AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowIso})
                THEN CASE WHEN lease_expires_at > next_run_at THEN lease_expires_at ELSE next_run_at END
              END)`.as("oldest_due_at"),
              sql<number>`COUNT(*)`.as("total"),
              sql<number>`COALESCE(SUM(CASE WHEN enabled = 1 THEN 1 ELSE 0 END), 0)`.as(
                "enabled",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN lease_expires_at IS NOT NULL AND lease_expires_at > ${nowIso} THEN 1 ELSE 0 END), 0)`.as(
                "leased",
              ),
              sql<number>`COALESCE(SUM(CASE WHEN enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ${nowIso} AND (lease_expires_at IS NULL OR lease_expires_at <= ${nowIso}) THEN 1 ELSE 0 END), 0)`.as(
                "due",
              ),
            ])
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return {
        oldestDueAgeSeconds: dueAgeSeconds(nowIso, row?.oldest_due_at),
        total: Number(row?.total ?? 0),
        enabled: Number(row?.enabled ?? 0),
        due: Number(row?.due ?? 0),
        leased: Number(row?.leased ?? 0),
      };
    },

    async purgeRunsBefore(beforeIso: string, limit = 1000): Promise<number> {
      const capped = Math.max(1, Math.min(10000, Math.trunc(limit)));
      const ids = await runQuery(
        () =>
          executor
            .selectFrom("scheduled_job_runs")
            .select("id")
            .where("started_at", "<", beforeIso)
            // Preserve `due_overdue:<taskId>:<dueOn>` deduplication markers
            // while the referenced task remains open and eligible for
            // `due_overdue`, so purging run history never re-fires overdue alerts.
            .where(
              sql<boolean>`NOT (
                scheduled_job_runs.slot_key LIKE 'due_overdue:%'
                AND EXISTS (
                  SELECT 1
                  FROM tasks t
                  WHERE t.deleted_at IS NULL
                    AND t.completed_at IS NULL
                    AND t.due_on IS NOT NULL
                    AND scheduled_job_runs.slot_key = ('due_overdue:' || t.id || ':' || t.due_on)
                )
              )`,
            )
            .orderBy("started_at", "asc")
            .orderBy("id", "asc")
            .limit(capped)
            .execute(),
        mapError,
        assertActive,
      );
      if (ids.length === 0) return 0;
      let deleted = 0;
      for (let i = 0; i < ids.length; i += IN_CLAUSE_BATCH_SIZE) {
        const chunk = ids.slice(i, i + IN_CLAUSE_BATCH_SIZE).map((r) => r.id);
        const res = await runQuery(
          () =>
            executor
              .deleteFrom("scheduled_job_runs")
              .where("id", "in", chunk)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        deleted += Number(res.numDeletedRows ?? 0);
      }
      return deleted;
    },
  };

  const mapPublishedRuleRevisionRow = (
    row: ProodDatabase["published_rule_revisions"],
  ): PublishedRuleRevisionRecord => ({
    id: row.id as PublishedRuleRevisionId,
    workspaceId: row.workspace_id as WorkspaceId,
    ruleId: row.rule_id,
    revision: Number(row.revision),
    schemaKind: row.schema_kind as PublishedRuleSchemaKind,
    definitionJson: row.definition_json,
    contentDigest: row.content_digest,
    testsJson: row.tests_json,
    publishedBy: row.published_by as UserId,
    publishedAt: row.published_at,
  });

  const publishedRules: PublishedRuleRepository = {
    async lockForPublish(
      workspaceId: WorkspaceId,
      ruleId: string,
    ): Promise<void> {
      if (driver === "postgres") {
        await runQuery(
          () =>
            sql`SELECT pg_advisory_xact_lock(hashtext(${workspaceId}), hashtext(${ruleId}))`.execute(
              executor,
            ),
          mapError,
          assertActive,
        );
      }
    },

    async insertIfAbsent(
      input: CreatePublishedRuleRevisionInput,
    ): Promise<PublishedRuleRevisionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("published_rule_revisions")
            .values({
              id: input.id,
              workspace_id: input.workspaceId,
              rule_id: input.ruleId,
              revision: input.revision,
              schema_kind: input.schemaKind,
              definition_json: input.definitionJson,
              content_digest: input.contentDigest,
              tests_json: input.testsJson,
              published_by: input.publishedBy,
              published_at: input.publishedAt,
            })
            .onConflict((oc) =>
              oc.columns(["workspace_id", "rule_id", "revision"]).doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapPublishedRuleRevisionRow(row) : null;
    },

    async findByWorkspaceAndKey(
      workspaceId: WorkspaceId,
      ruleId: string,
      revision: number,
    ): Promise<PublishedRuleRevisionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("published_rule_revisions")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("rule_id", "=", ruleId)
            .where("revision", "=", revision)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapPublishedRuleRevisionRow(row) : null;
    },

    async findLatestByWorkspaceAndRuleId(
      workspaceId: WorkspaceId,
      ruleId: string,
    ): Promise<PublishedRuleRevisionRecord | null> {
      const row = await runQuery(
        () =>
          executor
            .selectFrom("published_rule_revisions")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("rule_id", "=", ruleId)
            .orderBy("revision", "desc")
            .limit(1)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row ? mapPublishedRuleRevisionRow(row) : null;
    },

    async listByWorkspaceAndRuleId(
      workspaceId: WorkspaceId,
      ruleId: string,
    ): Promise<PublishedRuleRevisionRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom("published_rule_revisions")
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .where("rule_id", "=", ruleId)
            .orderBy("revision", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(mapPublishedRuleRevisionRow);
    },
  };

  return {
    automation,
    workflowDeliveries,
    workflowCommands,
    schedules,
    publishedRules,
  };
}
