import { checkEvidence } from "../control-evidence.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runAdminCli } from "@prood/server";
import { driver, isolated, seed } from "./phase32-db.js";

describe(`status role maintenance (${driver})`, () => {
  it("audits CLI decisions and rolls back all changes if the success audit fails", () =>
    isolated(async db => {
      await db.migrate({ targetVersion: 67 });
      const { admin, project, workspace } = await seed(db);
      await db.migrate();
      const dir = mkdtempSync(join(tmpdir(), "prood-role-"));
      const file = join(dir, "plan.json");
      const execute = (...args: string[]) => runAdminCli(["admin", "status-field-role", "--file", file, ...args],
        { db, writeLine: () => {} });
      const run = () => execute("--actor-id", admin);
      const state = async () => ({
        project: await db.kysely.selectFrom("projects").selectAll().where("id", "=", project).executeTakeFirstOrThrow(),
        fields: await db.kysely.selectFrom("custom_field_definitions").selectAll().where("project_id", "=", project).orderBy("id").execute(),
        stages: await db.kysely.selectFrom("project_statuses").selectAll().where("project_id", "=", project).orderBy("id").execute(),
      });
      const ddl = (sql: string) => db.kysely.executeQuery({
        sql, parameters: [], query: { kind: "RawNode", sqlFragments: [sql], parameters: [] },
        queryId: { queryId: "test-maintenance-audit" },
      });
      const audit = () => db.kysely.selectFrom("outbox_events").selectAll()
        .where("action", "=", "maintenance.statusFieldRole").execute();
      try {
        const before = await state();
        const active = before.fields.find(field => field.status_role === 1)!;
        const plan = { projectId: project, expectedFieldId: active.id, expectedVersion: active.version,
          releasedName: "Confidential former status", fieldId: null };
        writeFileSync(file, JSON.stringify(plan));
        const expectStopped = async (label: string, result: Promise<number>) => {
          checkEvidence("stop", label, await result, () => 0, status => expect(status).toBe(1));
          expect(await state()).toEqual(before);
        };
        await expectStopped("no-actor", execute());
        await expectStopped("invalid-actor", execute("--actor-id", "operator@example.test"));
        await db.kysely.updateTable("users").set({ is_instance_admin: 0 }).where("id", "=", admin).execute();
        await expectStopped("non-admin", run());
        await db.kysely.updateTable("users").set({ is_instance_admin: 1 }).where("id", "=", admin).execute();
        await db.kysely.updateTable("users").set({ disabled_at: new Date().toISOString() }).where("id", "=", admin).execute();
        await expectStopped("disabled", run());
        await db.kysely.updateTable("users").set({ disabled_at: null }).where("id", "=", admin).execute();
        expect((await audit()).map(row => row.reason_code)).toEqual(Array(4).fill("FORBIDDEN"));
        writeFileSync(file, "{");
        await expectStopped("invalid-plan", run());
        expect((await audit()).filter(row => row.reason_code === "INVALID_PLAN")).toHaveLength(1);
        writeFileSync(file, JSON.stringify(plan));
        expect(await state()).toEqual(before);
        if (driver === "sqlite") {
          await ddl(`CREATE TRIGGER reject_success BEFORE INSERT ON outbox_events
            WHEN NEW.event_type = 'maintenance.statusFieldRole.succeeded'
            BEGIN SELECT RAISE(ABORT, 'audit unavailable'); END`);
        } else {
          await ddl(`ALTER TABLE outbox_events ADD CONSTRAINT reject_success
            CHECK (event_type <> 'maintenance.statusFieldRole.succeeded')`);
        }
        expect(await run()).toBe(1);
        expect(await state()).toEqual(before);
        expect((await audit()).filter(row => row.reason_code === "AUDIT_FAILED")).toHaveLength(1);
        if (driver === "sqlite") await ddl(`DROP TRIGGER reject_success`);
        else await ddl(`ALTER TABLE outbox_events DROP CONSTRAINT reject_success`);
        expect(await run()).toBe(0);
        expect(await run()).toBe(1);
        const rows = await audit();
        expect(rows).toHaveLength(8);
        expect(rows.filter(row => row.reason_code === "VERSION_CONFLICT")).toHaveLength(1);
        const successes = rows.filter(row => row.outcome === "succeeded");
        expect(successes).toHaveLength(1);
        const event = successes[0]!;
        expect(event).toMatchObject({ actor_user_id: admin, workspace_id: workspace, project_id: project,
          target_id: project, event_type: "maintenance.statusFieldRole.succeeded", channel: "system" });
        expect(new Date(event.occurred_at).toISOString()).toBe(event.occurred_at);
        expect(JSON.parse(event.payload_json)).toEqual({ projectId: project, previousFieldId: active.id,
          changedFields: ["name", "statusRole"], previousVersion: before.project.version, version: before.project.version + 1 });
        expect((await state()).project.version).toBe(before.project.version + 1);
        for (const value of [file, plan.releasedName, "operator@example.test"]) expect(JSON.stringify(rows)).not.toContain(value);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }));
});
