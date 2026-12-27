import { describe, expect, it } from "vitest";
import { createSystemIdGenerator } from "@prood/application";
import { changeStatusRole } from "@prood/persistence-common";
import { driver, isolated, now, seed } from "./phase32-db.js";

describe(`Phase 32-C1 board layout (${driver})`, () => {
  it.each(["detach", "delete last choice"])("pins a legacy board on %s, leaving lists and other boards alone", action =>
    isolated(async db => {
      await db.migrate({ targetVersion: 67 });
      const { admin, project, workspace, progress, done } = await seed(db);
      await db.migrate();
      const field = await db.kysely.selectFrom("custom_field_definitions").selectAll()
        .where("status_role", "=", 1).executeTakeFirstOrThrow();
      const ids = createSystemIdGenerator();
      const views = () => db.uow.run(repos => repos.projectViewTabs.listByProject(project));
      for (const [position, viewKind, groupBy] of [
        [0, "board", "status"], [1, "list", "status"], [2, "board", "completion"], [3, "board", "assignee"],
      ] as const) {
        await db.uow.run(repos => repos.projectViewTabs.create({
          id: ids.next("vtb"), projectId: project, workspaceId: workspace, name: viewKind + position,
          position, viewKind, filters: { status: ["none"] }, layout: { groupBy, showEmptyGroups: false,
            ...(position === 3 && { subGroupBy: "status" as const }) },
          isDefault: false, createdBy: null, createdAt: now,
        }));
      }
      const before = await views();
      if (action === "detach") {
        await changeStatusRole(db, { projectId: project, expectedFieldId: field.id, expectedVersion: field.version, fieldId: null }, admin);
      } else {
        await db.uow.run(repos => repos.statuses.deleteById(progress, now));
        expect(await views()).toEqual(before);
        await db.uow.run(repos => repos.statuses.deleteById(done, now));
      }
      const [board, list, completion, rows] = await views();
      expect(board).toMatchObject({
        layout: { groupBy: "custom_field", groupByFieldId: field.id, showEmptyGroups: false },
        version: before[0]!.version + 1, filters: { status: ["none"] },
      });
      expect([list, completion]).toEqual(before.slice(1, 3));
      expect(rows).toMatchObject({
        layout: { groupBy: "assignee", subGroupBy: "custom_field", subGroupByFieldId: field.id },
        version: before[3]!.version + 1,
      });
    }));
});
