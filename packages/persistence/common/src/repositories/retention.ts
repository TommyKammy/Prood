import {
  emptyExpiredAuthPurgeResult,
  type AttachmentGcBacklogCutoffs,
  type AuditArchivePurgeResult,
  type ExpiredAuthPurgeResult,
  type RetentionCutoffs,
  type RetentionPreview,
  type RetentionRepository,
  type TransientPurgeResult,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import { sql, type RawBuilder } from "kysely";
import { collectReplayReceipts, replayBacklog as readReplayBacklog } from "../replay-policy.js";
import { runQuery, type KyselyRepoContext } from "./shared.js";

function agedWith(column: RawBuilder<unknown>, cutoff: string, leapStart: string | null, leapEnd: string | null) {
  return sql`(${column} <= ${cutoff} OR COALESCE(${column} BETWEEN ${leapStart} AND ${leapEnd}, FALSE))`;
}

const STRICT_AUTH_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(Z|[+-](\d{2}):(\d{2}))?$/;

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  return month === 4 || month === 6 || month === 9 || month === 11 ? 30 : 31;
}

/**
 * Strictly parses an ISO-8601 / RFC3339-style timestamp string into UTC epoch
 * milliseconds, rejecting year 0000, date-only/time-only strings, invalid
 * calendar dates (e.g. 2026-02-29), and offsets beyond ±15:59.
 */
function parseStrictAuthTimestampMs(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const m = STRICT_AUTH_TIMESTAMP_RE.exec(raw);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);
  if (year < 1 || month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  const rawFrac = m[7] ?? "";
  const fracMs =
    (rawFrac ? Number(rawFrac.slice(0, 3).padEnd(3, "0")) : 0) +
    (rawFrac.length > 3 && /[1-9]/.test(rawFrac.slice(3)) ? 1 : 0);
  let offsetMs = 0;
  const tz = m[8];
  if (tz && tz !== "Z") {
    const offHour = Number(m[9]);
    const offMin = Number(m[10]);
    if (offHour > 15 || offMin > 59) return null;
    const sign = tz.startsWith("-") ? -1 : 1;
    offsetMs = sign * (offHour * 60 + offMin) * 60_000;
  }
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, fracMs) - offsetMs;
  return Number.isFinite(utcMs) ? utcMs : null;
}

function isStrictAuthTimestampExpired(raw: unknown, beforeMs: number): boolean {
  const ms = parseStrictAuthTimestampMs(raw);
  return ms !== null && ms <= beforeMs;
}

export function aged(column: RawBuilder<unknown>, c: RetentionCutoffs) {
  return agedWith(column, c.archiveCutoff, c.archiveLeapStart, c.archiveLeapEnd);
}

export function agedAudit(column: RawBuilder<unknown>, c: RetentionCutoffs) {
  return agedWith(column, c.auditCutoff, c.auditLeapStart, c.auditLeapEnd);
}

// Only projected audit fields, never the business snapshot or transport errors.
const archiveColumns = sql`event_id, schema_version, workspace_id, project_id, event_type,
  action, outcome, actor_user_id, actor_type, channel, target_type, target_id,
  reason_code, payload_json, occurred_at`;

export async function archiveAudit(ctx: KyselyRepoContext, filter: RawBuilder<unknown>) {
  await runQuery(() => sql`
    INSERT INTO retention_audit_archive (${archiveColumns})
    SELECT ${archiveColumns} FROM outbox_events o WHERE ${filter}
    ON CONFLICT(event_id) DO NOTHING
  `.execute(ctx.executor), ctx.mapError, ctx.assertActive);
}

