import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
  deliverNext,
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

const targetDb = process.env.PROOD_TEST_DB as DbDriverKind | undefined;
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
    const dir = mkdtempSync(join(tmpdir(), "prood-p23-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for postgres tests");
    const schemaName = `prood_p23_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    await createPostgresSchema(connectionString, schemaName);
    db = createPostgresDatabase({ connectionString, schema: schemaName });
    cleanups.push(async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schemaName);
    });
  }

  await db.migrate();
  const idGenerator = createSystemIdGenerator();
  const clock = { now: () => new Date("2026-12-19T05:00:00.000Z") };
  const realtimeHub = createRealtimeHub();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });

  const adminId = idGenerator.next("usr");
  const approverId = idGenerator.next("usr");
  const salesId = idGenerator.next("usr");
  const workspaceId = idGenerator.next("wks");
  const nowIso = clock.now().toISOString();

  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: workspaceId,
      slug: "phase23-ws",
      name: "Phase 23 WS",
      createdAt: nowIso,
    });
    for (const [id, email, name, role] of [
      [adminId, "admin@p23.test", "Admin", "admin"],
      [approverId, "approver@p23.test", "Approver", "member"],
      [salesId, "sales@p23.test", "Sales Lead", "member"],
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

  const actor = (userId: UserId): AuditActorContext => ({
    userId,
    actorType: "user",
    channel: "web",
  });

  const prjRes = await work.createProject(actor(adminId), workspaceId, {
    name: "Deals",
    visibility: "workspace",
  });
  if (!prjRes.ok) throw new Error("Failed to create project");
  const project = prjRes.data.project;

  async function drainDeliveries() {
    let count = 0;
    while (count < 10) {
      const processed = await deliverNext(
        { uow: db.uow, clock, idGenerator },
        workspaceId,
        async (d) => {
          const runId = idGenerator.next("out");
          await work.executeAutomation(
            d.organization,
            d.event,
            d.rule,
            runId,
            d.project,
            d.revision,
          );
          return runId;
        },
      );
      if (!processed) break;
      count += 1;
    }
    return count;
  }

  return {
    db,
    idGenerator,
    clock,
    work,
    workspaceId,
    project,
    adminId,
    approverId,
    salesId,
    admin: actor(adminId),
    approver: actor(approverId),
    sales: actor(salesId),
    drainDeliveries,
  };
}

describe("Phase 23 custom-field automation contracts", () => {
  it("runs price >= 1,000,000 dry-run, publish, execute, same-value no-op, undo, and 409 after edit", async () => {
    const h = await setupHarness();
    const priceField = await h.work.createCustomField({
      actor: h.admin,
      projectId: h.project.id,
      input: { name: "Price", fieldType: "number" },
    });
    if (!priceField.ok) throw new Error("price field failed");
    const priceId = priceField.data.field.id;

    const taskRes = await h.work.createTask(h.admin, h.project.id, {
      title: "Enterprise deal",
    });
    if (!taskRes.ok) throw new Error("task failed");
    const taskId = taskRes.data.task.id;

    const def = {
      when: "custom_field.changed" as const,
      triggerFieldId: priceId,
      apply: true,
      reversible: true,
      conditions: {
        combinator: "and" as const,
        conditions: [{ kind: "clause" as const, fieldId: priceId, op: "gte" as const, value: 1_000_000 }],
      },
      action: { field: "assigneeId" as const, value: h.approverId },
    };

    // Dry-run before publish performs zero writes
    const sim = await h.work.simulateAutomation(h.admin, h.project.id, "high-price", taskId, def);
    expect(sim.ok).toBe(true);
    if (sim.ok) {
      expect(sim.data.dryRun).toBe(true);
      expect(sim.data.status).toBe("skipped");
      expect(sim.data.referenceDate).toBe("2026-12-19");
      expect(sim.data.conditionTrace?.[0]?.matched).toBe(false);
    }

    const pub = await h.work.manageAutomation(h.admin, h.project.id, "high-price", {
      op: "publish",
      revision: 0,
      delegate: h.adminId,
      definition: def,
    });
    expect(pub.ok).toBe(true);

    // 999,999 -> skipped (condition not met)
    await h.work.setTaskCustomFieldValues({
      actor: h.admin,
      taskId,
      input: { values: { [priceId]: 999_999 } },
    });
    expect(await h.drainDeliveries()).toBe(0);

    // 1,000,000 -> assigns approver
    await h.work.setTaskCustomFieldValues({
      actor: h.admin,
      taskId,
      input: { values: { [priceId]: 1_000_000 } },
    });
    expect(await h.drainDeliveries()).toBe(1);

    const afterApply = await h.work.getTask(h.admin, taskId);
    expect(afterApply.ok).toBe(true);
    if (!afterApply.ok) return;
    expect(afterApply.data.task.assigneeId).toBe(h.approverId);

    // Find run id from history and undo cleanly (before any subsequent save bumps task.version)
    const hist = await h.work.automationHistory(h.admin, h.project.id, taskId, "high-price");
    expect(hist.ok).toBe(true);
    if (!hist.ok) return;
    const appliedEntry = hist.data.entries.find((e) => e.event === "automation.applied");
    expect(appliedEntry?.run).toBeTruthy();
    expect(appliedEntry?.actions).toContain("undo");

    const undo = await h.work.decideAutomation(
      h.admin,
      h.project.id,
      "high-price",
      appliedEntry!.run!,
      "undo",
    );
    expect(undo.ok).toBe(true);
    const afterUndo = await h.work.getTask(h.admin, taskId);
    expect(afterUndo.ok).toBe(true);
    if (afterUndo.ok) expect(afterUndo.data.task.assigneeId).toBeNull();

    // Same-value re-save (still 1,000,000) must NOT trigger again
    await h.work.setTaskCustomFieldValues({
      actor: h.admin,
      taskId,
      input: { values: { [priceId]: 1_000_000 } },
    });
    expect(await h.drainDeliveries()).toBe(0);

    // Subsequent edit blocks undo with 409
    await h.work.setTaskCustomFieldValues({
      actor: h.admin,
      taskId,
      input: { values: { [priceId]: 2_000_000 } },
    });
    expect(await h.drainDeliveries()).toBe(1);
    await h.work.updateTask(h.admin, taskId, {
      expectedVersion: (await h.work.getTask(h.admin, taskId)).ok
        ? ((await h.work.getTask(h.admin, taskId)) as { ok: true; data: { task: { version: number } } }).data.task.version
        : 1,
      title: "Edited title",
    });
    const hist2 = await h.work.automationHistory(h.admin, h.project.id, taskId, "high-price");
    if (!hist2.ok) return;
    const secondRun = hist2.data.entries.find(
      (e) => e.event === "automation.applied" && e.run !== appliedEntry!.run,
    );
    const blockedUndo = await h.work.decideAutomation(
      h.admin,
      h.project.id,
      "high-price",
      secondRun!.run!,
      "undo",
    );
    expect(blockedUndo.ok).toBe(false);
    if (!blockedUndo.ok) expect(blockedUndo.status).toBe(409);
  });

  it("supports task.created with initial custom fields, relative dates, compound actions, and replay idempotency", async () => {
    const h = await setupHarness();
    const tierRes = await h.work.createCustomField({
      actor: h.admin,
      projectId: h.project.id,
      input: {
        name: "Tier",
        fieldType: "single_select",
        options: [{ label: "VIP", color: "purple" }],
      },
    });
    const dateRes = await h.work.createCustomField({
      actor: h.admin,
      projectId: h.project.id,
      input: { name: "Review Date", fieldType: "date" },
    });
    if (!tierRes.ok || !dateRes.ok) throw new Error("fields failed");
    const tierId = tierRes.data.field.id;
    const vipOptId = tierRes.data.field.options[0]!.id;
    const dateId = dateRes.data.field.id;
    const doneStatus = h.project.statuses[h.project.statuses.length - 1]!.id;

    const pub = await h.work.manageAutomation(h.admin, h.project.id, "vip-intake", {
      op: "publish",
      revision: 0,
      delegate: h.adminId,
      definition: {
        when: "task.created",
        apply: true,
        reversible: true,
        conditions: {
          combinator: "and",
          conditions: [{ kind: "clause", fieldId: tierId, op: "eq", value: vipOptId }],
        },
        action: { field: "customField", fieldId: dateId, value: { relativeDays: 0 } },
        extraActions: [
          { type: "set_status", statusId: doneStatus },
          { type: "set_assignee", assigneeId: h.salesId },
          { type: "add_comment", body: "VIP intake routed" },
        ],
      },
    });
    expect(pub.ok).toBe(true);

    const taskRes = await h.work.createTask(h.admin, h.project.id, {
      title: "VIP Onboarding",
      customFields: { [tierId]: vipOptId },
    });
    if (!taskRes.ok) throw new Error("createTask failed");
    const taskId = taskRes.data.task.id;

    expect(await h.drainDeliveries()).toBe(1);
    const updated = await h.work.getTask(h.admin, taskId);
    expect(updated.ok).toBe(true);
    if (!updated.ok) return;
    expect(updated.data.task.customFields?.[dateId]).toBe("2026-12-19");
    expect(updated.data.task.statusId).toBe(doneStatus);
    expect(updated.data.task.assigneeId).toBe(h.salesId);

    // Replay same run must be idempotent (no duplicate comment)
    const hist = await h.work.automationHistory(h.admin, h.project.id, taskId, "vip-intake");
    if (!hist.ok) return;
    const applied = hist.data.entries.find((e) => e.event === "automation.applied")!;
    const delivery = await h.db.uow.run((repos) =>
      repos.automation.lookup(h.workspaceId, applied.run!),
    );
    const replay = await h.work.executeAutomation(
      delivery!.organization,
      delivery!.event,
      delivery!.rule,
      applied.run!,
      delivery!.project,
      delivery!.revision,
    );
    expect(replay.status).toBe("applied");

    const comments = await h.db.uow.run((repos) => repos.taskComments.listByTask(taskId));
    expect(comments).toHaveLength(1);

    // Undo reverts primary custom field + compound status + compound assignee atomically
    const undo = await h.work.decideAutomation(
      h.admin,
      h.project.id,
      "vip-intake",
      applied.run!,
      "undo",
    );
    expect(undo.ok).toBe(true);
    const reverted = await h.work.getTask(h.admin, taskId);
    expect(reverted.ok).toBe(true);
    if (!reverted.ok) return;
    expect(reverted.data.task.customFields?.[dateId]).toBeUndefined();
    expect(reverted.data.task.assigneeId).toBeNull();
  });

  it("prevents cycles and blocks deleting referenced fields/options until rules stop (UX-165/166)", async () => {
    const h = await setupHarness();
    const fA = await h.work.createCustomField({
      actor: h.admin,
      projectId: h.project.id,
      input: {
        name: "Stage",
        fieldType: "single_select",
        options: [{ label: "Draft", color: "slate" }, { label: "Final", color: "green" }],
      },
    });
    const fB = await h.work.createCustomField({
      actor: h.admin,
      projectId: h.project.id,
      input: { name: "Mirror", fieldType: "text" },
    });
    if (!fA.ok || !fB.ok) throw new Error("fields failed");
    const stageId = fA.data.field.id;
    const draftOpt = fA.data.field.options[0]!.id;
    const finalOpt = fA.data.field.options[1]!.id;
    const mirrorId = fB.data.field.id;

    // Rule A->B and Rule B->A form a cycle
    expect(
      (
        await h.work.manageAutomation(h.admin, h.project.id, "rule-a", {
          op: "publish",
          revision: 0,
          delegate: h.adminId,
          definition: {
            when: "custom_field.changed",
            triggerFieldId: stageId,
            apply: true,
            conditions: {
              combinator: "and",
              conditions: [{ kind: "clause", fieldId: stageId, op: "eq", value: draftOpt }],
            },
            action: { field: "customField", fieldId: mirrorId, value: "from-a" },
          },
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await h.work.manageAutomation(h.admin, h.project.id, "rule-b", {
          op: "publish",
          revision: 0,
          delegate: h.adminId,
          definition: {
            when: "custom_field.changed",
            triggerFieldId: mirrorId,
            apply: true,
            action: { field: "customField", fieldId: stageId, value: finalOpt },
          },
        })
      ).ok,
    ).toBe(true);

    const taskRes = await h.work.createTask(h.admin, h.project.id, { title: "Cycle Task" });
    if (!taskRes.ok) throw new Error("task failed");
    await h.work.setTaskCustomFieldValues({
      actor: h.admin,
      taskId: taskRes.data.task.id,
      input: { values: { [stageId]: draftOpt } },
    });
    // rule-a runs -> triggers rule-b -> rule-b runs -> rule-a is blocked with reason: "cycle"
    await h.drainDeliveries();
    const hist = await h.work.automationHistory(h.admin, h.project.id, taskRes.data.task.id);
    expect(hist.ok).toBe(true);
    if (hist.ok) {
      expect(hist.data.entries.some((e) => e.reason === "cycle")).toBe(true);
    }

    // UX-165: deletion preview blocks with "automation" and lists affected rules
    const listPreview = await h.work.listCustomFields({
      actor: h.admin,
      projectId: h.project.id,
      usageFor: stageId,
    });
    expect(listPreview.ok).toBe(true);
    if (!listPreview.ok) return;
    expect(listPreview.data.removal?.blockers).toContain("automation");
    expect(listPreview.data.removal?.automationRules?.map((r) => r.rule)).toEqual([
      "rule-a",
      "rule-b",
    ]);

    const delBlocked = await h.work.deleteCustomField({
      actor: h.admin,
      projectId: h.project.id,
      fieldId: stageId,
      expectedVersion: fA.data.field.version,
      removalGuard: listPreview.data.removal!.guard,
    });
    expect(delBlocked.ok).toBe(false);
    if (!delBlocked.ok) expect(delBlocked.status).toBe(409);

    // Removing referenced option fails with 409
    const optDel = await h.work.updateCustomField({
      actor: h.admin,
      projectId: h.project.id,
      fieldId: stageId,
      input: {
        expectedVersion: fA.data.field.version,
        options: [{ id: draftOpt, label: "Draft", color: "slate" }],
      },
    });
    expect(optDel.ok).toBe(false);
    if (!optDel.ok) expect(optDel.status).toBe(409);

    // Renaming referenced option succeeds (ID stability!)
    const optRename = await h.work.updateCustomField({
      actor: h.admin,
      projectId: h.project.id,
      fieldId: stageId,
      input: {
        expectedVersion: fA.data.field.version,
        options: [
          { id: draftOpt, label: "Initial Draft", color: "slate" },
          { id: finalOpt, label: "Finalized", color: "green" },
        ],
      },
    });
    expect(optRename.ok).toBe(true);
  });
});
