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
    const dir = mkdtempSync(join(tmpdir(), "prood-p26-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for postgres tests");
    const schemaName = `prood_p26_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
    await createPostgresSchema(connectionString, schemaName);
    db = createPostgresDatabase({ connectionString, schema: schemaName });
    cleanups.push(async () => {
      await db.close();
      await dropPostgresSchema(connectionString, schemaName);
    });
  }

  const migrated = await db.migrate();
  const idGenerator = createSystemIdGenerator();
  const clock = { now: () => new Date("2026-12-20T09:00:00.000Z") };
  const realtimeHub = createRealtimeHub();
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });

  const workspaceId = idGenerator.next("wks");
  const adminId = idGenerator.next("usr");
  const memberId = idGenerator.next("usr");

  await db.uow.run(async (repos) => {
    const nowIso = clock.now().toISOString();
    await repos.workspaces.create({
      id: workspaceId,
      slug: "phase26-ws",
      name: "Phase 26 WS",
      createdAt: nowIso,
    });
    for (const [id, email, name, role] of [
      [adminId, "admin@p26.test", "Admin", "admin"],
      [memberId, "member@p26.test", "Member", "member"],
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
    idGenerator,
    clock,
    workspaceId,
    adminId,
    memberId,
    adminActor: makeActor(adminId),
    memberActor: makeActor(memberId),
  };
}

describe(`Phase 26 project templates & reuse contracts (${targetDb})`, () => {
  it("migrates to v62, previews clone, and clones custom fields, deps, shared tabs, and paused automations safely", async () => {
    const h = await setupHarness();
    expect(h.migrated.currentVersion).toBe(90);

    const srcRes = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Source Blueprint",
      visibility: "workspace",
    });
    expect(srcRes.ok).toBe(true);
    if (!srcRes.ok) return;
    const src = srcRes.data.project;

    const otherRes = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "External Project",
      visibility: "workspace",
    });
    expect(otherRes.ok).toBe(true);
    if (!otherRes.ok) return;

    const secRes = await h.work.createProjectSection(h.adminActor, src.id, { name: "Build" });
    expect(secRes.ok).toBe(true);
    if (!secRes.ok) return;

    // Workspace custom field library entry adopted into source project
    const libRes = await h.work.createWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      input: {
        name: "Budget",
        fieldType: "number",
        unit: "USD",
      },
    });
    expect(libRes.ok).toBe(true);
    if (!libRes.ok) return;

    const cfNumRes = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: src.id,
      input: {
        libraryFieldId: libRes.data.field.id,
      },
    });
    expect(cfNumRes.ok).toBe(true);
    if (!cfNumRes.ok) return;

    const cfUserRes = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: src.id,
      input: {
        name: "Reviewer",
        fieldType: "user",
      },
    });
    expect(cfUserRes.ok).toBe(true);
    if (!cfUserRes.ok) return;

    const t1Res = await h.work.createTask(h.adminActor, src.id, {
      title: "Design",
      sectionId: secRes.data.section.id,
      assigneeId: h.adminId,
      startOn: "2026-12-10",
      dueOn: "2026-12-12",
      customFields: {
        [cfNumRes.data.field.id]: 1200,
        [cfUserRes.data.field.id]: h.adminId,
      },
    });
    const t2Res = await h.work.createTask(h.adminActor, src.id, {
      title: "Implement",
      sectionId: secRes.data.section.id,
      startOn: "2026-12-13",
      dueOn: "2026-12-15",
    });
    const extTaskRes = await h.work.createTask(h.adminActor, otherRes.data.project.id, {
      title: "External",
    });
    expect(t1Res.ok && t2Res.ok && extTaskRes.ok).toBe(true);
    if (!t1Res.ok || !t2Res.ok || !extTaskRes.ok) return;

    // Intra-project + external dependencies
    await h.work.createTaskDependency(h.adminActor, t1Res.data.task.id, {
      type: "blocks",
      expectedVersion: t1Res.data.task.version, targetTaskId: t2Res.data.task.id,
    });
    await h.work.createTaskDependency(h.adminActor, extTaskRes.data.task.id, {
      type: "blocks",
      expectedVersion: extTaskRes.data.task.version, targetTaskId: t2Res.data.task.id,
    });

    // Shared view tab + shared & personal layouts
    const tabRes = await h.work.createProjectViewTab(h.adminActor, src.id, {
      name: "Board CF",
      viewKind: "board",
      layout: {
        groupBy: "custom_field",
        groupByFieldId: cfNumRes.data.field.id,
        boardCardFields: [cfNumRes.data.field.id],
      },
    });
    expect(tabRes.ok).toBe(true);
    if (!tabRes.ok) return;

    await h.db.uow.run(async (repos) => {
      await repos.projectViewTabs.saveLayout(src.id, null, {
        order: ["list", tabRes.data.tab.id],
        hidden: [],
        defaultKey: tabRes.data.tab.id,
      });
      await repos.projectViewTabs.saveLayout(src.id, h.adminId, {
        order: ["board", "list"],
        hidden: ["timeline"],
        defaultKey: "board",
      });
      await repos.automation.save(
        {
          workspaceId: h.workspaceId,
          project: src.id,
          rule: "auto_done",
          revision: 1,
          delegation: 1,
          actor: h.adminId,
          enabled: true,
          definition: {
            when: "status.changed",
            to: src.statuses[0]!.id,
            action: { field: "assigneeId", value: h.adminId },
            httpRequest: { method: "POST", url: "https://example.com/hook", credentialRef: "cred_1" },
          } as never,
          createdAt: h.clock.now().toISOString(),
          updatedAt: h.clock.now().toISOString(),
        },
        0,
      );
    });

    const preview = await h.work.previewCloneProject(h.adminActor, src.id);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.counts.tasksCount).toBe(2);
    expect(preview.data.counts.dependenciesCount).toBe(1);
    expect(preview.data.counts.customFieldsCount).toBe(2);
    expect(preview.data.counts.libraryLinkedFieldsCount).toBe(1);
    expect(preview.data.counts.viewTabsCount).toBe(1);
    expect(preview.data.counts.automationRulesCount).toBe(1);
    expect(preview.data.counts.sensitiveAutomationCount).toBe(1);
    expect(preview.data.excludedItems).toContain("personalLayouts");
    expect(preview.data.excludedItems).toContain("httpCredentialsAndDelegations");

    const clonedRes = await h.work.cloneProject(h.adminActor, src.id, {
      name: "Cloned Blueprint",
      baseDate: "2027-02-01",
      includeTasks: true,
      includeDependencies: true,
      includeCustomFields: true,
      includeViewTabs: true,
      includeAutomations: true,
    });
    expect(clonedRes.ok).toBe(true);
    if (!clonedRes.ok) return;
    const cloned = clonedRes.data.project;

    // Tasks shifted by baseDate, assignee stripped, number CF copied, user CF stripped
    const clonedTasks = await h.work.listProjectTasks(h.adminActor, cloned.id);
    expect(clonedTasks.ok).toBe(true);
    if (!clonedTasks.ok) return;
    const design = clonedTasks.data.tasks.find((t) => t.title === "Design")!;
    const impl = clonedTasks.data.tasks.find((t) => t.title === "Implement")!;
    expect(design.startOn).toBe("2027-02-01");
    expect(design.dueOn).toBe("2027-02-03");
    expect(impl.startOn).toBe("2027-02-04");
    expect(design.assigneeId).toBeNull();

    const clonedFields = await h.work.listCustomFields({
      actor: h.adminActor,
      projectId: cloned.id,
    });
    expect(clonedFields.ok).toBe(true);
    if (!clonedFields.ok) return;
    const clonedBudget = clonedFields.data.fields.find((f) => f.name === "Budget")!;
    const clonedReviewer = clonedFields.data.fields.find((f) => f.name === "Reviewer")!;
    expect(clonedBudget.libraryFieldId).toBe(libRes.data.field.id);
    expect(design.customFields?.[clonedBudget.id]).toBe(1200);
    expect(design.customFields?.[clonedReviewer.id]).toBeUndefined();

    // Shared layout copied, personal layout NOT copied, custom field layout key remapped
    await h.db.uow.run(async (repos) => {
      const clonedTabs = await repos.projectViewTabs.listByProject(cloned.id);
      expect(clonedTabs).toHaveLength(1);
      expect(clonedTabs[0]!.layout.groupByFieldId).toBe(clonedBudget.id);
      const layouts = await repos.projectViewTabs.readLayouts(cloned.id, h.adminId);
      expect(layouts.shared?.defaultKey).toBe(clonedTabs[0]!.id);
      expect(layouts.personal).toBeNull();

      // Only intra-project dependency copied
      const deps = await repos.taskDependencies.listByTaskIds(h.workspaceId, [design.id, impl.id]);
      expect(deps).toHaveLength(1);
      expect(deps[0]!.blockerTaskId).toBe(design.id);
      expect(deps[0]!.blockedTaskId).toBe(impl.id);

      // Automation rule copied paused with stripped sensitive refs & delegation=0
      const rules = await repos.automation.rules(cloned.id);
      expect(rules).toHaveLength(1);
      expect(rules[0]!.enabled).toBe(false);
      expect(rules[0]!.delegation).toBe(0);
      expect((await repos.outbox.listByWorkspace(h.workspaceId)).filter(e =>
        e.eventType === "automation.rule.cloned_paused" && e.projectId === cloned.id))
        .toEqual([expect.objectContaining({
          actorUserId: h.adminId, outcome: "succeeded",
          payload: expect.objectContaining({ rule: "auto_done", enabled: false, requiresReapproval: true }),
        })]);
      const def = rules[0]!.definition as unknown as Record<string, unknown>;
      expect((def.httpRequest as Record<string, unknown>)?.credentialRef).toBeUndefined();
      expect((def.action as Record<string, unknown>)?.value).toBeNull();
    });
  });

  it("supports private template visibility, versioning with diffs, pinned version apply, and readable derived counts", async () => {
    const h = await setupHarness();

    const srcRes = await h.work.createProject(h.memberActor, h.workspaceId, {
      name: "Member Template Src",
      visibility: "workspace",
    });
    expect(srcRes.ok).toBe(true);
    if (!srcRes.ok) return;
    const src = srcRes.data.project;
    await h.work.createProjectSection(h.memberActor, src.id, { name: "Phase A" });
    await h.work.createTask(h.memberActor, src.id, { title: "Kickoff" });

    // Private template created by member -> invisible to other non-admin, visible to creator & admin
    const privRes = await h.work.createProjectTemplate(h.memberActor, h.workspaceId, {
      name: "Private Blueprint",
      visibility: "private",
      sourceProjectId: src.id,
      includeTasks: true,
      changeNote: "Initial draft",
    });
    expect(privRes.ok).toBe(true);
    if (!privRes.ok) return;
    const tpl = privRes.data.template;
    expect(tpl.visibility).toBe("private");
    expect(tpl.latestVersion).toBe(1);

    // Admin can see private template; update visibility to workspace for sharing
    const adminList = await h.work.listProjectTemplates(h.adminActor, h.workspaceId);
    expect(adminList.ok && adminList.data.templates.some((t) => t.id === tpl.id)).toBe(true);

    // Apply v1 into a private derived project owned by admin
    const derivedPriv = await h.work.applyProjectTemplate(
      h.adminActor,
      h.workspaceId,
      tpl.id,
      { name: "Derived Private", visibility: "private" },
    );
    expect(derivedPriv.ok).toBe(true);
    if (!derivedPriv.ok) return;
    expect(derivedPriv.data.project.sourceTemplateId).toBe(tpl.id);
    expect(derivedPriv.data.project.sourceTemplateVersion).toBe(1);
    expect(derivedPriv.data.createdTaskCount).toBe(1);

    // Modify source project & publish v2
    await h.work.createProjectSection(h.memberActor, src.id, { name: "Phase B" });
    await h.work.createTask(h.memberActor, src.id, { title: "Launch" });

    const v2Res = await h.work.updateProjectTemplate(h.memberActor, tpl.id, {
      visibility: "workspace",
      sourceProjectId: src.id,
      includeTasks: true,
      changeNote: "Added Phase B and Launch",
      expectedVersion: 1,
    });
    expect(v2Res.ok).toBe(true);
    if (!v2Res.ok) return;
    expect(v2Res.data.template.latestVersion).toBe(2);

    // Check version history, diff, and readable derived count privacy
    const memberVers = await h.work.listProjectTemplateVersions(h.memberActor, tpl.id);
    expect(memberVers.ok).toBe(true);
    if (!memberVers.ok) return;
    expect(memberVers.data.versions).toHaveLength(2);
    expect(memberVers.data.versions[0]!.version).toBe(2);
    expect(memberVers.data.versions[0]!.changeNote).toBe("Added Phase B and Launch");
    expect(memberVers.data.versions[0]!.diffFromPrevious?.sectionsAdded).toBe(1);
    expect(memberVers.data.versions[0]!.diffFromPrevious?.tasksAdded).toBe(1);
    expect(memberVers.data.versions[0]!.diffFromPrevious?.visibilityChanged).toBe(true);
    expect(memberVers.data.totalDerivedProjectCount).toBe(1);
    expect(memberVers.data.readableDerivedProjectCount).toBe(0);

    // Non-destructive guarantee: v1 derived project still has only 1 task
    const derivedTasks = await h.work.listProjectTasks(h.adminActor, derivedPriv.data.project.id);
    expect(derivedTasks.ok && derivedTasks.data.tasks.length).toBe(1);

    // Pinning templateVersion: 1 creates project from v1 snapshot, not v2
    const pinnedV1 = await h.work.applyProjectTemplate(
      h.memberActor,
      h.workspaceId,
      tpl.id,
      { name: "Pinned V1", templateVersion: 1 },
    );
    expect(pinnedV1.ok).toBe(true);
    if (!pinnedV1.ok) return;
    expect(pinnedV1.data.project.sourceTemplateVersion).toBe(1);
    expect(pinnedV1.data.createdTaskCount).toBe(1);

    // Applying latest creates project from v2 snapshot
    const latestV2 = await h.work.applyProjectTemplate(
      h.memberActor,
      h.workspaceId,
      tpl.id,
      { name: "Latest V2" },
    );
    expect(latestV2.ok).toBe(true);
    if (!latestV2.ok) return;
    expect(latestV2.data.project.sourceTemplateVersion).toBe(2);
    expect(latestV2.data.createdTaskCount).toBe(2);
  });

  it("handles Codex regression fixes: inherited subtask preview, duplicate sections on clone, subtask custom fields, built-in shared tab layout, stable task diff keys, and task template subtask startOffsetDays", async () => {
    const h = await setupHarness();

    // 1. Project with built-in shared tab layout only + duplicate section names + inherited subtask with CF + dep
    const projRes = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Edge Cases Source",
      visibility: "workspace",
    });
    expect(projRes.ok).toBe(true);
    if (!projRes.ok) return;
    const proj = projRes.data.project;

    const sec1 = await h.work.createProjectSection(h.adminActor, proj.id, { name: "Sprint" });
    const sec2 = await h.work.createProjectSection(h.adminActor, proj.id, { name: "Sprint" });
    expect(sec1.ok && sec2.ok).toBe(true);
    if (!sec1.ok || !sec2.ok) return;

    const cfRes = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: proj.id,
      input: { name: "Points", fieldType: "number" },
    });
    expect(cfRes.ok).toBe(true);
    if (!cfRes.ok) return;

    const root = await h.work.createTask(h.adminActor, proj.id, {
      title: "Parent",
      sectionId: sec1.data.section.id,
    });
    expect(root.ok).toBe(true);
    if (!root.ok) return;

    const sub = await h.work.createTask(h.adminActor, proj.id, {
      title: "Child",
      parentTaskId: root.data.task.id,
      inheritParentProject: true,
      customFields: { [cfRes.data.field.id]: 5 },
    });
    expect(sub.ok).toBe(true);
    if (!sub.ok) return;

    await h.work.createTaskDependency(h.adminActor, root.data.task.id, {
      type: "blocks",
      expectedVersion: root.data.task.version, targetTaskId: sub.data.task.id,
    });

    // Save built-in shared tab layout (no custom view tabs)
    await h.db.uow.run(async (repos) => {
      await repos.projectViewTabs.saveLayout(proj.id, null, {
        order: ["board", "list", "timeline"],
        hidden: ["timeline"],
        defaultKey: "board",
      });
    });

    // View targeting first duplicate-named section
    const tabRes = await h.work.createProjectViewTab(h.adminActor, proj.id, {
      name: "First Sprint",
      viewKind: "list",
      filters: { section: [sec1.data.section.id], status: ["none"] },
    });
    expect(tabRes.ok).toBe(true);

    // Preview must collect inherited subtask and count root->subtask dep as internal
    const prev = await h.work.previewCloneProject(h.adminActor, proj.id);
    expect(prev.ok).toBe(true);
    if (!prev.ok) return;
    expect(prev.data.counts.tasksCount).toBe(1);
    expect(prev.data.counts.subtasksCount).toBe(1);
    expect(prev.data.counts.dependenciesCount).toBe(1);

    // Clone keeps distinct section mapping for duplicate names and preserves status:["none"]
    const clonedRes = await h.work.cloneProject(h.adminActor, proj.id, {
      name: "Edge Cases Clone",
      includeTasks: true,
      includeViewTabs: true,
      includeCustomFields: true,
      includeDependencies: true,
    });
    expect(clonedRes.ok).toBe(true);
    if (!clonedRes.ok) return;
    await h.db.uow.run(async (repos) => {
      const clonedTasks = await repos.tasks.listByProject(clonedRes.data.project.id);
      const clonedParent = clonedTasks.find((t) => t.title === "Parent")!;
      const clonedTabs = await repos.projectViewTabs.listByProject(clonedRes.data.project.id);
      expect(clonedTabs[0]!.filters.section).toEqual([clonedParent.sectionId]);
      expect(clonedTabs[0]!.filters.status).toEqual(["none"]);
    });

    // Template snapshot preserves subtask customFields AND built-in shared tab layout (without custom tabs)
    const tplRes = await h.work.createProjectTemplate(h.adminActor, h.workspaceId, {
      name: "Edge Template",
      sourceProjectId: proj.id,
      includeTasks: true,
      includeCustomFields: true,
      includeViewTabs: true,
    });
    expect(tplRes.ok).toBe(true);
    if (!tplRes.ok) return;
    expect(tplRes.data.template.payload.tasks[0]!.subtasks[0]!.customFields).toBeDefined();

    // Apply template with viewTabs stripped -> built-in sharedTabLayout still applied
    const noCustomTabsPayload = { ...tplRes.data.template.payload };
    delete noCustomTabsPayload.viewTabs;
    const builtinTpl = await h.work.createProjectTemplate(h.adminActor, h.workspaceId, {
      name: "Builtin Layout Tpl",
      payload: noCustomTabsPayload,
    });
    expect(builtinTpl.ok).toBe(true);
    if (!builtinTpl.ok) return;
    const applied = await h.work.applyProjectTemplate(
      h.adminActor,
      h.workspaceId,
      builtinTpl.data.template.id,
      { name: "Applied Builtin Layout", includeCustomFields: true, includeViewTabs: true },
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    await h.db.uow.run(async (repos) => {
      const layouts = await repos.projectViewTabs.readLayouts(applied.data.project.id, h.adminId);
      expect(layouts.shared?.defaultKey).toBe("board");
      expect(layouts.shared?.hidden).toContain("timeline");
    });
    const appliedFields = await h.work.listCustomFields({
      actor: h.adminActor,
      projectId: applied.data.project.id,
    });
    const appliedTasks = await h.work.listProjectTasks(h.adminActor, applied.data.project.id, {
      includeSubtasks: ["true"],
    });
    expect(appliedFields.ok && appliedTasks.ok).toBe(true);
    if (!appliedFields.ok || !appliedTasks.ok) return;
    const ptsField = appliedFields.data.fields.find((f) => f.name === "Points")!;
    const appliedChild = appliedTasks.data.tasks.find((t) => t.title === "Child")!;
    expect(appliedChild.customFields?.[ptsField.id]).toBe(5);

    // Replace only root task with a new task -> stable task keys report +1 added / -1 removed
    const currentRoot = await h.work.getTask(h.adminActor, root.data.task.id);
    if (!currentRoot.ok) throw new Error(currentRoot.code);
    const removed = await h.work.deleteTask(h.adminActor, root.data.task.id, {
      expectedVersion: currentRoot.data.task.version,
    });
    expect(removed.ok).toBe(true);
    const replacement = await h.work.createTask(h.adminActor, proj.id, { title: "Replacement Root" });
    expect(replacement.ok).toBe(true);
    const v2Tpl = await h.work.updateProjectTemplate(h.adminActor, tplRes.data.template.id, {
      sourceProjectId: proj.id,
      includeTasks: true,
      expectedVersion: 1,
    });
    expect(v2Tpl.ok).toBe(true);
    const vers = await h.work.listProjectTemplateVersions(h.adminActor, tplRes.data.template.id);
    expect(vers.ok).toBe(true);
    if (!vers.ok) return;
    expect(vers.data.versions[0]!.diffFromPrevious?.tasksAdded).toBeGreaterThanOrEqual(1);
    expect(vers.data.versions[0]!.diffFromPrevious?.tasksRemoved).toBeGreaterThanOrEqual(1);

    // Task template subtask startOffsetDays applied relative to baseDate
    const taskTpl = await h.work.createTaskTemplate(h.adminActor, h.workspaceId, {
      name: "Sub Start Template",
      payload: {
        title: "Root TT",
        description: "",
        taskKind: "task",
        progress: 0,
        statusCategory: "todo",
        startOffsetDays: 0,
        dueOffsetDays: 5,
        subtasks: [
          {
            title: "Sub TT",
            description: "",
            taskKind: "task",
            startOffsetDays: 1,
            dueOffsetDays: 3,
          },
        ],
      },
    });
    expect(taskTpl.ok).toBe(true);
    if (!taskTpl.ok) return;
    const ttApply = await h.work.applyTaskTemplate(
      h.adminActor,
      proj.id,
      taskTpl.data.template.id,
      { baseDate: "2027-04-01" },
    );
    expect(ttApply.ok).toBe(true);
    if (!ttApply.ok) return;
    expect(ttApply.data.subtasks[0]!.startOn).toBe("2027-04-02");
    expect(ttApply.data.subtasks[0]!.dueOn).toBe("2027-04-04");
  });

  it("handles Round-2 Codex fixes: canonical duplicate section in templates, library option rename/fallback, and user-condition automation exclusion", async () => {
    const h = await setupHarness();

    const projRes = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Round2 Source",
      visibility: "workspace",
    });
    expect(projRes.ok).toBe(true);
    if (!projRes.ok) return;
    const proj = projRes.data.project;

    const sec1 = await h.work.createProjectSection(h.adminActor, proj.id, { name: "DupSec" });
    const sec2 = await h.work.createProjectSection(h.adminActor, proj.id, { name: "DupSec" });
    expect(sec1.ok && sec2.ok).toBe(true);
    if (!sec1.ok || !sec2.ok) return;

    // Saved view targets NON-canonical 2nd duplicate section
    const tabRes = await h.work.createProjectViewTab(h.adminActor, proj.id, {
      name: "NonCanonical Sec View",
      viewKind: "list",
      filters: { section: [sec2.data.section.id] },
    });
    expect(tabRes.ok).toBe(true);

    // Workspace library select field with 2 options
    const libRes = await h.work.createWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      input: {
        name: "Tier",
        fieldType: "single_select",
        options: [
          { label: "Gold", color: "amber" },
          { label: "Silver", color: "slate" },
        ],
      },
    });
    expect(libRes.ok).toBe(true);
    if (!libRes.ok) return;
    const libId = libRes.data.field.id;
    const goldOpt = libRes.data.field.options.find((o) => o.label === "Gold")!;
    const silverOpt = libRes.data.field.options.find((o) => o.label === "Silver")!;

    const adopted = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: proj.id,
      input: { libraryFieldId: libId },
    });
    expect(adopted.ok).toBe(true);
    if (!adopted.ok) return;

    const userField = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: proj.id,
      input: { name: "Approver", fieldType: "user" },
    });
    expect(userField.ok).toBe(true);
    if (!userField.ok) return;

    await h.work.createTask(h.adminActor, proj.id, {
      title: "Tiered Task",
      sectionId: sec2.data.section.id,
      customFields: { [adopted.data.field.id]: goldOpt.id },
    });

    // Save automation rule containing a user custom-field condition (must be flagged sensitive & excluded)
    await h.db.uow.run(async (repos) => {
      await repos.automation.save(
        {
          workspaceId: h.workspaceId,
          project: proj.id,
          rule: "user_cond_rule",
          revision: 1,
          delegation: 0,
          actor: h.adminId,
          enabled: true,
          definition: {
            when: "task.created",
            action: { field: "description", value: "ok" },
            conditions: {
              op: "and",
              conditions: [
                {
                  kind: "clause",
                  fieldId: userField.data.field.id,
                  operator: "eq",
                  value: h.adminId,
                },
              ],
            },
          } as never,
          createdAt: h.clock.now().toISOString(),
          updatedAt: h.clock.now().toISOString(),
        },
        0,
      );
    });

    // Preview flags the user-condition rule as sensitive
    const preview = await h.work.previewCloneProject(h.adminActor, proj.id);
    expect(preview.ok).toBe(true);
    if (!preview.ok) return;
    expect(preview.data.counts.sensitiveAutomationCount).toBe(1);

    // Save template: canonical section filter retained, user-condition rule excluded, libraryOptionId stored
    const tplRes = await h.work.createProjectTemplate(h.adminActor, h.workspaceId, {
      name: "Round2 Template",
      sourceProjectId: proj.id,
      includeTasks: true,
      includeCustomFields: true,
      includeViewTabs: true,
      includeAutomations: true,
    });
    expect(tplRes.ok).toBe(true);
    if (!tplRes.ok) return;
    const savedTab = tplRes.data.template.payload.viewTabs![0]!;
    expect(savedTab.filters.section).toEqual(["sec:dupsec"]);
    expect(tplRes.data.template.payload.automations ?? []).toHaveLength(0);
    const savedTier = tplRes.data.template.payload.customFields!.find((f) => f.name === "Tier")!;
    expect(savedTier.options.some((o) => o.libraryOptionId === goldOpt.id)).toBe(true);

    // Rename "Gold" -> "Platinum" in workspace library while preserving ID
    const renamed = await h.work.updateWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libId,
      input: {
        expectedVersion: libRes.data.field.version,
        options: [
          { id: goldOpt.id, label: "Platinum", color: "amber" },
          { id: silverOpt.id, label: "Silver", color: "slate" },
        ],
      },
    });
    expect(renamed.ok).toBe(true);

    // Apply template -> task value still maps to renamed option via libraryOptionId!
    const appliedRenamed = await h.work.applyProjectTemplate(
      h.adminActor,
      h.workspaceId,
      tplRes.data.template.id,
      { name: "Applied Renamed Option", includeCustomFields: true, includeViewTabs: true },
    );
    expect(appliedRenamed.ok).toBe(true);
    if (!appliedRenamed.ok) return;
    const renFields = await h.work.listCustomFields({
      actor: h.adminActor,
      projectId: appliedRenamed.data.project.id,
    });
    const renTasks = await h.work.listProjectTasks(h.adminActor, appliedRenamed.data.project.id);
    expect(renFields.ok && renTasks.ok).toBe(true);
    if (!renFields.ok || !renTasks.ok) return;
    const renTier = renFields.data.fields.find((f) => f.name === "Tier")!;
    expect(renTier.libraryFieldId).toBe(libId);
    expect(renTasks.data.tasks[0]!.customFields?.[renTier.id]).toBe(goldOpt.id);

    // Remove "Gold/Platinum" from library options -> apply falls back to local field without dropping task value
    const removed = await h.work.updateWorkspaceCustomField({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      libraryFieldId: libId,
      input: {
        expectedVersion: renamed.ok ? renamed.data.field.version : 2,
        options: [{ id: silverOpt.id, label: "Silver", color: "slate" }],
      },
    });
    expect(removed.ok).toBe(true);
    const appliedFallback = await h.work.applyProjectTemplate(
      h.adminActor,
      h.workspaceId,
      tplRes.data.template.id,
      { name: "Applied Fallback Local", includeCustomFields: true },
    );
    expect(appliedFallback.ok).toBe(true);
    if (!appliedFallback.ok) return;
    expect(
      (appliedFallback.data.warnings ?? []).some(
        (w) => w.code === "custom_field_library_option_mismatch",
      ),
    ).toBe(true);
    const fbFields = await h.work.listCustomFields({
      actor: h.adminActor,
      projectId: appliedFallback.data.project.id,
    });
    const fbTasks = await h.work.listProjectTasks(h.adminActor, appliedFallback.data.project.id);
    expect(fbFields.ok && fbTasks.ok).toBe(true);
    if (!fbFields.ok || !fbTasks.ok) return;
    const fbTier = fbFields.data.fields.find((f) => f.name === "Tier")!;
    expect(fbTier.libraryFieldId).toBeNull();
    expect(fbTasks.data.tasks[0]!.customFields?.[fbTier.id]).toBeDefined();
  });

  it("orders flat tasks after nested subtask parents regardless of payload array order", async () => {
    const h = await setupHarness();
    const tplRes = await h.work.createProjectTemplate(h.adminActor, h.workspaceId, {
      name: "Mixed Nesting Order",
      payload: {
        kind: "general",
        visibility: "workspace",
        description: "",
        color: null,
        icon: null,
        projectStatus: null,
        statuses: [{ name: "To Do", category: "todo" }],
        sections: [],
        tasks: [
          {
            templateTaskKey: "grandchild",
            parentTaskKey: "sub_1",
            title: "Grandchild Task",
            description: "",
            sectionName: null,
            statusName: "To Do",
            statusCategory: "todo",
            taskKind: "task",
            progress: 0,
            startOffsetDays: null,
            dueOffsetDays: null,
            subtasks: [],
          },
          {
            templateTaskKey: "root_1",
            title: "Outer Root",
            description: "",
            sectionName: null,
            statusName: "To Do",
            statusCategory: "todo",
            taskKind: "task",
            progress: 0,
            startOffsetDays: null,
            dueOffsetDays: null,
            subtasks: [
              {
                templateTaskKey: "sub_1",
                title: "Nested Subtask",
                description: "",
                taskKind: "task",
                dueOffsetDays: null,
              },
            ],
          },
        ],
      },
    });
    expect(tplRes.ok).toBe(true);
    if (!tplRes.ok) return;
    const applied = await h.work.applyProjectTemplate(
      h.adminActor,
      h.workspaceId,
      tplRes.data.template.id,
      { name: "Applied Mixed Order" },
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    const list = await h.work.listProjectTasks(h.adminActor, applied.data.project.id, {
      includeSubtasks: ["true"],
    });
    expect(list.ok).toBe(true);
    if (!list.ok) return;
    const nested = list.data.tasks.find((t) => t.title === "Nested Subtask")!;
    const grandchild = list.data.tasks.find((t) => t.title === "Grandchild Task")!;
    expect(grandchild.parentTaskId).toBe(nested.id);
  });

  it("binds a saved board to the cloned status field even without ordinary custom fields", async () => {
    const h = await setupHarness();
    const source = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Status boards", visibility: "workspace",
    });
    expect(source.ok).toBe(true);
    if (!source.ok) return;
    const project = source.data.project;
    expect(project.statusFieldId).toBeTruthy();
    for (const [name, layout] of [
      ["Workflow", { groupBy: "custom_field", groupByFieldId: project.statusFieldId }],
      ["Done", { groupBy: "completion", showEmptyGroups: false,
        subGroupBy: "custom_field", subGroupByFieldId: project.statusFieldId }],
    ] as const) {
      const view = await h.work.createProjectViewTab(h.adminActor, project.id, { name, viewKind: "board", layout });
      expect(view.ok).toBe(true);
    }
    const clone = await h.work.cloneProject(h.adminActor, project.id, {
      name: "Status boards copy", includeViewTabs: true, includeCustomFields: false,
    });
    expect(clone.ok).toBe(true);
    if (!clone.ok) return;
    const copied = clone.data.project;
    expect(copied.statusFieldId).toBeTruthy();
    expect(copied.statusFieldId).not.toBe(project.statusFieldId);
    const tabs = await h.db.uow.run(repos => repos.projectViewTabs.listByProject(copied.id));
    expect(tabs.map(tab => tab.layout)).toMatchObject([
      { groupBy: "custom_field", groupByFieldId: copied.statusFieldId },
      { groupBy: "completion", showEmptyGroups: false,
        subGroupBy: "custom_field", subGroupByFieldId: copied.statusFieldId },
    ]);
  });

  it("uses unique status keys when cloning projects with case-variant status names", async () => {
    const h = await setupHarness();
    const projRes = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "Case Status Src",
      visibility: "workspace",
    });
    expect(projRes.ok).toBe(true);
    if (!projRes.ok) return;
    const proj = projRes.data.project;

    const stUpper = await h.work.createProjectStatus(h.adminActor, proj.id, {
      name: "Review",
      category: "in_progress",
    });
    const stLower = await h.work.createProjectStatus(h.adminActor, proj.id, {
      name: "review",
      category: "in_progress",
    });
    expect(stUpper.ok && stLower.ok).toBe(true);
    if (!stUpper.ok || !stLower.ok) return;

    await h.work.createProjectViewTab(h.adminActor, proj.id, {
      name: "Upper Review Only",
      viewKind: "list",
      filters: { status: [stUpper.data.status.id] },
    });

    const clonedRes = await h.work.cloneProject(h.adminActor, proj.id, {
      name: "Case Status Clone",
      includeViewTabs: true,
    });
    expect(clonedRes.ok).toBe(true);
    if (!clonedRes.ok) return;
    const upperClone = clonedRes.data.project.statuses.find((s) => s.name === "Review")!;
    await h.db.uow.run(async (repos) => {
      const tabs = await repos.projectViewTabs.listByProject(clonedRes.data.project.id);
      expect(tabs[0]!.filters.status).toEqual([upperClone.id]);
    });
  });

  it("skips malformed automation rule definitions with a warning instead of persisting them", async () => {
    const h = await setupHarness();
    const tplRes = await h.work.createProjectTemplate(h.adminActor, h.workspaceId, {
      name: "Invalid Automation Template",
      visibility: "workspace",
      payload: {
        kind: "general",
        visibility: "workspace",
        description: "",
        color: null,
        icon: null,
        projectStatus: null,
        statuses: [{ name: "To Do", category: "todo" }],
        sections: [{ name: "Main" }],
        tasks: [],
        automations: [
          {
            ruleKey: "bad_rule",
            definition: {},
            requiresReapproval: true,
            strippedSensitiveRefs: [],
          },
        ],
      },
    });
    expect(tplRes.ok).toBe(true);
    if (!tplRes.ok) return;

    const applied = await h.work.applyProjectTemplate(
      h.adminActor,
      h.workspaceId,
      tplRes.data.template.id,
      { name: "Applied Bad Automation", includeAutomations: true },
    );
    expect(applied.ok).toBe(true);
    if (!applied.ok) return;
    expect(
      (applied.data.warnings ?? []).some(
        (w) => w.code === "automation_skipped_invalid_definition",
      ),
    ).toBe(true);
    expect(applied.data.createdAutomationRuleCount).toBe(0);

    await h.db.uow.run(async (repos) => {
      const rules = await repos.automation.rules(applied.data.project.id);
      expect(rules).toHaveLength(0);
    });
  });

  it("keeps custom-field keys stable across template versions when fields are replaced", async () => {
    const h = await setupHarness();
    const projRes = await h.work.createProject(h.adminActor, h.workspaceId, {
      name: "CF Key Stability Src",
      visibility: "workspace",
    });
    expect(projRes.ok).toBe(true);
    if (!projRes.ok) return;
    const proj = projRes.data.project;

    const cf1 = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: proj.id,
      input: { name: "Alpha", fieldType: "text" },
    });
    const cf2 = await h.work.createCustomField({
      actor: h.adminActor,
      projectId: proj.id,
      input: { name: "Beta", fieldType: "number" },
    });
    expect(cf1.ok && cf2.ok).toBe(true);
    if (!cf1.ok || !cf2.ok) return;

    const tpl1 = await h.work.createProjectTemplate(h.adminActor, h.workspaceId, {
      name: "Stable CF Keys",
      sourceProjectId: proj.id,
      includeCustomFields: true,
    });
    expect(tpl1.ok).toBe(true);
    if (!tpl1.ok) return;
    const v1Keys = tpl1.data.template.payload.customFields!.map((f) => f.key);
    expect(v1Keys).toEqual([`cf:${cf1.data.field.id}`, `cf:${cf2.data.field.id}`]);

    // Delete Alpha and publish v2 -> Beta keeps its original key, diff shows removal
    await h.work.deleteCustomField({
      actor: h.adminActor,
      projectId: proj.id,
      expectedVersion: cf1.data.field.version,
      fieldId: cf1.data.field.id,
    });
    const tpl2 = await h.work.updateProjectTemplate(h.adminActor, tpl1.data.template.id, {
      sourceProjectId: proj.id,
      includeCustomFields: true,
      expectedVersion: 1,
    });
    expect(tpl2.ok).toBe(true);
    if (!tpl2.ok) return;
    expect(tpl2.data.template.payload.customFields!.map((f) => f.key)).toEqual([
      `cf:${cf2.data.field.id}`,
    ]);
    const vers = await h.work.listProjectTemplateVersions(h.adminActor, tpl1.data.template.id);
    expect(vers.ok).toBe(true);
    if (!vers.ok) return;
    expect(vers.data.versions[0]!.diffFromPrevious?.customFieldsAdded).toBe(0);
    expect(vers.data.versions[0]!.diffFromPrevious?.customFieldsRemoved).toBe(1);
    expect(vers.data.versions[0]!.diffFromPrevious?.customFieldsChanged).toBe(0);
  });
});