export function buildAttachmentGcBacklogQuery(
  driver: DbDriverKind,
  cutoffs: AttachmentGcBacklogCutoffs,
) {
  // Force SQLite to use attachments_deleted_idx for the soft-deleted branch
  // so fresh un-analyzed DBs do not scan all active ready attachments.
  const deletedIndex =
    driver === "sqlite" ? sql.raw("INDEXED BY attachments_deleted_idx") : sql``;
  return sql<{
    overdueDeleting: string | number;
    overdueExpiredDeleted: string | number;
    overdueExpiredUploading: string | number;
    oldestOverdueAt: string | null;
  }>`
    SELECT
      deleting.cnt AS "overdueDeleting",
      soft_deleted.cnt AS "overdueExpiredDeleted",
      uploading.cnt AS "overdueExpiredUploading",
      (
        SELECT MIN(ts) FROM (
          SELECT deleting.oldest AS ts
          UNION ALL SELECT soft_deleted.oldest AS ts
          UNION ALL SELECT uploading.oldest AS ts
        ) oldest_rows
        WHERE ts IS NOT NULL
      ) AS "oldestOverdueAt"
    FROM
      (SELECT count(*) AS cnt, min(updated_at) AS oldest FROM attachments
        WHERE upload_status = 'deleting' AND updated_at <= ${cutoffs.deletingBefore}) deleting,
      (SELECT count(*) AS cnt, min(deleted_at) AS oldest FROM attachments ${deletedIndex}
        WHERE upload_status = 'ready' AND deleted_at IS NOT NULL AND deleted_at <= ${cutoffs.deletedReadyBefore}) soft_deleted,
      (SELECT count(*) AS cnt, min(created_at) AS oldest FROM attachments
        WHERE upload_status = 'uploading' AND created_at <= ${cutoffs.uploadingBefore}) uploading
  `;
}

