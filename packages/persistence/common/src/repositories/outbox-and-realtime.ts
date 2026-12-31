import { checkTime, prepareReplayKey, readReplayWindow, validateReplayTime } from "../replay-policy.js";
import { ReplayRejected } from "@prood/domain";
import { saveActivity } from "../task-activity.js";
import { archiveAudit } from "./retention.js";
import { auditProjection, auditTarget } from "../audit-projection.js";
import { businessEvents, businessSnapshot } from "../business-events.js";
import { type KyselyRepoContext, runQuery, toOutboxEventRecord } from "./shared.js";
import { indexTimelineEvents } from "../timeline-index.js";
import { sql } from "kysely";
import type {
  AppendOutboxEventInput,
  AppendRealtimeEventInput,
  ClaimOutboxInput,
  CreateIdempotencyRecordInput,
  IdempotencyRecord,
  IdempotencyRepository,
  MarkOutboxDeliveredInput,
  MarkOutboxRetryInput,
  OutboxEventRecord,
  OutboxQueueStats,
  OutboxRepository,
  PostgresTxidHealth,
  RealtimeEventRecord,
  RealtimeEventsRepository,
  RealtimeHeadState,
  RealtimeSnapshotState,
  RenewOutboxLeaseInput,
} from "@prood/application";
import type {
  EventId,
  ProjectId,
  UserId,
  WorkspaceId,
} from "@prood/domain";
import type { IdempotencyRecordTable } from "../schema.js";

function toIdempotencyRecord(row: import("kysely").Selectable<IdempotencyRecordTable>): IdempotencyRecord {
  return {
    actorUserId: row.actor_user_id as UserId,
    operation: row.operation,
    idempotencyKey: row.idempotency_key,
    requestFingerprint: row.request_fingerprint,
    workspaceId: row.workspace_id as WorkspaceId | null,
    projectId: row.project_id as ProjectId | null,
    targetType: row.target_type,
    targetId: row.target_id,
    responseJson: row.response_json,
    createdAt: row.created_at,
  };
}

