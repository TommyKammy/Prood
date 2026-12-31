import { expect, it } from "vitest";
import { runAdminCli } from "@prood/server";
import { driver, isolated, now, seed } from "./phase32-db.js";

async function inspect(env: NodeJS.ProcessEnv, ...args: string[]) {
  const output: string[] = [];
  const code = await runAdminCli(["admin", "purge-preflight", ...args], {
    env, writeLine: line => output.push(line),
  });
  expect(output).toHaveLength(1);
  expect(output[0]).not.toMatch(/PRIVATE|secret-key|tsk_|not_|wks_/);
  return { code, ...JSON.parse(output[0]!) };
}

it("#196 classifies historical purge evidence without changing the v72 database", () =>
  isolated(async (db, env) => {
    await db.migrate({ targetVersion: 72 });
    const { workspace, admin, task } = await seed(db);
    const q = db.kysely;
    const other = "wks_excluded";
    await q.insertInto("workspaces").values({
      id: other, slug: "other", name: "Other", created_at: now, updated_at: now,
    }).execute();
    const live = await task({ deleted_at: now });
    const empty = { residual: 0, noDirectHit: 0, unverified: 0 };
    expect(await inspect(env)).toEqual({ code: 0, driver, task: empty, note: empty, historicalCoverage: "partial" });
    const audit = (target: string, kind = "task", outcome = "succeeded") => ({
      id: "row-" + target, event_id: "event-" + target, schema_version: 1, workspace_id: workspace,
      project_id: null, event_type: kind + ".purged", action: kind + ".purge", outcome, actor_user_id: admin,
      actor_type: "user", channel: "web", target_type: kind, target_id: target, reason_code: null,
      payload_json: "{}", occurred_at: now, delivery_status: "pending", attempts: 0, lease_owner: null,
      lease_expires_at: null, next_attempt_at: now, delivered_at: null, last_error: null, created_at: now,
    });
    await q.insertInto("outbox_events").values([
      audit("tsk_bulk"), audit("tsk_dirty"), audit("tsk_clean"), audit("tsk_denied", "task", "denied"),
      { ...audit("tsk_payload"), payload_json: '{"data":{"description":"PRIVATE"}}' },
      audit(live), audit("not_saved", "note"),
    ]).execute();
    const archived = await q.selectFrom("outbox_events").select([
      "event_id", "schema_version", "workspace_id", "project_id", "event_type", "action", "outcome",
      "actor_user_id", "actor_type", "channel", "target_type", "target_id", "reason_code", "payload_json", "occurred_at",
    ]).where("outcome", "=", "succeeded").execute();
    await q.withTables<{ retention_audit_archive: typeof archived[number] }>()
      .insertInto("retention_audit_archive").values(archived).execute();
    await q.deleteFrom("outbox_events").where("target_type", "=", "note").execute();
    const receipt = (target: string, clean = false) => ({
      actor_user_id: admin, operation: "task.create", idempotency_key: "secret-key-" + target,
      request_fingerprint: clean ? "purged" : "PRIVATE", workspace_id: workspace, project_id: null,
      target_type: "task", target_id: target, response_json: "{}", created_at: now,
    });
    await q.insertInto("idempotency_records").values([
      { ...receipt("tsk_clean"), workspace_id: other, idempotency_key: "secret-key-other" },
      { ...receipt("bulk"), target_type: "bulk_task_operation",
        response_json: '{"tasks":[{"id":"tsk_bulk","title":"PRIVATE"}],"other":{"id":"tsk_clean"}}' },
      receipt("tsk_dirty"), receipt("tsk_clean", true), receipt("tsk_denied"), receipt("tsk_unknown"),
    ]).execute();
    await q.insertInto("realtime_events").values({
      workspace_id: workspace, project_id: null, event_id: "old", event_type: "note.created",
      target_type: "note", target_id: "not_saved", payload_json: '{"title":"PRIVATE"}', occurred_at: now, created_at: now,
    }).execute();
    const snapshot = () => q.selectFrom("idempotency_records").selectAll().orderBy("target_id").execute();
    const before = await snapshot();
    expect(await inspect(env)).toEqual({ code: 2, driver, historicalCoverage: "partial",
      task: { residual: 3, noDirectHit: 1, unverified: 4 }, note: { ...empty, residual: 1 } });
    expect(await snapshot()).toEqual(before);
    expect((await db.getAppliedMigrationVersions()).at(-1)).toBe(72);
    await db.migrate();
    expect(await inspect(env)).toMatchObject({ code: 2, task: { residual: 3, unverified: 4 } });
  }), 30000);

it("#196 rejects missing history and unsupported arguments without migrations", () =>
  isolated(async (db, env) => {
    await db.migrate({ targetVersion: 71 });
    expect((await inspect(env)).code).toBe(1);
    expect((await inspect(env, "--details")).code).toBe(1);
    expect((await db.getAppliedMigrationVersions()).at(-1)).toBe(71);
  }));
