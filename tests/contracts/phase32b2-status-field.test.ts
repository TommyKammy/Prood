import { describe, expect, it } from "vitest";
import { createSystemIdGenerator } from "@prood/application";
import { changeStatusRole } from "@prood/persistence-common";
import { runAdminCli } from "@prood/server";
import { driver, isolated, now, seed } from "./phase32-db.js";

async function preflight(env: NodeJS.ProcessEnv) {
  const output: string[] = [];
  const code = await runAdminCli(["admin", "status-field-preflight"], { env, writeLine: line => output.push(line) });
  return { code, ...JSON.parse(output[0]!) };
}

describe(`v68 project status cutover (${driver})`, () => {
  it("keeps IDs, views, unset, inherited and trashed values, timestamps and same-named fields on rerun", () =>
    isolated(async (db, env) => {
      await db.migrate({ targetVersion: 67 });
      const { task, project, workspace, done, progress } = await seed(db);
      const ids = createSystemIdGenerator();
      const parent = await task({ status_id: done });
      const child = await task({ project_id: null, parent_task_id: parent, deleted_at: now, status_id: progress });
      const unset = await task({ completed_at: now });
      const ordinary = ids.next("cfd");
      const tab = ids.next("vtb");
      await db.kysely.insertInto("custom_field_definitions").values({
        id: ordinary, workspace_id: workspace, project_id: project, name: "Status", description: "",
        field_type: "text", required: 0, options_json: "[]", position: 0, version: 1,
        library_field_id: null, unit: null, deleted_at: null, created_at: now, updated_at: now,
      }).execute();
      await db.kysely.insertInto("project_view_tabs").values({
        id: tab, project_id: project, workspace_id: workspace, name: "Status", view_kind: "list", position: 0,
        filter_json: JSON.stringify({ status: [done, "none"], cf: [ordinary + ":" + done] }),
        version: 2, is_default: 1, created_by: null, created_at: now, updated_at: now,
      }).execute();
      expect(await preflight(env)).toMatchObject({ code: 0, projects: 1, assigned: 2, options: 2, sameNameProjects: 1 });
      expect((await db.getAppliedMigrationVersions()).at(-1)).toBe(67);
      expect((await db.migrate()).appliedVersions).toEqual([68, 69, 70, 71, 72, 73, 74, 75, 76, 77, 78, 79, 80, 81, 82, 83, 84, 85, 86, 87, 88, 89, 90]);
      const statuses = await db.uow.run(repos => repos.statuses.listByProject(project));
      expect(statuses).toMatchObject([{ id: done, name: "Released" }, { id: progress, name: "Done" }]);
      const field = statuses[0]!.fieldId!;
      expect(field).toMatch(/^cfd_/);
      expect(field).not.toBe(ordinary);
      expect(statuses[1]!.fieldId).toBe(field);
      const values = () => db.kysely.selectFrom("task_custom_field_values").selectAll().orderBy("task_id").execute();
      const stored = await values();
      expect(stored).toMatchObject([
        { task_id: parent, project_id: project, field_id: field, option_id: statuses[0]!.optionId },
        { task_id: child, project_id: project, field_id: field, option_id: statuses[1]!.optionId },
      ]);
      const persisted = await db.kysely.selectFrom("project_view_tabs").selectAll().where("id","=",tab).executeTakeFirstOrThrow();
      expect(JSON.parse(persisted.filter_json)).toEqual({ status: [statuses[0]!.optionId, "none"], cf: [ordinary + ":" + done] });
      expect((await db.uow.run(repos => repos.projectViewTabs.findById(tab)))?.filters.status).toEqual([done, "none"]);
      const rows = await db.kysely.selectFrom("tasks").selectAll().orderBy("id").execute();
      expect(rows.every(t => t.status_id === null && t.version === 1 && t.updated_at === now)).toBe(true);
      expect(rows.map(t => t.completed_at)).toEqual([null, null, now]);
      expect((await db.uow.run(repos => repos.tasks.findByIdIncludingDeleted(child)))?.statusId).toBe(progress);
      expect((await db.uow.run(repos => repos.tasks.findById(unset)))?.statusId).toBeNull();
      expect(await db.kysely.selectFrom("outbox_events").select("id").execute()).toEqual([]);
      expect((await db.migrate()).appliedVersions).toEqual([]);
      expect(await values()).toEqual(stored);
      // A canonical-only change must be visible to legacy reads.
      await db.kysely.updateTable("task_custom_field_values").set({ option_id: statuses[1]!.optionId! })
        .where("field_id","=",field).where("task_id","=",parent).execute();
      expect((await db.uow.run(repos => repos.tasks.findById(parent)))?.statusId).toBe(progress);
    }));

  it("detaches without deleting values and rejects stale or incomplete role changes atomically", () =>
    isolated(async db => {
      await db.migrate({ targetVersion: 67 });
      const { admin, task, project, done } = await seed(db);
      const id = await task({ status_id: done });
      await db.migrate();
      const active = await db.kysely.selectFrom("custom_field_definitions").selectAll()
        .where("status_role", "=", 1).executeTakeFirstOrThrow();
      const links = () => db.uow.run(repos => repos.statuses.listByProject(project));
      const status = () => db.uow.run(async repos => (await repos.tasks.findById(id))?.statusId);
      const values = () => db.kysely.selectFrom("task_custom_field_values").selectAll().execute();
      const before = await values();
      const choices = await links();
      const mapping = Object.fromEntries(choices.map(s => [s.optionId!, { statusId: s.id }]));
      const clear = { projectId: project, expectedFieldId: active.id, expectedVersion: active.version, fieldId: null };
      await expect(changeStatusRole(db, { ...clear, expectedVersion: 0 }, admin)).rejects.toThrow("Stale");
      expect(await status()).toBe(done);
      await changeStatusRole(db, { ...clear, releasedName: " " + active.name + " " }, admin);
      const detached = await db.kysely.selectFrom("outbox_events").select("payload_json")
        .where("event_type", "=", "maintenance.statusFieldRole.succeeded").executeTakeFirstOrThrow();
      expect(JSON.parse(detached.payload_json).changedFields).toEqual(["statusRole"]);
      expect(await links()).toEqual([]);
      expect(await status()).toBeNull();
      expect(await values()).toEqual(before);
      const bind = { projectId: project, expectedFieldId: null, fieldId: active.id, targetVersion: active.version + 1, mapping };
      await expect(changeStatusRole(db, { ...bind, targetVersion: active.version }, admin)).rejects.toThrow("Invalid target");
      const duplicate = Object.fromEntries(choices.map(s => [s.optionId!, { statusId: done }]));
      await expect(changeStatusRole(db, { ...bind, mapping: duplicate }, admin)).rejects.toThrow("Unmapped");
      expect(await links()).toEqual([]);
      await changeStatusRole(db, bind, admin);
      expect((await links()).map(s => s.id)).toEqual(choices.map(s => s.id));
      expect(await status()).toBe(done);
      expect(await values()).toEqual(before);
    }));

  it("switches to an existing field by ID and keeps the previous field and its values independent", () =>
    isolated(async db => {
      await db.migrate({ targetVersion: 67 });
      const { admin, task, project, done, progress } = await seed(db);
      const id = await task({ status_id: done });
      await db.migrate();
      const ids = createSystemIdGenerator();
      const previous = await db.kysely.selectFrom("custom_field_definitions").selectAll()
        .where("status_role", "=", 1).executeTakeFirstOrThrow();
      const target = ids.next("cfd");
      const options = ["Draft", "Ready"].map((label, position) => ({
        id: ids.next("cfo"), position, label, color: "green", archived: false,
      }));
      await db.kysely.insertInto("custom_field_definitions").values({
        ...previous, id: target, name: "Status", status_role: 0, options_json: JSON.stringify(options),
      }).execute();
      await db.kysely.insertInto("task_custom_field_values").values({
        task_id: id, field_id: target, project_id: project, workspace_id: previous.workspace_id,
        option_id: options[0]!.id, updated_at: now,
      }).execute();
      const plan = {
        projectId: project, expectedFieldId: previous.id, expectedVersion: previous.version,
        fieldId: target, targetVersion: previous.version, releasedName: "Earlier workflow",
        mapping: { [options[0]!.id]: { statusId: progress }, [options[1]!.id]: { statusId: done } },
      };
      await changeStatusRole(db, plan, admin);
      const event = await db.kysely.selectFrom("outbox_events").select("payload_json")
        .where("event_type", "=", "maintenance.statusFieldRole.succeeded").executeTakeFirstOrThrow();
      expect(JSON.parse(event.payload_json)).toMatchObject({ previousFieldId: previous.id, fieldId: target });
      expect(event.payload_json).not.toContain(plan.releasedName);
      expect((await db.uow.run(repos => repos.tasks.findById(id)))?.statusId).toBe(progress);
      expect(await db.uow.run(repos => repos.statuses.listByProject(project))).toMatchObject([
        { id: progress, name: "Draft", fieldId: target }, { id: done, name: "Ready", fieldId: target },
      ]);
      await db.uow.run(repos => repos.tasks.replaceStatusInProject(project, progress, null, now));
      const values = await db.kysely.selectFrom("task_custom_field_values").selectAll().execute();
      expect(values).toMatchObject([{ task_id: id, field_id: previous.id, option_id: JSON.parse(previous.options_json)[0].id }]);
    }));

  it("counts active fields only and refuses to exceed the project limit", () =>
    isolated(async (db, env) => {
      await db.migrate({ targetVersion: 67 });
      const { workspace, project } = await seed(db);
      const ids = createSystemIdGenerator();
      const fields = Array.from({ length: 50 }, (_, position) => ({
        id: ids.next("cfd"), workspace_id: workspace, project_id: project, name: "Field " + position,
        field_type: "text", description: "", required: 0, options_json: "[]", position, version: 1,
        library_field_id: null, unit: null, deleted_at: null, created_at: now, updated_at: now,
      }));
      await db.kysely.insertInto("custom_field_definitions").values(fields).execute();
      expect(await preflight(env)).toMatchObject({ code: 2, blockers: [{ projectId: project, reason: "fieldLimit" }] });
      await db.kysely.updateTable("custom_field_definitions").set({ deleted_at: now })
        .where("id", "=", fields[0]!.id).execute();
      expect(await preflight(env)).toMatchObject({ code: 0, deletedFields: 1 });
      await db.migrate();
      const rows = await db.kysely.selectFrom("custom_field_definitions").selectAll().execute();
      expect(rows.filter(field => !field.deleted_at)).toHaveLength(50);
      expect(rows.find(field => field.id === fields[0]!.id)?.deleted_at).toBe(now);
    }));

  it("blocks invalid owners and labels without partial writes or recording v68", () =>
    isolated(async (db, env) => {
      await db.migrate({ targetVersion: 67 });
      const { task, done, other, project } = await seed(db);
      const id = await task({ project_id: other, status_id: done });
      await db.kysely.updateTable("project_statuses").set({ name: "a".repeat(61) }).where("id","=",done).execute();
      expect(await preflight(env)).toMatchObject({ code: 2, invalidTasks: 1, blockers: [{ projectId: project, reason: "invalidLabel" }] });
      await expect(db.migrate()).rejects.toThrow("status-field-preflight");
      expect((await db.getAppliedMigrationVersions()).at(-1)).toBe(67);
      expect(await db.kysely.selectFrom("custom_field_definitions").selectAll().execute()).toEqual([]);
      expect((await db.kysely.selectFrom("tasks").selectAll().where("id","=",id).executeTakeFirstOrThrow()).status_id).toBe(done);
    }));
});