export function createOutboxAndRealtimeRepositories(ctx: KyselyRepoContext) {
  const { executor, mapError, assertActive, driver } = ctx;
  const outbox: OutboxRepository = {
    async append(input: AppendOutboxEventInput): Promise<OutboxEventRecord> {
      const split = ctx.schemaCapabilities?.hasBusinessEvents !== false;
      const original = JSON.stringify(input.payload);
      const projected = split ? JSON.stringify(auditProjection(input.payload, input.eventType)) : original;
      const row = await runQuery(
        () =>
          executor
            .insertInto("outbox_events")
            .values({
              id: input.id,
              event_id: input.eventId,
              schema_version: input.schemaVersion,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              event_type: input.eventType,
              action: input.action,
              outcome: input.outcome,
              actor_user_id: input.actorUserId,
              actor_type: input.actorType,
              channel: input.channel,
              target_type: input.targetType,
              target_id: split ? auditTarget(input.targetId, input.eventType) : input.targetId,
              reason_code: input.reasonCode,
              payload_json: projected,
              occurred_at: input.occurredAt,
              delivery_status: "pending",
              attempts: 0,
              lease_owner: null,
              lease_expires_at: null,
              next_attempt_at: input.occurredAt,
              delivered_at: null,
              last_error: null,
              created_at: input.occurredAt,
            })
            .returningAll()
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      const snapshot = split && businessSnapshot(input.eventType, row.event_id, input.targetId,
        input.payload, original, projected);
      if (snapshot) {
        await runQuery(() => executor.insertInto("business_event_data")
          .values(snapshot).execute(), mapError, assertActive);
      }
      // On an explicitly older migration target, v57 will backfill these rows.
      if (ctx.schemaCapabilities?.hasTaskTimelineIndex !== false) {
        await runQuery(async () => {
          const event = { ...row, payload_json: snapshot ? snapshot.snapshot_json : row.payload_json };
          const activity = ctx.schemaCapabilities?.hasTaskActivity === false
            ? event : await saveActivity(executor, event);
          if (activity) await indexTimelineEvents(executor, [activity]);
        }, mapError, assertActive);
      }
      // In-transaction routing needs the full business event. The audit
      // worker reads its own projection later via claimNext.
      return toOutboxEventRecord({ ...row, target_id: input.targetId, payload_json: original });
    },

    async listByWorkspace(
      workspaceId: WorkspaceId,
    ): Promise<OutboxEventRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom(businessEvents(ctx).as("outbox_events"))
            .selectAll()
            .where("workspace_id", "=", workspaceId)
            .orderBy("occurred_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toOutboxEventRecord);
    },

    async listAll(): Promise<OutboxEventRecord[]> {
      const rows = await runQuery(
        () =>
          executor
            .selectFrom(businessEvents(ctx).as("outbox_events"))
            .selectAll()
            .orderBy("occurred_at", "asc")
            .orderBy("id", "asc")
            .execute(),
        mapError,
        assertActive,
      );
      return rows.map(toOutboxEventRecord);
    },

    async claimNext(input: ClaimOutboxInput): Promise<OutboxEventRecord[]> {
      const limit = Math.max(1, Math.min(500, Math.trunc(input.limit ?? 1)));
      const nowIso = input.nowIso;
      const candidates = await runQuery(
        () => {
          let query = executor
            .selectFrom("outbox_events")
            .selectAll()
            .where((eb) =>
              eb.or([
                eb.and([
                  eb("delivery_status", "=", "pending"),
                  eb("next_attempt_at", "<=", nowIso),
                ]),
                eb.and([
                  eb("delivery_status", "=", "leased"),
                  eb("lease_expires_at", "is not", null),
                  eb("lease_expires_at", "<=", nowIso),
                ]),
              ]),
            )
            .orderBy("next_attempt_at", "asc")
            .orderBy("id", "asc")
            .limit(limit);
          if (driver === "postgres") {
            query = query.forUpdate().skipLocked();
          }
          return query.execute();
        },
        mapError,
        assertActive,
      );
      if (candidates.length === 0) {
        return [];
      }

      const ids = candidates.map((row) => row.id);
      const updated = await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              delivery_status: "leased",
              lease_owner: input.leaseOwner,
              lease_expires_at: input.leaseExpiresAt,
              attempts: sql<number>`attempts + 1`,
            })
            .where("id", "in", ids)
            .returningAll()
            .execute(),
        mapError,
        assertActive,
      );
      const order = new Map(ids.map((id, index) => [id, index]));
      return updated
        .map(toOutboxEventRecord)
        .sort((a, b) => (order.get(a.id) ?? 0) - (order.get(b.id) ?? 0));
    },

    async renewLease(input: RenewOutboxLeaseInput): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              lease_expires_at: input.leaseExpiresAt,
            })
            .where("id", "=", input.id)
            .where("lease_owner", "=", input.leaseOwner)
            .where("delivery_status", "=", "leased")
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async markDelivered(input: MarkOutboxDeliveredInput): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              delivery_status: "delivered",
              delivered_at: input.deliveredAt,
              lease_owner: null,
              lease_expires_at: null,
            })
            .where("id", "=", input.id)
            .where("lease_owner", "=", input.leaseOwner)
            .where("delivery_status", "=", "leased")
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async markRetry(input: MarkOutboxRetryInput): Promise<boolean> {
      const row = await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              delivery_status: input.terminal ? "failed" : "pending",
              lease_owner: null,
              lease_expires_at: null,
              next_attempt_at: input.nextAttemptAt,
              last_error: /^HTTP_[45][0-9]{2}$/.test(input.error) ? input.error : "DELIVERY_FAILED",
            })
            .where("id", "=", input.id)
            .where("lease_owner", "=", input.leaseOwner)
            .where("delivery_status", "=", "leased")
            .returning("id")
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return row !== undefined;
    },

    async getQueueStats(nowIso: string): Promise<OutboxQueueStats> {
      const res = await runQuery(
        () =>
          sql<{
            pending: number | string;
            leased: number | string;
            expired_leases: number | string;
            failed: number | string;
            delivered: number | string;
            oldest_undelivered_at: string | null;
          }>`
            SELECT
              COALESCE(SUM(CASE WHEN delivery_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN delivery_status = 'leased' THEN 1 ELSE 0 END), 0) AS leased,
              COALESCE(SUM(CASE WHEN delivery_status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso} THEN 1 ELSE 0 END), 0) AS expired_leases,
              COALESCE(SUM(CASE WHEN delivery_status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
              COALESCE(SUM(CASE WHEN delivery_status = 'delivered' THEN 1 ELSE 0 END), 0) AS delivered,
              MIN(CASE WHEN delivery_status IN ('pending', 'leased', 'failed') THEN occurred_at ELSE NULL END) AS oldest_undelivered_at
            FROM outbox_events
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0];
      const oldest = row?.oldest_undelivered_at ?? null;
      const nowMs = Date.parse(nowIso);
      const oldestMs = oldest !== null ? Date.parse(oldest) : Number.NaN;
      const ageSeconds =
        oldest !== null && Number.isFinite(nowMs) && Number.isFinite(oldestMs)
          ? Math.max(0, Math.floor((nowMs - oldestMs) / 1000))
          : null;
      return {
        pending: Number(row?.pending ?? 0),
        leased: Number(row?.leased ?? 0),
        expiredLeases: Number(row?.expired_leases ?? 0),
        failed: Number(row?.failed ?? 0),
        delivered: Number(row?.delivered ?? 0),
        oldestUndeliveredOccurredAt: oldest,
        oldestUndeliveredAgeSeconds: ageSeconds,
      };
    },

    async getUndeliveredBacklogStats(nowIso: string) {
      const res = await runQuery(
        () =>
          sql<{
            pending: number | string;
            leased: number | string;
            failed: number | string;
            oldest_undelivered_at: string | null;
          }>`
            SELECT
              COALESCE(SUM(CASE WHEN delivery_status = 'pending' THEN 1 ELSE 0 END), 0) AS pending,
              COALESCE(SUM(CASE WHEN delivery_status = 'leased' THEN 1 ELSE 0 END), 0) AS leased,
              COALESCE(SUM(CASE WHEN delivery_status = 'failed' THEN 1 ELSE 0 END), 0) AS failed,
              MIN(occurred_at) AS oldest_undelivered_at
            FROM outbox_events
            WHERE delivery_status IN ('pending', 'leased', 'failed')
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0];
      const pending = Number(row?.pending ?? 0);
      const leased = Number(row?.leased ?? 0);
      const failed = Number(row?.failed ?? 0);
      const oldest = row?.oldest_undelivered_at ?? null;
      const nowMs = Date.parse(nowIso);
      const oldestMs = oldest !== null ? Date.parse(oldest) : Number.NaN;
      const ageSeconds =
        oldest !== null && Number.isFinite(nowMs) && Number.isFinite(oldestMs)
          ? Math.max(0, Math.floor((nowMs - oldestMs) / 1000))
          : null;
      return {
        pending,
        leased,
        failed,
        undelivered: pending + leased + failed,
        oldestUndeliveredOccurredAt: oldest,
        oldestUndeliveredAgeSeconds: ageSeconds,
      };
    },

    async purgeDeliveredBefore(
      beforeIso: string,
      limit?: number,
    ): Promise<number> {
      const bounded =
        limit === undefined
          ? undefined
          : Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return 0;
      }
      const limitClause =
        bounded === undefined ? sql`` : sql`LIMIT ${bounded}`;
      const candidates = sql`delivery_status = 'delivered' AND delivered_at < ${beforeIso}
          ORDER BY delivered_at ASC, id ASC ${limitClause}`;
      await archiveAudit(ctx, candidates);
      // Detect collisions or corrupted copies before permitting cascading deletion.
      // Reuse this comparison in DELETE: READ COMMITTED can see a different
      // candidate batch if a second worker finishes between the statements.
      const verified = sql`EXISTS (
        SELECT 1 FROM retention_audit_archive a WHERE a.event_id=o.event_id
          AND a.occurred_at=o.occurred_at AND a.payload_json=o.payload_json
          AND a.event_type=o.event_type AND a.workspace_id IS NOT DISTINCT FROM o.workspace_id
          AND a.actor_user_id IS NOT DISTINCT FROM o.actor_user_id
          AND a.action=o.action AND a.outcome=o.outcome
          AND a.target_type=o.target_type AND a.target_id IS NOT DISTINCT FROM o.target_id
          AND a.channel=o.channel AND a.reason_code IS NOT DISTINCT FROM o.reason_code
          AND a.schema_version=o.schema_version AND a.actor_type=o.actor_type
          AND a.project_id IS NOT DISTINCT FROM o.project_id
      )`;
      const mismatch = await runQuery(() => sql`
        SELECT 1 FROM (SELECT * FROM outbox_events WHERE ${candidates}) o
        WHERE NOT ${verified} LIMIT 1
      `.execute(executor), mapError, assertActive);
      if (mismatch.rows.length) throw new Error("Audit archive verification failed");
      const res = await runQuery(
        () => sql<{ id: string }>`
          DELETE FROM outbox_events AS o
          WHERE o.id IN (SELECT id FROM outbox_events WHERE ${candidates})
            AND o.delivery_status='delivered' AND o.delivered_at < ${beforeIso}
            AND ${verified}
          RETURNING id
        `.execute(executor),
        mapError,
        assertActive,
      );
      return res.rows.length;
    },
  };

  const idempotency: IdempotencyRepository = {
    async replayWindow() {
      assertActive?.();
      if (ctx.schemaCapabilities?.hasReplayCutover === false) return undefined;
      return readReplayWindow(executor, driver);
    },
    async findByKey(
      actorUserId: UserId,
      operation: string,
      idempotencyKey: string,
    ): Promise<IdempotencyRecord | null> {
      assertActive?.();
      const prepared = await prepareReplayKey(executor, driver, operation, idempotencyKey, ctx.schemaCapabilities?.hasReplayCutover);
      const row = await runQuery(
        () =>
          executor
            .selectFrom("idempotency_records")
            .selectAll()
            .where("actor_user_id", "=", actorUserId)
            .where("operation", "=", operation)
            .where("idempotency_key", "=", prepared.key)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (prepared.legacy) checkTime(prepared.legacy, idempotencyKey, row?.created_at);
      if ((prepared.window || prepared.legacy) && row?.request_fingerprint === "purged") {
        throw new ReplayRejected("REPLAY_INVALIDATED");
      }
      return row ? toIdempotencyRecord({ ...row, idempotency_key: idempotencyKey }) : null;
    },

    async createIfAbsent(
      input: CreateIdempotencyRecordInput,
    ): Promise<IdempotencyRecord | null> {
      assertActive?.();
      const prepared = await prepareReplayKey(executor, driver, input.operation, input.idempotencyKey, ctx.schemaCapabilities?.hasReplayCutover);
      const legacy = prepared.legacy && checkTime(prepared.legacy, input.idempotencyKey);
      // An upload reservation is not a completed operation. GC needs its key until settlement.
      const deadline = input.operation === "attachment.upload" ? undefined : prepared.window ?? legacy ?? input.replayWindow;
      const row = await runQuery(
        () =>
          executor
            .insertInto("idempotency_records")
            .values({
              ...(deadline ? {
                replay_expires_at: new Date(deadline.expiresAtMs).toISOString(),
                replay_retain_until: new Date(deadline.retainUntilMs).toISOString(),
              } : {}),
              actor_user_id: input.actorUserId,
              operation: input.operation,
              idempotency_key: prepared.key,
              request_fingerprint: input.requestFingerprint,
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              target_type: input.targetType,
              target_id: input.targetId,
              response_json: input.responseJson,
              created_at: prepared.legacy ? new Date(prepared.legacy.dbNowMs).toISOString() : input.createdAt,
            })
            .onConflict((oc) =>
              oc
                .columns(["actor_user_id", "operation", "idempotency_key"])
                .doNothing(),
            )
            .returningAll()
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (prepared.window || prepared.legacy) await validateReplayTime(executor, driver, prepared.timeKey ?? input.idempotencyKey);
      return row ? toIdempotencyRecord({ ...row, idempotency_key: input.idempotencyKey }) : null;
    },

    async deleteByKey(
      actorUserId: UserId,
      operation: string,
      idempotencyKey: string,
    ): Promise<boolean> {
      const result = await runQuery(
        () =>
          executor
            .deleteFrom("idempotency_records")
            .where("actor_user_id", "=", actorUserId)
            .where("operation", "=", operation)
            .where("idempotency_key", "=", idempotencyKey)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      return Number(result.numDeletedRows) > 0;
    },

    async updateResponse(
      actorUserId: UserId,
      operation: string,
      idempotencyKey: string,
      responseJson: string,
    ): Promise<boolean> {
      const prepared = await prepareReplayKey(executor, driver, operation, idempotencyKey, ctx.schemaCapabilities?.hasReplayCutover);
      const deadline = prepared.window ?? (prepared.legacy && checkTime(prepared.legacy, idempotencyKey));
      const result = await runQuery(
        () =>
          executor
            .updateTable("idempotency_records")
            .set({ response_json: responseJson, ...(deadline ? {
              replay_expires_at: new Date(deadline.expiresAtMs).toISOString(),
              replay_retain_until: new Date(deadline.retainUntilMs).toISOString(),
            } : {}) })
            .where("actor_user_id", "=", actorUserId)
            .where("operation", "=", operation)
            .where("idempotency_key", "=", prepared.key)
            .executeTakeFirst(),
        mapError,
        assertActive,
      );
      if (prepared.window || prepared.legacy) await validateReplayTime(executor, driver, prepared.timeKey ?? idempotencyKey);
      return Number(result.numUpdatedRows) > 0;
    },
  };
  function toRealtimeEventRecord(row: {
    seq: number | string;
    txid: string;
    workspace_id: string;
    project_id: string | null;
    event_id: string;
    event_type: string;
    target_type: string;
    target_id: string | null;
    payload_json: string;
    occurred_at: string;
    created_at: string;
  }): RealtimeEventRecord {
    let payload: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(row.payload_json) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        payload = parsed as Record<string, unknown>;
      }
    } catch {
      payload = {};
    }
    return {
      seq: Number(row.seq),
      txid: String(row.txid),
      workspaceId: row.workspace_id as WorkspaceId,
      projectId: row.project_id as ProjectId | null,
      eventId: row.event_id as EventId,
      eventType: row.event_type,
      targetType: row.target_type,
      targetId: row.target_id,
      payload,
      occurredAt: row.occurred_at,
      createdAt: row.created_at,
    };
  }

  function compareRealtimePosition(
    aTxid: bigint,
    aSeq: number,
    bTxid: bigint,
    bSeq: number,
  ): number {
    if (aTxid !== bTxid) {
      return aTxid < bTxid ? -1 : 1;
    }
    return aSeq - bSeq;
  }

  const realtimeEvents: RealtimeEventsRepository = {
    async append(input: AppendRealtimeEventInput): Promise<RealtimeEventRecord> {
      const row = await runQuery(
        () =>
          executor
            .insertInto("realtime_events")
            .values({
              workspace_id: input.workspaceId,
              project_id: input.projectId,
              event_id: input.eventId,
              event_type: input.eventType,
              target_type: input.targetType,
              target_id: input.targetId,
              payload_json: JSON.stringify(input.payload),
              occurred_at: input.occurredAt,
              created_at: input.createdAt,
            })
            .returning([
              "seq",
              sql<string>`CAST(txid AS TEXT)`.as("txid"),
              "workspace_id",
              "project_id",
              "event_id",
              "event_type",
              "target_type",
              "target_id",
              "payload_json",
              "occurred_at",
              "created_at",
            ])
            .executeTakeFirstOrThrow(),
        mapError,
        assertActive,
      );
      if (driver === "postgres") {
        // Issued in the same transaction as the insert so PG delivers the
        // notification only after commit. The payload is the workspace id.
        await runQuery(
          () =>
            sql`SELECT pg_notify('prood_realtime', ${input.workspaceId})`.execute(
              executor,
            ),
          mapError,
          assertActive,
        );
      }
      return toRealtimeEventRecord(row);
    },

    async readHeadState(_workspaceId: WorkspaceId): Promise<RealtimeHeadState> {
      if (driver !== "postgres") {
        const retention = await runQuery(
          async () => {
            const row = await executor
              .selectFrom("realtime_retention_state")
              .select(["pruned_through_txid", "pruned_through_seq", "epoch"])
              .where("id", "=", 1)
              .executeTakeFirst();
            const maxSeqRes = await sql<{ max_seq: number | string }>`
              SELECT COALESCE(MAX(seq), 0) AS max_seq FROM realtime_events
            `.execute(executor);
            return {
              prunedThroughTxid: String(row?.pruned_through_txid ?? "0"),
              prunedThroughSeq: Number(row?.pruned_through_seq ?? 0),
              epoch: String(row?.epoch ?? ""),
              rawMaxSeq: Number(maxSeqRes.rows[0]?.max_seq ?? 0),
            };
          },
          mapError,
          assertActive,
        );
        const retentionState = {
          prunedThroughTxid: retention.prunedThroughTxid,
          prunedThroughSeq: retention.prunedThroughSeq,
          epoch: retention.epoch,
        };
        return {
          driver,
          maxSeq: Math.max(retention.rawMaxSeq, retentionState.prunedThroughSeq),
          retention: retentionState,
        };
      }

      const res = await runQuery(
        () =>
          sql<{
            max_seq: number | string;
            max_txid: string;
            xmax: string;
            pruned_through_txid: string;
            pruned_through_seq: number | string;
            epoch: string;
          }>`
            WITH snap AS (
              SELECT pg_current_snapshot() AS s
            ),
            ret AS (
              SELECT pruned_through_txid, pruned_through_seq, epoch
              FROM realtime_retention_state
              WHERE id = 1
            )
            SELECT
              COALESCE((SELECT MAX(seq) FROM realtime_events), 0) AS max_seq,
              COALESCE((SELECT MAX(txid)::text FROM realtime_events), '0') AS max_txid,
              pg_snapshot_xmax(s)::text AS xmax,
              COALESCE((SELECT pruned_through_txid::text FROM ret), '0') AS pruned_through_txid,
              COALESCE((SELECT pruned_through_seq FROM ret), 0) AS pruned_through_seq,
              COALESCE((SELECT epoch FROM ret), '') AS epoch
            FROM snap
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0]!;
      const retention = {
        prunedThroughTxid: String(row.pruned_through_txid ?? "0"),
        prunedThroughSeq: Number(row.pruned_through_seq ?? 0),
        epoch: String(row.epoch ?? ""),
      };
      return {
        driver,
        maxSeq: Math.max(Number(row.max_seq ?? 0), retention.prunedThroughSeq),
        retention,
        pgMaxTxid: String(row.max_txid ?? "0"),
        pgXmax: String(row.xmax),
      };
    },

    async checkPostgresTxidHealth(): Promise<PostgresTxidHealth> {
      if (driver !== "postgres") {
        return { ok: true, driver, maxTxid: "0", xmax: "0" };
      }
      const res = await runQuery(
        () =>
          sql<{ max_txid: string; xmax: string }>`
            SELECT
              COALESCE((SELECT MAX(txid)::text FROM realtime_events), '0') AS max_txid,
              pg_snapshot_xmax(pg_current_snapshot())::text AS xmax
          `.execute(executor),
        mapError,
        assertActive,
      );
      const row = res.rows[0]!;
      const maxTxid = String(row.max_txid ?? "0");
      const xmax = String(row.xmax);
      if (maxTxid === "0") {
        return { ok: true, driver, maxTxid, xmax };
      }
      return {
        ok: BigInt(maxTxid) < BigInt(xmax),
        driver,
        maxTxid,
        xmax,
      };
    },

    async readSnapshotState(_workspaceId: WorkspaceId): Promise<RealtimeSnapshotState> {
      if (driver !== "postgres") {
        const retentionRow = await runQuery(
          () =>
            executor
              .selectFrom("realtime_retention_state")
              .select(["pruned_through_txid", "pruned_through_seq", "epoch"])
              .where("id", "=", 1)
              .executeTakeFirst(),
          mapError,
          assertActive,
        );
        const retention = {
          prunedThroughTxid: String(retentionRow?.pruned_through_txid ?? "0"),
          prunedThroughSeq: Number(retentionRow?.pruned_through_seq ?? 0),
          epoch: String(retentionRow?.epoch ?? ""),
        };

        const maxSeqRes = await runQuery(
          () =>
            sql<{ max_seq: number | string }>`
              SELECT COALESCE(MAX(seq), 0) AS max_seq FROM realtime_events
            `.execute(executor),
          mapError,
          assertActive,
        );
        const maxSeq = Math.max(
          Number(maxSeqRes.rows[0]?.max_seq ?? 0),
          retention.prunedThroughSeq,
        );

        return {
          driver,
          xmin: "0",
          xmax: "0",
          maxSeq,
          activeXips: [],
          retention,
        };
      }

      // Single-statement CTE reads pg_current_snapshot(), MAX(seq), and
      // realtime_retention_state under one PostgreSQL MVCC snapshot so a
      // concurrent prune cannot race ahead of the snapshot bounds.
      const snapRes = await runQuery(
        () =>
          sql<{
            xmin: string;
            xmax: string;
            active_xips: string[] | null;
            max_seq: number | string;
            pruned_through_txid: string;
            pruned_through_seq: number | string;
            epoch: string;
          }>`
            WITH snap AS (
              SELECT pg_current_snapshot() AS s
            ),
            ret AS (
              SELECT pruned_through_txid, pruned_through_seq, epoch
              FROM realtime_retention_state
              WHERE id = 1
            )
            SELECT
              pg_snapshot_xmin(s)::text AS xmin,
              pg_snapshot_xmax(s)::text AS xmax,
              COALESCE(
                (SELECT array_agg(x::text ORDER BY x) FROM pg_snapshot_xip(s) AS x),
                ARRAY[]::text[]
              ) AS active_xips,
              COALESCE((SELECT MAX(seq) FROM realtime_events), 0) AS max_seq,
              COALESCE((SELECT pruned_through_txid::text FROM ret), '0') AS pruned_through_txid,
              COALESCE((SELECT pruned_through_seq FROM ret), 0) AS pruned_through_seq,
              COALESCE((SELECT epoch FROM ret), '') AS epoch
            FROM snap
          `.execute(executor),
        mapError,
        assertActive,
      );
      const first = snapRes.rows[0]!;
      const rawXips = first.active_xips;
      const retention = {
        prunedThroughTxid: String(first.pruned_through_txid ?? "0"),
        prunedThroughSeq: Number(first.pruned_through_seq ?? 0),
        epoch: String(first.epoch ?? ""),
      };

      return {
        driver,
        xmin: String(first.xmin),
        xmax: String(first.xmax),
        maxSeq: Math.max(Number(first.max_seq ?? 0), retention.prunedThroughSeq),
        activeXips: Array.isArray(rawXips) ? rawXips.map(String) : [],
        retention,
      };
    },

    async listAfterPosition(input): Promise<{
      snapshot: RealtimeSnapshotState;
      events: RealtimeEventRecord[];
    }> {
      const limit = Math.max(1, Math.min(500, Math.trunc(input.limit)));

      if (driver !== "postgres") {
        const snapshot = await realtimeEvents.readSnapshotState(input.workspaceId);
        const res = await runQuery(
          () =>
            executor
              .selectFrom("realtime_events")
              .select([
                "seq",
                sql<string>`CAST(txid AS TEXT)`.as("txid"),
                "workspace_id",
                "project_id",
                "event_id",
                "event_type",
                "target_type",
                "target_id",
                "payload_json",
                "occurred_at",
                "created_at",
              ])
              .where("workspace_id", "=", input.workspaceId)
              .where("seq", ">", input.watermarkSeq)
              .orderBy("seq", "asc")
              .limit(limit)
              .execute(),
          mapError,
          assertActive,
        );
        return { snapshot, events: res.map(toRealtimeEventRecord) };
      }

      const pendingClauses = input.pendingTxids.map(
        (entry) =>
          sql`(e.txid = CAST(${entry.txid} AS xid8) AND e.seq > ${Math.max(0, Math.trunc(entry.afterSeq))})`,
      );
      const positionFilter =
        pendingClauses.length > 0
          ? sql`(
              e.txid > CAST(${input.watermarkTxid} AS xid8)
              OR (e.txid = CAST(${input.watermarkTxid} AS xid8) AND e.seq > ${Math.max(0, Math.trunc(input.watermarkSeq))})
              OR ${sql.join(pendingClauses, sql` OR `)}
            )`
          : sql`(
              e.txid > CAST(${input.watermarkTxid} AS xid8)
              OR (e.txid = CAST(${input.watermarkTxid} AS xid8) AND e.seq > ${Math.max(0, Math.trunc(input.watermarkSeq))})
            )`;

      // Single-statement CTE guarantees `pg_current_snapshot()` (xmin, xmax, active_xips),
      // `realtime_retention_state`, and `realtime_events` visibility share one MVCC snapshot.
      const res = await runQuery(
        () =>
          sql<{
            xmin: string;
            xmax: string;
            active_xips: string[] | null;
            max_seq: number | string;
            max_txid: string;
            pruned_through_txid: string;
            pruned_through_seq: number | string;
            epoch: string;
            seq: number | string | null;
            txid: string | null;
            workspace_id: string | null;
            project_id: string | null;
            event_id: string | null;
            event_type: string | null;
            target_type: string | null;
            target_id: string | null;
            payload_json: string | null;
            occurred_at: string | null;
            created_at: string | null;
          }>`
            WITH snap AS (
              SELECT pg_current_snapshot() AS s
            ),
            ret AS (
              SELECT pruned_through_txid, pruned_through_seq, epoch
              FROM realtime_retention_state
              WHERE id = 1
            ),
            meta AS (
              SELECT
                pg_snapshot_xmin(s)::text AS xmin,
                pg_snapshot_xmax(s)::text AS xmax,
                COALESCE(
                  (SELECT array_agg(x::text ORDER BY x) FROM pg_snapshot_xip(s) AS x),
                  ARRAY[]::text[]
                ) AS active_xips,
                COALESCE((SELECT MAX(seq) FROM realtime_events), 0) AS max_seq,
                COALESCE((SELECT MAX(txid)::text FROM realtime_events), '0') AS max_txid,
                COALESCE((SELECT pruned_through_txid::text FROM ret), '0') AS pruned_through_txid,
                COALESCE((SELECT pruned_through_seq FROM ret), 0) AS pruned_through_seq,
                COALESCE((SELECT epoch FROM ret), '') AS epoch
              FROM snap
            ),
            matched AS (
              SELECT
                e.seq,
                e.txid::text AS txid,
                e.workspace_id,
                e.project_id,
                e.event_id,
                e.event_type,
                e.target_type,
                e.target_id,
                e.payload_json,
                e.occurred_at,
                e.created_at
              FROM realtime_events e
              WHERE e.workspace_id = ${input.workspaceId}
                AND ${positionFilter}
              ORDER BY e.txid ASC, e.seq ASC
              LIMIT ${limit}
            )
            SELECT
              meta.xmin,
              meta.xmax,
              meta.active_xips,
              meta.max_seq,
              meta.max_txid,
              meta.pruned_through_txid,
              meta.pruned_through_seq,
              meta.epoch,
              matched.seq,
              matched.txid,
              matched.workspace_id,
              matched.project_id,
              matched.event_id,
              matched.event_type,
              matched.target_type,
              matched.target_id,
              matched.payload_json,
              matched.occurred_at,
              matched.created_at
            FROM meta
            LEFT JOIN matched ON TRUE
            ORDER BY CAST(matched.txid AS xid8) ASC NULLS LAST, matched.seq ASC NULLS LAST
          `.execute(executor),
        mapError,
        assertActive,
      );

      const first = res.rows[0]!;
      const rawXips = first.active_xips;
      const retention = {
        prunedThroughTxid: String(first.pruned_through_txid ?? "0"),
        prunedThroughSeq: Number(first.pruned_through_seq ?? 0),
        epoch: String(first.epoch ?? ""),
      };
      const snapshot: RealtimeSnapshotState = {
        driver,
        xmin: String(first.xmin),
        xmax: String(first.xmax),
        maxSeq: Math.max(Number(first.max_seq ?? 0), retention.prunedThroughSeq),
        activeXips: Array.isArray(rawXips) ? rawXips.map(String) : [],
        retention,
        pgMaxTxid: String(first.max_txid ?? "0"),
      };
      const events = res.rows
        .filter(
          (row): row is typeof row & {
            seq: number | string;
            txid: string;
            workspace_id: string;
            event_id: string;
            event_type: string;
            target_type: string;
            payload_json: string;
            occurred_at: string;
            created_at: string;
          } => row.seq !== null,
        )
        .map(toRealtimeEventRecord);
      return { snapshot, events };
    },

    async prune(input): Promise<{
      deletedCount: number;
      prunedThroughTxid: string;
      prunedThroughSeq: number;
    }> {
      const stateQuery =
        driver === "postgres"
          ? sql<{ pruned_through_txid: string; pruned_through_seq: number | string }>`
              SELECT pruned_through_txid, pruned_through_seq
              FROM realtime_retention_state
              WHERE id = 1
              FOR UPDATE
            `
          : sql<{ pruned_through_txid: string; pruned_through_seq: number | string }>`
              SELECT pruned_through_txid, pruned_through_seq
              FROM realtime_retention_state
              WHERE id = 1
            `;
      const currentStateRes = await runQuery(
        () => stateQuery.execute(executor),
        mapError,
        assertActive,
      );
      let bestTxid = BigInt(currentStateRes.rows[0]?.pruned_through_txid ?? "0");
      let bestSeq = Number(currentStateRes.rows[0]?.pruned_through_seq ?? 0);
      let deletedCount = 0;

      const considerDeleted = (rows: Array<{ txid: string; seq: number | string }>) => {
        deletedCount += rows.length;
        for (const row of rows) {
          const rTxid = BigInt(row.txid);
          const rSeq = Number(row.seq);
          if (compareRealtimePosition(rTxid, rSeq, bestTxid, bestSeq) > 0) {
            bestTxid = rTxid;
            bestSeq = rSeq;
          }
        }
      };

      if (input.beforeCreatedAt !== undefined) {
        const res = await runQuery(
          () =>
            driver === "postgres"
              ? sql<{ seq: number | string; txid: string }>`
                  DELETE FROM realtime_events
                  WHERE created_at < ${input.beforeCreatedAt}
                    AND txid < pg_snapshot_xmin(pg_current_snapshot())
                  RETURNING seq, txid::text AS txid
                `.execute(executor)
              : sql<{ seq: number | string; txid: string }>`
                  DELETE FROM realtime_events
                  WHERE created_at < ${input.beforeCreatedAt}
                  RETURNING seq, CAST(txid AS TEXT) AS txid
                `.execute(executor),
          mapError,
          assertActive,
        );
        considerDeleted(res.rows);
      }

      if (input.keepLast !== undefined) {
        const keep = Math.max(0, Math.trunc(input.keepLast));
        const res = await runQuery(
          () =>
            driver === "postgres"
              ? sql<{ seq: number | string; txid: string }>`
                  WITH preserved AS (
                    SELECT seq
                    FROM realtime_events
                    ORDER BY txid DESC, seq DESC
                    LIMIT ${keep}
                  )
                  DELETE FROM realtime_events
                  WHERE txid < pg_snapshot_xmin(pg_current_snapshot())
                    AND seq NOT IN (SELECT seq FROM preserved)
                  RETURNING seq, txid::text AS txid
                `.execute(executor)
              : sql<{ seq: number | string; txid: string }>`
                  WITH preserved AS (
                    SELECT seq
                    FROM realtime_events
                    ORDER BY seq DESC
                    LIMIT ${keep}
                  )
                  DELETE FROM realtime_events
                  WHERE seq NOT IN (SELECT seq FROM preserved)
                  RETURNING seq, CAST(txid AS TEXT) AS txid
                `.execute(executor),
          mapError,
          assertActive,
        );
        considerDeleted(res.rows);
      }

      if (deletedCount > 0) {
        await runQuery(
          () =>
            executor
              .updateTable("realtime_retention_state")
              .set({
                pruned_through_txid: bestTxid.toString(),
                pruned_through_seq: bestSeq,
                updated_at: input.nowIso,
              })
              .where("id", "=", 1)
              .execute(),
          mapError,
          assertActive,
        );
      }

      return {
        deletedCount,
        prunedThroughTxid: bestTxid.toString(),
        prunedThroughSeq: bestSeq,
      };
    },

    async rotateEpoch(epoch: string, nowIso: string): Promise<void> {
      await runQuery(
        () => executor.deleteFrom("realtime_events").execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("realtime_retention_state")
            .set({
              pruned_through_txid: "0",
              pruned_through_seq: 0,
              epoch,
              updated_at: nowIso,
            })
            .where("id", "=", 1)
            .execute(),
        mapError,
        assertActive,
      );
    },

    async finalizeRestore(epoch: string, nowIso: string): Promise<void> {
      // 1. Drop all realtime history, reset the retention cursor, and publish a
      //    fresh epoch so every SSE cursor is forced to resync.
      await realtimeEvents.rotateEpoch(epoch, nowIso);

      // 2. Release stale worker leases captured in live backups across all
      //    leased queues and finalize interrupted AI in-flight reservations so
      //    restored instances resume immediately without waiting for lease expiry.
      await runQuery(
        () =>
          executor
            .updateTable("outbox_events")
            .set({
              delivery_status: "pending",
              lease_owner: null,
              lease_expires_at: null,
            })
            .where("delivery_status", "=", "leased")
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("automation_deliveries")
            .set({
              // A snapshot taken after POST cannot prove non-acceptance.
              dispatch_uncertain: sql<number>`CASE WHEN lease_token IS NOT NULL THEN 1 ELSE dispatch_uncertain END`,
              lease_token: null,
              lease_expires_at: null,
            })
            .where("run_id", "is", null)
            .where((eb) =>
              eb.or([
                eb("lease_token", "is not", null),
                eb("lease_expires_at", "is not", null),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("workflow_deliveries")
            .set({
              lease_token: null,
              lease_expires_at_ms: null,
            })
            .where("confirmed_at", "is", null)
            .where((eb) =>
              eb.or([
                eb("lease_token", "is not", null),
                eb("lease_expires_at_ms", "is not", null),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("scheduled_jobs")
            .set({
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
            })
            .where((eb) =>
              eb.or([
                eb("lease_owner", "is not", null),
                eb("lease_token", "is not", null),
                eb("lease_expires_at", "is not", null),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              delivery_status: "pending",
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: nowIso,
            })
            .where("delivery_status", "=", "leased")
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("email_notifications")
            .set({
              lease_owner: null,
              lease_token: null,
              lease_expires_at: null,
              updated_at: nowIso,
            })
            .where("delivery_status", "=", "digest_pending")
            .where((eb) =>
              eb.or([
                eb("lease_owner", "is not", null),
                eb("lease_token", "is not", null),
                eb("lease_expires_at", "is not", null),
              ]),
            )
            .execute(),
        mapError,
        assertActive,
      );
      await runQuery(
        () =>
          executor
            .updateTable("ai_execution_logs")
            .set({
              outcome: "failed",
              error_code: "RESTORE_INTERRUPTED",
              lease_expires_at: null,
            })
            .where("outcome", "=", "in_progress")
            .execute(),
        mapError,
        assertActive,
      );
    },
  };

  return {
    outbox,
    idempotency,
    realtimeEvents,
  };
}
