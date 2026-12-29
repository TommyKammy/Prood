import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type { AuditActorContext, UserId } from "@prood/domain";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createDashboardUseCases } from "../../packages/features/dashboard/server/index.js";

const targetDb = (process.env.PROOD_TEST_DB as DbDriverKind | undefined) ?? "sqlite";
if (targetDb !== "sqlite" && targetDb !== "postgres") {
  throw new Error(
    `PROOD_TEST_DB must be "sqlite" or "postgres" (received: ${String(targetDb)})`,
  );
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
});

async function setupHarness() {
  let db: KyselyBackedDatabaseClient;
  if (targetDb === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-p25-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for postgres tests");
    const schemaName = `prood_p25_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    await createPostgresSchema(connectionString, schemaName);
    db = createPostgresDatabase({ connectionString, schema: schemaName });
    cleanups.push(async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schemaName);
    });
  }

  const migrated = await db.migrate();
  const idGenerator = createSystemIdGenerator();
  const clock = { now: () => new Date("2026-12-19T09:00:00.000Z") };
  const realtimeHub = createRealtimeHub();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });
  const dashboard = createDashboardUseCases({
    uow: db.uow,
    clock,
  });

  const workspaceId = idGenerator.next("wks");
  const adminId = idGenerator.next("usr");
  const memberId = idGenerator.next("usr");

  await db.uow.run(async (repos) => {
    const nowIso = clock.now().toISOString();
    await repos.workspaces.create({
      id: workspaceId,
      slug: "phase25-ws",
      name: "Phase 25 WS",
      createdAt: nowIso,
    });
    for (const [id, email, name, role] of [
      [adminId, "admin@p25.test", "Admin", "admin"],
      [memberId, "member@p25.test", "Member", "member"],
    ] as const) {
      await repos.users.create({
        id,
        email,
        displayName: name,
        isInstanceAdmin: false,
        createdAt: nowIso,
      });
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId,
        userId: id,
        role,
        createdAt: nowIso,
      });
    }
  });

  const makeActor = (userId: UserId): AuditActorContext => ({
    userId,
    actorType: "user",
    channel: "web",
  });

  return {
    db,
    migrated,
    work,
    dashboard,
    workspaceId,
    adminActor: makeActor(adminId),
    memberActor: makeActor(memberId),
  };
}

describe(`Phase 25 custom fields cross-view contracts (${targetDb})`, () => {
  it("migrates to v61 and supports workspace field library lifecycle with privacy, 409 rollback, and safe unlink", async () => {
    const h = await setupHarness();
    expect(h.migrated.currentVersion).toBe(76);

    const projA = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Public A",
      visibility: "workspace",
    });
    expect(projA.ok).toBe(true);
    if (!projA.ok) return;

    const projPriv = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Secret Private",
      visibility: "private",
    });
    expect(projPriv.ok).toBe(true);
    if (!projPriv.ok) return;

    // Non-admin cannot create library fields
    const denied = await h.work.createWorkspaceCustomField({
      actor: h.memberActor,
      workspaceId: h.workspaceId,
      input: { name: "Budget", fieldType: "number", unit: "USD" },
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.status).toBe(403);

    // Admin creates library field
    const lib = await h.work.createWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      input: { name: "Budget", fieldType: "number", unit: "USD" },
    });
    expect(lib.ok).toBe(true);
    if (!lib.ok) return;
    const libId = lib.data.field.id;

    // Adopt into both projects
    const adoptA = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: projA.data.project.id,
      input: { libraryFieldId: libId, required: false },
    });
    expect(adoptA.ok).toBe(true);
    if (!adoptA.ok) return;
    expect(adoptA.data.field.libraryFieldId).toBe(libId);
    expect(adoptA.data.field.unit).toBe("USD");

    const adoptDup = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: projA.data.project.id,
      input: { libraryFieldId: libId, required: false },
    });
    expect(adoptDup.ok).toBe(false);
    if (!adoptDup.ok) expect(adoptDup.status).toBe(409);

    const adoptPriv = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: projPriv.data.project.id,
      input: { libraryFieldId: libId, required: false },
    });
    expect(adoptPriv.ok).toBe(true);

    // Create a local field named "Cost" in projA to test rename collision rollback
    const localCost = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: projA.data.project.id,
      input: { name: "Cost", fieldType: "text" },
    });
    expect(localCost.ok).toBe(true);

    // Rename library field to "Cost" must roll back with 409
    const collide = await h.work.updateWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libId,
      input: { expectedVersion: lib.data.field.version, name: "Cost" },
    });
    expect(collide.ok).toBe(false);
    if (!collide.ok) expect(collide.status).toBe(409);

    // Verify library name stayed "Budget"
    const libAfterCollide = await h.work.listWorkspaceCustomFields({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
    });
    expect(libAfterCollide.ok).toBe(true);
    if (!libAfterCollide.ok) return;
    expect(libAfterCollide.data.fields[0]?.name).toBe("Budget");

    // Non-admin cannot view impact preview (admin-only); admin sees linked count
    const memberImpact = await h.work.getWorkspaceCustomFieldImpact({
      actor: h.memberActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libId,
    });
    expect(memberImpact.ok).toBe(false);
    if (!memberImpact.ok) expect(memberImpact.status).toBe(403);

    const adminImpact = await h.work.getWorkspaceCustomFieldImpact({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libId,
    });
    expect(adminImpact.ok).toBe(true);
    if (!adminImpact.ok) return;
    expect(adminImpact.data.totalLinkedProjects).toBe(2);
    expect(adminImpact.data.linkedProjects.map((p) => p.projectName)).toEqual([
      "Public A",
      "Secret Private",
    ]);

    // Add task value then unlink & delete library field — task value must survive
    const taskA = await h.work.createTask(h.adminActor, projA.data.project.id, {
      title: "Budgeted task",
    });
    expect(taskA.ok).toBe(true);
    if (!taskA.ok) return;
    await h.work.setTaskCustomFieldValues({
      actor: h.adminActor,
      taskId: taskA.data.task.id,
      input: { expectedTaskVersion: taskA.data.task.version, values: { [adoptA.data.field.id]: 150 } },
    });

    for (const [input, status] of [[{}, 400], [{ expectedVersion: 0 }, 400], [{ expectedVersion: lib.data.field.version + 1 }, 409]] as const) {
      const rejected = await h.work.deleteWorkspaceCustomField({
        actor: h.adminActor, workspaceId: h.workspaceId, libraryFieldId: libId, unlinkProjects: true, ...input,
      });
      expect(rejected).toMatchObject({ ok: false, status });
    }
    expect(await h.db.kysely.selectFrom("outbox_events").select("target_id")
      .where("event_type", "=", "workspace.custom_field.deleted").where("target_id", "=", libId).execute()).toHaveLength(0);

    const delBlocked = await h.work.deleteWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libId,
      expectedVersion: lib.data.field.version,
      unlinkProjects: false,
    });
    expect(delBlocked.ok).toBe(false);
    if (!delBlocked.ok) expect(delBlocked.status).toBe(409);

    const delOk = await h.work.deleteWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libId,
      expectedVersion: lib.data.field.version,
      unlinkProjects: true,
    });
    expect(delOk.ok).toBe(true);

    const defsAfter = await h.work.listCustomFields({
      actor: h.adminActor,
      projectId: projA.data.project.id,
    });
    expect(defsAfter.ok).toBe(true);
    if (!defsAfter.ok) return;
    const unlinked = defsAfter.data.fields.find((f) => f.id === adoptA.data.field.id);
    expect(unlinked?.libraryFieldId).toBeNull();
  });

  it("computes dashboard summaries (with inherited subtasks), portfolio rollups (dedup + local isolation), search cfFilters, and CSV export with units", async () => {
    const h = await setupHarness();
    const p1 = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Portfolio P1",
      visibility: "workspace",
    });
    const p2 = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Portfolio P2",
      visibility: "workspace",
    });
    expect(p1.ok && p2.ok).toBe(true);
    if (!p1.ok || !p2.ok) return;

    const libBudget = await h.work.createWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      input: { name: "Budget", fieldType: "number", unit: "USD" },
    });
    expect(libBudget.ok).toBe(true);
    if (!libBudget.ok) return;

    const f1 = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: p1.data.project.id,
      input: { libraryFieldId: libBudget.data.field.id },
    });
    const f2 = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: p2.data.project.id,
      input: { libraryFieldId: libBudget.data.field.id },
    });
    const local1 = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: p1.data.project.id,
      input: { name: "Score", fieldType: "number" },
    });
    const local2 = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: p2.data.project.id,
      input: { name: "Score", fieldType: "number" },
    });
    expect(f1.ok && f2.ok && local1.ok && local2.ok).toBe(true);
    if (!f1.ok || !f2.ok || !local1.ok || !local2.ok) return;

    const t1 = await h.work.createTask(h.adminActor, p1.data.project.id, {
      title: "P1 Parent",
    });
    const t2 = await h.work.createTask(h.adminActor, p1.data.project.id, {
      title: "P1 Zero",
    });
    const t3 = await h.work.createTask(h.adminActor, p2.data.project.id, {
      title: "P2 Item",
    });
    expect(t1.ok && t2.ok && t3.ok).toBe(true);
    if (!t1.ok || !t2.ok || !t3.ok) return;

    // Inherited subtask in P1 (projectId omitted -> inherits from parent)
    const sub = await h.work.createTask(h.adminActor, p1.data.project.id, {
      title: "P1 Subtask",
      parentTaskId: t1.data.task.id,
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;

    await h.work.setTaskCustomFieldValues({
      actor: h.adminActor,
      taskId: t1.data.task.id,
      input: { expectedTaskVersion: t1.data.task.version, values: { [f1.data.field.id]: 100, [local1.data.field.id]: 5 } },
    });
    await h.work.setTaskCustomFieldValues({
      actor: h.adminActor,
      taskId: t2.data.task.id,
      input: { expectedTaskVersion: t2.data.task.version, values: { [f1.data.field.id]: 0 } },
    });
    await h.work.setTaskCustomFieldValues({
      actor: h.adminActor,
      taskId: sub.data.task.id,
      input: { expectedTaskVersion: sub.data.task.version, values: { [f1.data.field.id]: 50 } },
    });
    await h.work.setTaskCustomFieldValues({
      actor: h.adminActor,
      taskId: t3.data.task.id,
      input: { expectedTaskVersion: t3.data.task.version, values: { [f2.data.field.id]: 200, [local2.data.field.id]: 10 } },
    });

    // Multi-home t1 into P2 — portfolio rollup must NOT double-count t1!
    const t1Fresh = await h.work.getTask(h.adminActor, t1.data.task.id);
    expect(t1Fresh.ok).toBe(true);
    if (!t1Fresh.ok) return;
    const placed = await h.work.changeTaskPlacement(h.adminActor, t1.data.task.id, {
      action: "add",
      projectId: p2.data.project.id,
      expectedVersion: t1Fresh.data.task.version,
    });
    expect(placed.ok).toBe(true);

    // Dashboard includeSubtasks parity
    const dashNoSub = await h.dashboard.getSummary(
      h.adminActor,
      p1.data.project.id,
      { includeSubtasks: ["false"] },
    );
    expect(dashNoSub.ok).toBe(true);
    if (!dashNoSub.ok) return;
    const budgetNoSub = dashNoSub.data.summary.customFieldSummaries?.find(
      (s) => s.fieldId === f1.data.field.id,
    );
    expect(budgetNoSub?.numeric?.sum).toBe(100);
    expect(budgetNoSub?.populatedCount).toBe(2); // 100 and 0

    const dashWithSub = await h.dashboard.getSummary(
      h.adminActor,
      p1.data.project.id,
      { includeSubtasks: ["true"] },
    );
    expect(dashWithSub.ok).toBe(true);
    if (!dashWithSub.ok) return;
    const budgetWithSub = dashWithSub.data.summary.customFieldSummaries?.find(
      (s) => s.fieldId === f1.data.field.id,
    );
    expect(budgetWithSub?.numeric?.sum).toBe(150);
    expect(budgetWithSub?.populatedCount).toBe(3);

    // Portfolio rollup: library Budget merges & deduplicates t1; local Score stays split
    const portfolio = await h.work.createPortfolio({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      input: {
        name: "Exec Rollup",
        projectIds: [p1.data.project.id, p2.data.project.id],
      },
    });
    expect(portfolio.ok).toBe(true);
    if (!portfolio.ok) return;

    const rollup = await h.work.getPortfolioRollup({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      portfolioId: portfolio.data.portfolio.id,
      query: { includeSubtasks: ["true"] },
    });
    expect(rollup.ok).toBe(true);
    if (!rollup.ok) return;
    const budgetRollup = rollup.data.customFieldRollups?.find(
      (r) => r.libraryFieldId === libBudget.data.field.id,
    );
    expect(budgetRollup?.numeric?.sum).toBe(350); // 100 + 0 + 50 + 200 (t1 counted once!)
    const scoreRollups = rollup.data.customFieldRollups?.filter((r) => r.name === "Score") ?? [];
    expect(scoreRollups.length).toBe(2); // same-name local fields stay isolated

    // Cross-project search using libraryFieldId + between
    const searchRes = await h.work.searchWorkspace(h.adminActor, h.workspaceId, {
      query: "",
      types: ["task"],
      cfFilters: [{ libraryFieldId: libBudget.data.field.id, operator: "between", min: 50, max: 150 }],
    });
    expect(searchRes.ok).toBe(true);
    if (!searchRes.ok) return;
    const foundIds = searchRes.data.items.map((i) => i.id).sort();
    expect(foundIds).toEqual([sub.data.task.id, t1.data.task.id].sort());

    // Invalid cfFilters rejected with 400
    const badSearch = await h.work.searchWorkspace(h.adminActor, h.workspaceId, {
      query: "",
      types: ["task"],
      cfFilters: [{ operator: "eq" }],
    });
    expect(badSearch.ok).toBe(false);
    if (!badSearch.ok) expect(badSearch.status).toBe(400);

    // Saved search persistence with cfFilters
    const saved = await h.work.personalLists(h.adminActor, h.workspaceId, {
      body: {
        userId: h.adminActor.userId,
        kind: "search",
        revision: 0,
        items: [
          {
            name: "Mid Budget",
            query: "",
            filter: "task",
            project: "",
            assignee: "",
            due: "",
            completion: "",
            cfFilters: [{ libraryFieldId: libBudget.data.field.id, operator: "between", min: 50, max: 150 }],
          },
        ],
      },
    });
    expect(saved.ok).toBe(true);

    // CSV export includes unit in header and distinguishes 0 vs empty
    const csvStart = await h.work.startCsvExport(h.adminActor, p1.data.project.id, {
      format: "csv",
    });
    expect(csvStart.ok).toBe(true);
    if (!csvStart.ok) return;
    const csvGen = await h.work.generateCsvExport(
      h.adminActor,
      p1.data.project.id,
      csvStart.data.exportJob.id,
      { downloadToken: csvStart.data.downloadToken },
    );
    expect(csvGen.ok).toBe(true);
    if (!csvGen.ok) return;
    const csvDl = await h.work.downloadCsvExport(
      h.adminActor,
      p1.data.project.id,
      csvStart.data.exportJob.id,
      { downloadToken: csvStart.data.downloadToken },
    );
    expect(csvDl.ok).toBe(true);
    if (!csvDl.ok) return;
    const csvText = csvDl.data.csvPayload;
    expect(csvText).toContain("Budget (USD)");
    expect(csvText).toContain("100");
    expect(csvText).toContain("0");
  });

  it("cleans up removed option values when restoring a soft-deleted library-linked select field", async () => {
    const h = await setupHarness();
    const proj = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Restore Options Project",
      visibility: "workspace",
    });
    expect(proj.ok).toBe(true);
    if (!proj.ok) return;

    const libSingle = await h.work.createWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      input: {
        name: "Stage",
        fieldType: "single_select",
        options: [
          { label: "Alpha", color: "blue" },
          { label: "Beta", color: "green" },
        ],
      },
    });
    expect(libSingle.ok).toBe(true);
    if (!libSingle.ok) return;
    const singleAlpha = libSingle.data.field.options[0]!;
    const singleBeta = libSingle.data.field.options[1]!;

    const libMulti = await h.work.createWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      input: {
        name: "Tags",
        fieldType: "multi_select",
        options: [
          { label: "Core", color: "blue" },
          { label: "Temp", color: "amber" },
        ],
      },
    });
    expect(libMulti.ok).toBe(true);
    if (!libMulti.ok) return;
    const multiCore = libMulti.data.field.options[0]!;
    const multiTemp = libMulti.data.field.options[1]!;

    const adoptSingle = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: proj.data.project.id,
      input: { libraryFieldId: libSingle.data.field.id, required: false },
    });
    const adoptMulti = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: proj.data.project.id,
      input: { libraryFieldId: libMulti.data.field.id, required: false },
    });
    expect(adoptSingle.ok && adoptMulti.ok).toBe(true);
    if (!adoptSingle.ok || !adoptMulti.ok) return;

    const task = await h.work.createTask(h.adminActor, proj.data.project.id, {
      title: "Option cleanup task",
    });
    expect(task.ok).toBe(true);
    if (!task.ok) return;

    const setRes = await h.work.setTaskCustomFieldValues({
      actor: h.adminActor,
      taskId: task.data.task.id,
      input: { expectedTaskVersion: task.data.task.version,
        values: {
          [adoptSingle.data.field.id]: singleBeta.id,
          [adoptMulti.data.field.id]: [multiCore.id, multiTemp.id],
        },
      },
    });
    expect(setRes.ok).toBe(true);

    // Soft-delete both linked fields (with reviewed removalGuard since values exist)
    const singlePreview = await h.work.listCustomFields({
      actor: h.adminActor,
      projectId: proj.data.project.id,
      usageFor: adoptSingle.data.field.id,
    });
    const multiPreview = await h.work.listCustomFields({
      actor: h.adminActor,
      projectId: proj.data.project.id,
      usageFor: adoptMulti.data.field.id,
    });
    expect(singlePreview.ok && multiPreview.ok).toBe(true);
    if (!singlePreview.ok || !multiPreview.ok) return;

    const delSingle = await h.work.deleteCustomField({
      actor: h.adminActor,
      projectId: proj.data.project.id,
      fieldId: adoptSingle.data.field.id,
      expectedVersion: adoptSingle.data.field.version,
      removalGuard: singlePreview.data.removal!.guard,
    });
    const delMulti = await h.work.deleteCustomField({
      actor: h.adminActor,
      projectId: proj.data.project.id,
      fieldId: adoptMulti.data.field.id,
      expectedVersion: adoptMulti.data.field.version,
      removalGuard: multiPreview.data.removal!.guard,
    });
    expect(delSingle.ok && delMulti.ok).toBe(true);
    if (!delSingle.ok || !delMulti.ok) return;

    // Remove Beta and Temp from the library while both project fields are soft-deleted
    const updSingle = await h.work.updateWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libSingle.data.field.id,
      input: {
        expectedVersion: libSingle.data.field.version,
        options: [{ id: singleAlpha.id, label: "Alpha", color: "blue" }],
      },
    });
    const updMulti = await h.work.updateWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libMulti.data.field.id,
      input: {
        expectedVersion: libMulti.data.field.version,
        options: [{ id: multiCore.id, label: "Core", color: "blue" }],
      },
    });
    expect(updSingle.ok && updMulti.ok).toBe(true);

    // Restore both linked fields — stale removed option IDs must be cleaned up atomically
    const restSingle = await h.work.restoreCustomField({
      actor: h.adminActor,
      projectId: proj.data.project.id,
      expectedVersion: delSingle.data.field.version,
      fieldId: adoptSingle.data.field.id,
    });
    const restMulti = await h.work.restoreCustomField({
      actor: h.adminActor,
      projectId: proj.data.project.id,
      expectedVersion: delMulti.data.field.version,
      fieldId: adoptMulti.data.field.id,
    });
    expect(restSingle.ok && restMulti.ok).toBe(true);

    const hydrated = await h.work.getTask(h.adminActor, task.data.task.id);
    expect(hydrated.ok).toBe(true);
    if (!hydrated.ok) return;
    expect(hydrated.data.task.customFields?.[adoptSingle.data.field.id]).toBeUndefined();
    expect(hydrated.data.task.customFields?.[adoptMulti.data.field.id]).toEqual([multiCore.id]);
  });
});