export function retentionRepository(ctx: KyselyRepoContext): RetentionRepository {
  const { executor, mapError, assertActive } = ctx;
  const authExpired = (column: RawBuilder<unknown>, beforeIso: string) =>
    ctx.driver === "postgres"
      ? sql`${column} <= ${beforeIso}::timestamptz`
      : sql`(CASE WHEN typeof(${column}) IN ('integer', 'real') THEN (CASE WHEN ${column} > 100000000000 THEN (${column} / 86400000.0) + 2440587.5 ELSE (${column} / 86400.0) + 2440587.5 END) ELSE julianday(${column}) END) <= julianday(${beforeIso})`;
  return {
    async collectReplayReceipts() {
      await runQuery(() => collectReplayReceipts(executor, ctx.driver), mapError, assertActive);
    },
    async replayBacklog() {
      return runQuery(() => readReplayBacklog(executor, ctx.driver), mapError, assertActive);
    },
    async attachmentGcBacklog(cutoffs) {
      const result = await runQuery(
        () => buildAttachmentGcBacklogQuery(ctx.driver, cutoffs).execute(executor),
        mapError,
        assertActive,
      );
      const row = result.rows[0]!;
      return {
        overdueDeleting: Number(row.overdueDeleting),
        overdueExpiredDeleted: Number(row.overdueExpiredDeleted),
        overdueExpiredUploading: Number(row.overdueExpiredUploading),
        oldestOverdueAt: row.oldestOverdueAt ?? null,
      };
    },
    async progress() {
      if (ctx.schemaCapabilities?.hasRetentionGrace === false) {
        const result = await runQuery(() => sql<{last_success: string; last_preview: string; counts_json: string}>`
          SELECT last_success, last_preview, counts_json FROM retention_progress WHERE singleton=1
        `.execute(executor), mapError, assertActive);
        const row = result.rows[0];
        return row ? {
          lastSuccess: row.last_success, lastPreview: row.last_preview,
          counts: JSON.parse(row.counts_json) as RetentionPreview,
          transientIntroducedAt: null,
        } : null;
      }
      const result = await runQuery(() => sql<{
        last_success: string;
        last_preview: string;
        counts_json: string;
        transient_introduced_at: string | null;
      }>`
        SELECT last_success, last_preview, counts_json, transient_introduced_at
        FROM retention_progress WHERE singleton=1
      `.execute(executor), mapError, assertActive);
      const row = result.rows[0];
      return row ? {
        lastSuccess: row.last_success,
        lastPreview: row.last_preview,
        counts: JSON.parse(row.counts_json) as RetentionPreview,
        transientIntroducedAt: row.transient_introduced_at ?? null,
      } : null;
    },

    async checkpoint(c) {
      // Backfill pending and failed deliveries too, without claiming dispatch success.
      await archiveAudit(ctx, sql`NOT ${agedAudit(sql`o.occurred_at`, c)}
        AND NOT EXISTS (SELECT 1 FROM retention_audit_archive a WHERE a.event_id=o.event_id)
        ORDER BY o.occurred_at, o.event_id LIMIT 500`);
      const prev = await this.progress();
      const refresh = !prev || Date.parse(c.at) - Date.parse(prev.lastPreview) >= 3600000;
      const counts = refresh ? await this.preview(c) : prev.counts;
      const sampled = refresh ? c.at : prev.lastPreview;
      if (ctx.schemaCapabilities?.hasRetentionGrace === false) {
        await runQuery(() => sql`
          INSERT INTO retention_progress (singleton,last_success,last_preview,counts_json)
          VALUES (1,${c.at},${sampled},${JSON.stringify(counts)})
          ON CONFLICT(singleton) DO UPDATE SET last_success=excluded.last_success,
            last_preview=excluded.last_preview, counts_json=excluded.counts_json
          WHERE retention_progress.last_success < excluded.last_success
        `.execute(executor), mapError, assertActive);
        return;
      }
      await runQuery(() => sql`
        INSERT INTO retention_progress (singleton,last_success,last_preview,counts_json,transient_introduced_at)
        VALUES (1,${c.at},${sampled},${JSON.stringify(counts)},${c.at})
        ON CONFLICT(singleton) DO UPDATE SET
          last_success = CASE WHEN retention_progress.last_success < excluded.last_success THEN excluded.last_success ELSE retention_progress.last_success END,
          last_preview = CASE WHEN retention_progress.last_success < excluded.last_success THEN excluded.last_preview ELSE retention_progress.last_preview END,
          counts_json = CASE WHEN retention_progress.last_success < excluded.last_success THEN excluded.counts_json ELSE retention_progress.counts_json END,
          transient_introduced_at = COALESCE(
            retention_progress.transient_introduced_at,
            CASE
              WHEN retention_progress.last_success > excluded.transient_introduced_at
                THEN retention_progress.last_success
              ELSE excluded.transient_introduced_at
            END
          )
      `.execute(executor), mapError, assertActive);
    },

    async collectExpiredCursors(c): Promise<number> {
      const cursors = await runQuery(() => sql<{ token: string }>`
        DELETE FROM timeline_cursors WHERE expires_at <= ${c.at}
          AND token IN (
            SELECT token FROM timeline_cursors WHERE expires_at <= ${c.at}
            ORDER BY expires_at LIMIT 500
          )
        RETURNING token
      `.execute(executor), mapError, assertActive);
      return cursors.rows.length;
    },

    async collectAuditArchive(c): Promise<AuditArchivePurgeResult> {
      // This standalone store is itself the local audit archive. A refusal
      // bucket remains in scope until its last event reaches the audit retention period.
      const workerAudit = await runQuery(() => sql<{ id: string }>`
        DELETE FROM worker_audit WHERE ${agedAudit(sql`last_at`, c)} AND id IN (
          SELECT id FROM worker_audit WHERE ${agedAudit(sql`last_at`, c)} ORDER BY last_at,id LIMIT 500
        )
        RETURNING id
      `.execute(executor), mapError, assertActive);
      const archive = await runQuery(() => sql<{ event_id: string }>`
        DELETE FROM retention_audit_archive WHERE ${agedAudit(sql`occurred_at`, c)}
          AND event_id IN (
            SELECT event_id FROM retention_audit_archive WHERE ${agedAudit(sql`occurred_at`, c)}
            ORDER BY occurred_at LIMIT 500
          )
        RETURNING event_id
      `.execute(executor), mapError, assertActive);
      return {
        retentionAuditArchivePurged: archive.rows.length,
        workerAuditPurged: workerAudit.rows.length,
      };
    },

    async collectTransient(c, introducedAt): Promise<TransientPurgeResult> {
      // Keep the 30-day introduction grace independent of customizable trashDays.
      if (!Number.isFinite(Date.parse(introducedAt)) || Date.parse(introducedAt) > Date.parse(c.replayResponse)) {
        return { inboxItemsPurged: 0, userRecentItemsPurged: 0 };
      }
      // Recheck the predicates at delete time. No project, trash or replay data here.
      const inboxPredicate = sql`(read_at <= ${c.inboxRead} OR created_at <= ${c.inboxUnread})`;
      const inbox = await runQuery(() => sql<{ id: string }>`
        DELETE FROM inbox_items WHERE ${inboxPredicate}
          AND id IN (SELECT id FROM inbox_items WHERE ${inboxPredicate} ORDER BY created_at,id LIMIT 500)
        RETURNING id
      `.execute(executor), mapError, assertActive);
      const recent = await runQuery(() => sql<{ user_id: string }>`
        DELETE FROM user_recent_items WHERE last_opened_at <= ${c.recent}
          AND (workspace_id,user_id,target_type,target_id) IN (
            SELECT workspace_id,user_id,target_type,target_id FROM user_recent_items
            WHERE last_opened_at <= ${c.recent} ORDER BY last_opened_at LIMIT 500
          )
        RETURNING user_id
      `.execute(executor), mapError, assertActive);
      return {
        inboxItemsPurged: inbox.rows.length,
        userRecentItemsPurged: recent.rows.length,
      };
    },

    async collectExpiredAuth(beforeIso, limit = 500, nowIso): Promise<ExpiredAuthPurgeResult> {
      const beforeMs = Date.parse(beforeIso);
      if (!Number.isFinite(beforeMs)) {
        throw new RangeError(`Invalid retention cutoff: ${beforeIso}`);
      }
      const effectiveNowMs = nowIso !== undefined ? Date.parse(nowIso) : Date.now();
      if (!Number.isFinite(effectiveNowMs)) {
        throw new RangeError(`Invalid retention now: ${nowIso}`);
      }
      if (beforeMs > effectiveNowMs) {
        throw new RangeError(
          `Invalid retention cutoff: expiredAuthBefore cannot be in the future (${beforeIso})`,
        );
      }
      const canonicalBeforeIso = new Date(beforeMs).toISOString();
      const bounded = Math.max(0, Math.min(10_000, Math.trunc(limit)));
      if (bounded === 0) {
        return emptyExpiredAuthPurgeResult();
      }
      // Delete children before parents to preserve FK safety and never delete
      // revoked-but-unexpired access tokens (JWT revocation checks consult them).
      const accessExpired = authExpired(sql`"expiresAt"`, canonicalBeforeIso);
      const oauthAccess = await runQuery(() => sql<{ id: string }>`
        DELETE FROM "oauthAccessToken"
        WHERE ${accessExpired}
          AND "id" IN (
            SELECT "id" FROM "oauthAccessToken"
            WHERE ${accessExpired}
            ORDER BY "expiresAt" ASC, "id" ASC
            LIMIT ${bounded}
          )
        RETURNING "id"
      `.execute(executor), mapError, assertActive);

      // Require ZERO remaining child access tokens so ON DELETE CASCADE never
      // silently deletes additional expired access tokens past the batch limit.
      const refreshExpired = sql`${authExpired(sql`"expiresAt"`, canonicalBeforeIso)}
        AND ("rotationReplayExpiresAt" IS NULL OR ${authExpired(sql`"rotationReplayExpiresAt"`, canonicalBeforeIso)})
        AND NOT EXISTS (
          SELECT 1 FROM "oauthAccessToken" a
          WHERE a."refreshId" = "oauthRefreshToken"."id"
        )`;
      let oauthRefreshCount = 0;
      if (ctx.driver === "postgres") {
        const lockedRefresh = await runQuery(() => sql<{ id: string }>`
          SELECT "id" FROM "oauthRefreshToken"
          WHERE ${refreshExpired}
          ORDER BY "expiresAt" ASC, "id" ASC
          LIMIT ${bounded}
          FOR UPDATE SKIP LOCKED
        `.execute(executor), mapError, assertActive);
        if (lockedRefresh.rows.length > 0) {
          const idsSql = sql.join(lockedRefresh.rows.map((r) => sql`${r.id}`), sql`, `);
          const deletedRefresh = await runQuery(() => sql<{ id: string }>`
            DELETE FROM "oauthRefreshToken"
            WHERE "id" IN (${idsSql})
              AND ${refreshExpired}
            RETURNING "id"
          `.execute(executor), mapError, assertActive);
          oauthRefreshCount = deletedRefresh.rows.length;
        }
      } else {
        const deletedRefresh = await runQuery(() => sql<{ id: string }>`
          DELETE FROM "oauthRefreshToken"
          WHERE ${refreshExpired}
            AND "id" IN (
              SELECT "id" FROM "oauthRefreshToken"
              WHERE ${refreshExpired}
              ORDER BY "expiresAt" ASC, "id" ASC
              LIMIT ${bounded}
            )
          RETURNING "id"
        `.execute(executor), mapError, assertActive);
        oauthRefreshCount = deletedRefresh.rows.length;
      }

      const assertionExpired = authExpired(sql`"expiresAt"`, canonicalBeforeIso);
      const clientAssertion = await runQuery(() => sql<{ id: string }>`
        DELETE FROM "oauthClientAssertion"
        WHERE ${assertionExpired}
          AND "id" IN (
            SELECT "id" FROM "oauthClientAssertion"
            WHERE ${assertionExpired}
            ORDER BY "expiresAt" ASC, "id" ASC
            LIMIT ${bounded}
          )
        RETURNING "id"
      `.execute(executor), mapError, assertActive);

      const verificationExpired = authExpired(sql`"expiresAt"`, canonicalBeforeIso);
      const verifications = await runQuery(() => sql<{ id: string }>`
        DELETE FROM auth_verification
        WHERE ${verificationExpired}
          AND "id" IN (
            SELECT "id" FROM auth_verification
            WHERE ${verificationExpired}
            ORDER BY "expiresAt" ASC, "id" ASC
            LIMIT ${bounded}
          )
        RETURNING "id"
      `.execute(executor), mapError, assertActive);

      const sessionExpired = sql`${authExpired(sql`"expiresAt"`, canonicalBeforeIso)}
        AND NOT EXISTS (
          SELECT 1 FROM "oauthAccessToken" a
          WHERE a."sessionId" = auth_session."id"
        )
        AND NOT EXISTS (
          SELECT 1 FROM "oauthRefreshToken" r
          WHERE r."sessionId" = auth_session."id"
        )`;
      let sessionsCount = 0;
      if (ctx.driver === "postgres") {
        const lockedSessions = await runQuery(() => sql<{ id: string }>`
          SELECT "id" FROM auth_session
          WHERE ${sessionExpired}
          ORDER BY "expiresAt" ASC, "id" ASC
          LIMIT ${bounded}
          FOR UPDATE SKIP LOCKED
        `.execute(executor), mapError, assertActive);
        if (lockedSessions.rows.length > 0) {
          const idsSql = sql.join(lockedSessions.rows.map((r) => sql`${r.id}`), sql`, `);
          const deletedSessions = await runQuery(() => sql<{ id: string }>`
            DELETE FROM auth_session
            WHERE "id" IN (${idsSql})
              AND ${sessionExpired}
            RETURNING "id"
          `.execute(executor), mapError, assertActive);
          sessionsCount = deletedSessions.rows.length;
        }
      } else {
        const deletedSessions = await runQuery(() => sql<{ id: string }>`
          DELETE FROM auth_session
          WHERE ${sessionExpired}
            AND "id" IN (
              SELECT "id" FROM auth_session
              WHERE ${sessionExpired}
              ORDER BY "expiresAt" ASC, "id" ASC
              LIMIT ${bounded}
            )
          RETURNING "id"
        `.execute(executor), mapError, assertActive);
        sessionsCount = deletedSessions.rows.length;
      }

      // Validate all 5 Prood TEXT timestamp tables strictly in TypeScript so
      // SQLite julianday quirks and PostgreSQL year-0 / offset-16 errors never
      // delete malformed records or abort the transaction. Keyset-paginate past
      // valid-but-unexpired and malformed rows without starvation.
      async function collectTextAuthRows<
        T extends Record<string, string | null>,
      >(input: {
        table:
          | "password_reset_tokens"
          | "bootstrap_tokens"
          | "workspace_invitations"
          | "business_app_tokens"
          | "worker_tokens";
        pkCol: "id" | "digest";
        selectCols: readonly (keyof T & string)[];
        isExpired: (row: T) => boolean;
      }): Promise<number> {
        const tableSql = sql.raw(input.table);
        const pkSql = sql.raw(input.pkCol);
        const colsSql = sql.join(input.selectCols.map((c) => sql.raw(c)), sql`, `);
        const pageSize = Math.min(500, bounded);
        let cursorPk: string | null = null;
        const eligible: T[] = [];
        while (eligible.length < bounded) {
          const cursorSql: RawBuilder<unknown> =
            cursorPk !== null
              ? sql`WHERE ${pkSql} IS NOT NULL AND ${pkSql} > ${cursorPk}`
              : sql`WHERE ${pkSql} IS NOT NULL`;
          const page = await runQuery(
            () => sql<T>`
              SELECT ${colsSql}
              FROM ${tableSql}
              ${cursorSql}
              ORDER BY ${pkSql} ASC
              LIMIT ${pageSize}
            `.execute(executor),
            mapError,
            assertActive,
          );
          if (page.rows.length === 0) break;
          cursorPk = page.rows[page.rows.length - 1]![input.pkCol] ?? null;
          for (const row of page.rows) {
            if (eligible.length >= bounded) break;
            if (input.isExpired(row)) eligible.push(row);
          }
          if (page.rows.length < pageSize) break;
        }
        let deleted = 0;
        for (const row of eligible) {
          const guards = input.selectCols.map((col) => {
            const val = row[col];
            return val === null
              ? sql`${sql.raw(col)} IS NULL`
              : sql`${sql.raw(col)} = ${val}`;
          });
          const whereSql = sql.join(guards, sql` AND `);
          let deletedRows = 0;
          switch (input.table) {
            case "password_reset_tokens": {
              const res = await runQuery(() => sql<{ pk: string }>`
                DELETE FROM password_reset_tokens WHERE ${whereSql} RETURNING id AS pk
              `.execute(executor), mapError, assertActive);
              deletedRows = res.rows.length;
              break;
            }
            case "bootstrap_tokens": {
              const res = await runQuery(() => sql<{ pk: string }>`
                DELETE FROM bootstrap_tokens WHERE ${whereSql} RETURNING id AS pk
              `.execute(executor), mapError, assertActive);
              deletedRows = res.rows.length;
              break;
            }
            case "workspace_invitations": {
              const res = await runQuery(() => sql<{ pk: string }>`
                DELETE FROM workspace_invitations WHERE ${whereSql} RETURNING id AS pk
              `.execute(executor), mapError, assertActive);
              deletedRows = res.rows.length;
              break;
            }
            case "business_app_tokens": {
              const res = await runQuery(() => sql<{ pk: string }>`
                DELETE FROM business_app_tokens WHERE ${whereSql} RETURNING digest AS pk
              `.execute(executor), mapError, assertActive);
              deletedRows = res.rows.length;
              break;
            }
            case "worker_tokens": {
              const res = await runQuery(() => sql<{ pk: string }>`
                DELETE FROM worker_tokens WHERE ${whereSql} RETURNING digest AS pk
              `.execute(executor), mapError, assertActive);
              deletedRows = res.rows.length;
              break;
            }
          }
          deleted += deletedRows;
        }
        return deleted;
      }

      const passwordResetsCount = await collectTextAuthRows<{
        id: string;
        expires_at: string;
        used_at: string | null;
        revoked_at: string | null;
      }>({
        table: "password_reset_tokens",
        pkCol: "id",
        selectCols: ["id", "expires_at", "used_at", "revoked_at"],
        isExpired: (r) =>
          isStrictAuthTimestampExpired(r.expires_at, beforeMs) ||
          isStrictAuthTimestampExpired(r.used_at, beforeMs) ||
          isStrictAuthTimestampExpired(r.revoked_at, beforeMs),
      });

      const bootstrapTokensCount = await collectTextAuthRows<{
        id: string;
        expires_at: string;
        used_at: string | null;
      }>({
        table: "bootstrap_tokens",
        pkCol: "id",
        selectCols: ["id", "expires_at", "used_at"],
        isExpired: (r) =>
          isStrictAuthTimestampExpired(r.expires_at, beforeMs) ||
          isStrictAuthTimestampExpired(r.used_at, beforeMs),
      });

      const invitationsCount = await collectTextAuthRows<{
        id: string;
        expires_at: string;
        accepted_at: string | null;
        revoked_at: string | null;
      }>({
        table: "workspace_invitations",
        pkCol: "id",
        selectCols: ["id", "expires_at", "accepted_at", "revoked_at"],
        isExpired: (r) =>
          isStrictAuthTimestampExpired(r.expires_at, beforeMs) ||
          isStrictAuthTimestampExpired(r.accepted_at, beforeMs) ||
          isStrictAuthTimestampExpired(r.revoked_at, beforeMs),
      });

      const businessAppTokensCount = await collectTextAuthRows<{
        digest: string;
        expires_at: string;
      }>({
        table: "business_app_tokens",
        pkCol: "digest",
        selectCols: ["digest", "expires_at"],
        isExpired: (r) => isStrictAuthTimestampExpired(r.expires_at, beforeMs),
      });

      const workerTokensCount = await collectTextAuthRows<{
        digest: string;
        expires_at: string;
      }>({
        table: "worker_tokens",
        pkCol: "digest",
        selectCols: ["digest", "expires_at"],
        isExpired: (r) => isStrictAuthTimestampExpired(r.expires_at, beforeMs),
      });

      return {
        authSessionsPurged: sessionsCount,
        authVerificationsPurged: verifications.rows.length,
        oauthAccessTokensPurged: oauthAccess.rows.length,
        oauthRefreshTokensPurged: oauthRefreshCount,
        oauthClientAssertionsPurged: clientAssertion.rows.length,
        passwordResetTokensPurged: passwordResetsCount,
        bootstrapTokensPurged: bootstrapTokensCount,
        workspaceInvitationsPurged: invitationsCount,
        businessAppTokensPurged: businessAppTokensCount,
        workerTokensPurged: workerTokensCount,
      };
    },

    async preview(c) {
      // Only count roots. Never materialize titles, response bodies or identifiers.
      const result = await runQuery(() => sql<RetentionPreview>`
        WITH expired AS (
          SELECT workspace_id, id FROM projects
          WHERE deleted_at IS NULL AND ${aged(sql`archived_at`, c)}
        )
        SELECT
          (SELECT count(*) FROM expired) AS projects,
          (SELECT count(*) FROM portfolios WHERE deleted_at IS NULL
            AND ${aged(sql`archived_at`, c)}) AS portfolios,
          (SELECT count(*) FROM tasks t JOIN expired p
            ON p.id=t.project_id AND p.workspace_id=t.workspace_id
            WHERE t.deleted_at IS NULL AND NOT EXISTS (
              SELECT 1 FROM task_project_placements a
              WHERE a.task_id=t.id AND NOT EXISTS (
                SELECT 1 FROM expired e WHERE e.id=a.project_id AND e.workspace_id=t.workspace_id
              )
            )) AS tasks,
          (SELECT count(*) FROM notes n JOIN expired p
            ON p.id=n.project_id AND p.workspace_id=n.workspace_id WHERE n.deleted_at IS NULL) AS notes,
          (SELECT count(*) FROM tasks WHERE deleted_at <= ${c.trash}) AS "trashTasks",
          (SELECT count(*) FROM notes WHERE deleted_at <= ${c.trash}) AS "trashNotes",
          (SELECT count(*) FROM inbox_items WHERE read_at <= ${c.inboxRead}
            OR created_at <= ${c.inboxUnread}) AS inbox,
          (SELECT count(*) FROM user_recent_items WHERE last_opened_at <= ${c.recent}) AS recent,
          (SELECT count(*) FROM timeline_cursors WHERE expires_at <= ${c.at}) AS cursors,
          ((SELECT count(*) FROM timeline_cursors WHERE expires_at <= ${c.warn})
            + (SELECT count(*) FROM user_recent_items WHERE last_opened_at <= ${c.overdueRecent})
            + (SELECT count(*) FROM inbox_items WHERE read_at <= ${c.overdueInboxRead}
              OR created_at <= ${c.overdueUnread})) AS "overdueTransient",
          (SELECT count(*) FROM idempotency_records WHERE created_at <= ${c.replayResponse}) AS responses,
          (SELECT count(*) FROM users WHERE disabled_at <= ${c.disabledUserReview}) AS "disabledUsers",
          (SELECT count(*) FROM automation_deliveries WHERE dispatch_uncertain=1
            AND run_id IS NULL AND created_at <= ${c.warn}) AS "unknownDay",
          (SELECT count(*) FROM automation_deliveries WHERE dispatch_uncertain=1
            AND run_id IS NULL AND created_at <= ${c.escalate}) AS "unknownWeek",
          (SELECT count(*) FROM ai_execution_logs WHERE outcome = 'in_progress'
            AND ((lease_expires_at IS NOT NULL AND lease_expires_at <= ${c.at})
              OR (lease_expires_at IS NULL AND created_at <= ${c.aiStuckLease}))) AS "stuckAiExecutions"
      `.execute(executor), mapError, assertActive);
      const row = result.rows[0]!;
      for (const key of Object.keys(row) as (keyof RetentionPreview)[]) row[key] = Number(row[key]);
      return row;
    },
  };
}
