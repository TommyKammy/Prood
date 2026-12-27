import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type { DbDriverKind, ProjectOverviewResponse } from "@prood/contracts";
import {
  compareInvestments,
  MAX_OVERVIEW_RESOURCES,
  newInvestmentPlan,
  type AuditActorContext,
  type UserId,
} from "@prood/domain";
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
    const dir = mkdtempSync(join(tmpdir(), "prood-p22-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for postgres tests");
    const schemaName = `prood_p22_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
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
  const memberId = idGenerator.next("usr");
  const viewerId = idGenerator.next("usr");
  const outsiderId = idGenerator.next("usr");
  const workspaceId = idGenerator.next("wks");
  const nowIso = clock.now().toISOString();

  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: workspaceId,
      slug: "phase22-ws",
      name: "Phase 22 WS",
      createdAt: nowIso,
    });
    for (const [id, email, name, role] of [
      [adminId, "admin@p22.test", "Admin", "admin"],
      [memberId, "member@p22.test", "Member", "member"],
      [viewerId, "viewer@p22.test", "Viewer", "viewer"],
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
    await repos.users.create({
      id: outsiderId,
      email: "outsider@p22.test",
      displayName: "Outsider",
      isInstanceAdmin: false,
      createdAt: nowIso,
    });
  });

  const actor = (userId: UserId): AuditActorContext => ({
    userId,
    actorType: "user",
    channel: "web",
  });

  const publicRes = await work.createProject(actor(adminId), workspaceId, {
    name: "Overview Main",
    visibility: "workspace",
  });
  if (!publicRes.ok) throw new Error("Failed to create public project");
  const project = publicRes.data.project;

  const privateRes = await work.createProject(actor(adminId), workspaceId, {
    name: "Secret Project",
    visibility: "private",
  });
  if (!privateRes.ok) throw new Error("Failed to create private project");
  const privateProject = privateRes.data.project;

  return {
    db,
    idGenerator,
    clock,
    work,
    workspaceId,
    project,
    privateProject,
    admin: actor(adminId),
    member: actor(memberId),
    viewer: actor(viewerId),
    outsider: actor(outsiderId),
    adminId,
    memberId,
    viewerId,
    nowIso,
  };
}

describe("Phase 22 project overview contracts", () => {
  it("supports overview CRUD, validation, optimistic concurrency, authz, and archived read-only", async () => {
    const h = await setupHarness();

    const initial = await h.work.getProjectOverview(h.admin, h.project.id);
    expect(initial.ok).toBe(true);
    if (!initial.ok) return;
    expect(initial.data.overview.revision).toBe(0);
    expect(initial.data.overview.canManage).toBe(true);

    // Invalid URL rejected
    const badUrl = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 0,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [
        { id: "r1", kind: "link", title: "XSS", url: "javascript:alert(1)", description: "" },
      ],
    });
    expect(badUrl.ok).toBe(false);
    if (!badUrl.ok) expect(badUrl.status).toBe(400);

    // Invalid date range rejected
    const badDates = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 0,
      startDate: "2026-12-30",
      dueDate: "2026-12-01",
      goals: [],
      successCriteria: [],
      resources: [],
    });
    expect(badDates.ok).toBe(false);
    if (!badDates.ok) expect(badDates.status).toBe(400);

    // First valid write -> revision 1
    const saved = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 0,
      startDate: "2026-12-01",
      dueDate: "2027-01-31",
      goals: [{ id: "g1", title: "Ship Overview", detail: "UX-144..155", achieved: false }],
      successCriteria: [{ id: "c1", text: "All tests green", target: "100%", met: false }],
      resources: [
        { id: "r1", kind: "link", title: "Design Spec", url: "https://example.com/spec", description: "" },
      ],
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.data.overview.revision).toBe(1);
    expect(saved.data.overview.dates.explicitStartDate).toBe("2026-12-01");
    expect(saved.data.overview.goals).toHaveLength(1);
    expect(saved.data.overview.successCriteria).toHaveLength(1);
    expect(saved.data.overview.resources).toHaveLength(1);

    // Stale expectedRevision -> 409
    const stale = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 0,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [],
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.status).toBe(409);

    // Viewer can read (canManage=false) but cannot write (403)
    const viewerRead = await h.work.getProjectOverview(h.viewer, h.project.id);
    expect(viewerRead.ok).toBe(true);
    if (viewerRead.ok) expect(viewerRead.data.overview.canManage).toBe(false);
    const viewerWrite = await h.work.updateProjectOverview(h.viewer, h.project.id, {
      expectedRevision: 1,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [],
    });
    expect(viewerWrite.ok).toBe(false);
    if (!viewerWrite.ok) expect(viewerWrite.status).toBe(403);

    // Outsider -> 404
    const outsiderRead = await h.work.getProjectOverview(h.outsider, h.project.id);
    expect(outsiderRead.ok).toBe(false);
    if (!outsiderRead.ok) expect(outsiderRead.status).toBe(404);

    // Archived project is readable but returns 409 on write
    const archived = await h.work.archiveProject(h.admin, h.project.id, {
      expectedVersion: h.project.version,
    });
    expect(archived.ok).toBe(true);
    const archRead = await h.work.getProjectOverview(h.admin, h.project.id);
    expect(archRead.ok).toBe(true);
    if (archRead.ok) {
      expect(archRead.data.overview.archived).toBe(true);
      expect(archRead.data.overview.canManage).toBe(false);
    }
    const archWrite = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 1,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [],
    });
    expect(archWrite.ok).toBe(false);
    if (!archWrite.ok) expect(archWrite.status).toBe(409);
  });

  it("isolates restricted notes, restricted blockers, and unauthorized investment plans while deduplicating risks", async () => {
    const h = await setupHarness();

    // Create a private note in Secret Project and link it to Overview Main
    const secretNoteId = h.idGenerator.next("not");
    await h.db.uow.run(async (repos) => {
      await repos.notes.create({
        id: secretNoteId,
        workspaceId: h.workspaceId,
        projectId: h.privateProject.id,
        title: "TOP SECRET NOTE",
        icon: null,
        docJson: JSON.stringify({ type: "doc", content: [] }),
        searchText: "confidential",
        createdBy: h.adminId,
        createdAt: h.nowIso,
      });
    });
    const linkRes = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 0,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [
        { id: "rn1", kind: "note", title: "Secret Link Label", noteId: secretNoteId, description: "" },
      ],
    });
    expect(linkRes.ok).toBe(true);

    // Create overdue task blocked by a task in Secret Project AND cited in weekly report concerns
    const tSecret = await h.work.createTask(h.admin, h.privateProject.id, {
      title: "SECRET BLOCKER TASK",
      dueOn: "2026-12-25",
    });
    if (!tSecret.ok) throw new Error("secret task failed");

    const tBlocked = await h.work.createTask(h.admin, h.project.id, {
      title: "Public Launch Task",
      dueOn: "2026-12-10",
    });
    if (!tBlocked.ok) throw new Error("blocked task failed");

    const dep = await h.work.createTaskDependency(h.admin, tBlocked.data.task.id, {
      expectedVersion: tBlocked.data.task.version, targetTaskId: tSecret.data.task.id,
      type: "blocked_by",
    });
    expect(dep.ok).toBe(true);

    // Publish weekly report citing tBlocked as concern (with different health from project_status)
    const pub = await h.work.projectPlanning(h.admin, h.project.id, {
      body: {
        action: "publish",
        revision: 0,
        health: "at_risk",
        progress: "Mid-sprint check",
        concerns: "Schedule slippage",
        next: "Unblock launch",
        highlights: [{ taskId: tBlocked.data.task.id, section: "concerns" }],
      },
    });
    expect(pub.ok).toBe(true);

    // Create portfolio + approved investment plan containing project
    const ptf = await h.work.createPortfolio({
      actor: h.admin,
      workspaceId: h.workspaceId,
      input: {
        name: "Core Portfolio",
        color: "indigo",
        projectIds: [h.project.id],
      },
    });
    if (!ptf.ok) throw new Error("portfolio failed");

    let scnSeq = 0;
    const plan = newInvestmentPlan(h.adminId, () => `scn_${++scnSeq}`);
    plan.budget = 10_000_000;
    plan.roles = [{ name: "Eng", capacity: [20, 20, 20] }];
    plan.items = [
      {
        id: "itm_1",
        name: "Phase 22",
        proposer: "PM",
        benefit: "Visibility",
        projectId: h.project.id,
        fixed: true,
        cost: 3_000_000,
        days: [[5, 5, 5]],
      },
      {
        id: "itm_2",
        name: "Optional Add-on",
        proposer: "PM",
        benefit: "Extras",
        projectId: h.project.id,
        fixed: false,
        cost: 500_000,
        days: [[1, 1, 1]],
      },
    ];
    // Recommended is scenario B (3.5M), while approver adopts scenario A (3.0M)!
    plan.scenarios[1]!.selected = ["itm_2"];
    plan.recommended = plan.scenarios[1]!.id;
    const adoptedScenarioId = plan.scenarios[0]!.id;
    const snap1 = {
      revision: 1,
      quarter: "2026-Q4",
      author: h.adminId,
      authorName: "Admin",
      savedAt: h.nowIso,
      plan,
      results: compareInvestments(plan),
    };
    const updatedPlan = structuredClone(plan);
    updatedPlan.items[0]!.cost = 4_200_000;
    const snap2 = {
      revision: 2,
      quarter: "2026-Q4",
      author: h.adminId,
      authorName: "Admin",
      savedAt: h.nowIso,
      plan: updatedPlan,
      results: compareInvestments(updatedPlan),
    };
    await h.db.uow.run(async (repos) => {
      await repos.portfolios.recordInvestment(ptf.data.portfolio.id, "2026-Q4", 1, snap1);
      await repos.portfolios.recordInvestment(ptf.data.portfolio.id, "2026-Q4", 2, snap2);
      await repos.portfolios.saveInvestmentFlow(
        ptf.data.portfolio.id,
        "2026-Q4",
        1,
        0,
        {
          portfolio: ptf.data.portfolio.id,
          quarter: "2026-Q4",
          version: 1,
          revision: 1,
          stage: "approved",
          applicant: h.adminId,
          reviewer: h.adminId,
          approver: h.adminId,
          adopted: adoptedScenarioId,
          history: [],
          links: [{ item: "itm_1", project: h.project.id }],
          schedules: [],
          logs: [],
          rules: { lateDays: null, milestoneDays: null },
        },
        null,
        h.adminId,
      );
    });

    // Admin sees secret note, secret blocker title, approved vs current investment, deduplicated risk
    const adminOv: ProjectOverviewResponse["overview"] = await (async () => {
      const r = await h.work.getProjectOverview(h.admin, h.project.id);
      if (!r.ok) throw new Error("admin overview failed");
      return r.data.overview;
    })();
    expect(adminOv.resources.some((r) => r.noteId === secretNoteId)).toBe(true);
    expect(adminOv.statusSummary.latestReportHealth).toBe("at_risk");
    expect(adminOv.statusSummary.projectStatus).toBeNull();
    const adminTaskRisk = adminOv.risks.find((r) => r.taskId === tBlocked.data.task.id);
    expect(adminTaskRisk?.reasons).toEqual(["blocked", "overdue", "report_concern"]);
    expect(adminTaskRisk?.blockerTitles).toContain("SECRET BLOCKER TASK");
    expect(adminOv.portfolios[0]?.investments[0]).toMatchObject({
      quarter: "2026-Q4",
      approvedScenarioName: "A",
      approvedCost: 3_000_000,
      currentScenarioName: "B",
      currentCost: 4_700_000,
      approvedDays: 15,
      currentDays: 18,
    });

    // Grant member project-admin role on public project (no access to private project).
    // Saving a goal with filtered resources: [] must preserve the hidden secret note link.
    await h.db.uow.run(async (repos) => {
      await repos.projects.upsertMembership({
        id: h.idGenerator.next("mbr"),
        projectId: h.project.id,
        userId: h.memberId,
        role: "admin",
        createdAt: h.nowIso,
      });
    });
    const memberRead = await h.work.getProjectOverview(h.member, h.project.id);
    expect(memberRead.ok).toBe(true);
    if (!memberRead.ok) return;
    expect(memberRead.data.overview.resources).toEqual([]);
    const memberUpdate = await h.work.updateProjectOverview(h.member, h.project.id, {
      expectedRevision: memberRead.data.overview.revision,
      startDate: null,
      dueDate: null,
      goals: [{ id: "g_mem", title: "Member Goal", detail: "", achieved: false }],
      successCriteria: [],
      resources: [],
    });
    expect(memberUpdate.ok).toBe(true);
    if (memberUpdate.ok) {
      expect(memberUpdate.data.overview.resources).toEqual([]);
    }
    const adminAfter = await h.work.getProjectOverview(h.admin, h.project.id);
    expect(adminAfter.ok).toBe(true);
    if (adminAfter.ok) {
      expect(adminAfter.data.overview.resources.some((r) => r.noteId === secretNoteId)).toBe(true);
      expect(adminAfter.data.overview.goals.some((g) => g.id === "g_mem")).toBe(true);
    }

    // Viewer sees NO secret note, NO secret blocker title, NO investment amounts
    const viewerOv = await h.work.getProjectOverview(h.viewer, h.project.id);
    expect(viewerOv.ok).toBe(true);
    if (!viewerOv.ok) return;
    expect(viewerOv.data.overview.resources).toEqual([]);
    const viewerJson = JSON.stringify(viewerOv.data.overview);
    expect(viewerJson).not.toContain("TOP SECRET NOTE");
    expect(viewerJson).not.toContain("Secret Link Label");
    expect(viewerJson).not.toContain("SECRET BLOCKER TASK");
    const viewerTaskRisk = viewerOv.data.overview.risks.find(
      (r) => r.taskId === tBlocked.data.task.id,
    );
    expect(viewerTaskRisk?.reasons).toEqual(["blocked", "overdue", "report_concern"]);
    expect(viewerTaskRisk?.hasRestrictedBlocker).toBe(true);
    expect(viewerTaskRisk?.blockerTitles).toBeUndefined();
    expect(viewerOv.data.overview.portfolios[0]?.investments).toEqual([]);
  });

  it("excludes placements whose source project is archived", async () => {
    const h = await setupHarness();
    const srcRes = await h.work.createProject(h.admin, h.workspaceId, {
      name: "Source Project",
      visibility: "workspace",
    });
    if (!srcRes.ok) throw new Error("source project creation failed");
    const srcProject = srcRes.data.project;

    const placedTask = await h.work.createTask(h.admin, srcProject.id, {
      title: "Cross-project Milestone",
      taskKind: "milestone",
      dueOn: "2026-12-10",
    });
    if (!placedTask.ok) throw new Error("placed task creation failed");

    const addPlacement = await h.work.changeTaskPlacement(
      h.admin,
      placedTask.data.task.id,
      {
        projectId: h.project.id,
        action: "add",
        expectedVersion: placedTask.data.task.version,
      },
    );
    expect(addPlacement.ok).toBe(true);

    const beforeArchive = await h.work.getProjectOverview(h.admin, h.project.id);
    expect(beforeArchive.ok).toBe(true);
    if (!beforeArchive.ok) return;
    expect(beforeArchive.data.overview.metrics.totalTasks).toBe(1);
    expect(beforeArchive.data.overview.milestones.some((m) => m.id === placedTask.data.task.id)).toBe(true);
    expect(beforeArchive.data.overview.risks.some((r) => r.taskId === placedTask.data.task.id)).toBe(true);

    const archived = await h.work.archiveProject(h.admin, srcProject.id, {
      expectedVersion: srcProject.version,
    });
    expect(archived.ok).toBe(true);

    const afterArchive = await h.work.getProjectOverview(h.admin, h.project.id);
    expect(afterArchive.ok).toBe(true);
    if (!afterArchive.ok) return;
    expect(afterArchive.data.overview.metrics.totalTasks).toBe(0);
    expect(afterArchive.data.overview.milestones.some((m) => m.id === placedTask.data.task.id)).toBe(false);
    expect(afterArchive.data.overview.risks.some((r) => r.taskId === placedTask.data.task.id)).toBe(false);
  });

  it("releases resource slots for deleted notes instead of preserving them forever", async () => {
    const h = await setupHarness();
    const deletedNoteId = h.idGenerator.next("not");
    await h.db.uow.run(async (repos) => {
      await repos.notes.create({
        id: deletedNoteId,
        workspaceId: h.workspaceId,
        projectId: h.project.id,
        title: "Temp Note",
        icon: null,
        docJson: JSON.stringify({ type: "doc", content: [] }),
        searchText: "temp",
        createdBy: h.adminId,
        createdAt: h.nowIso,
      });
    });

    const initialLinks = Array.from({ length: MAX_OVERVIEW_RESOURCES - 1 }, (_, i) => ({
      id: `lnk_${i}`,
      kind: "link" as const,
      title: `Link ${i}`,
      url: `https://example.com/${i}`,
      description: "",
    }));
    const saved = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 0,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [
        ...initialLinks,
        { id: "rn_del", kind: "note", title: "Temp Note", noteId: deletedNoteId, description: "" },
      ],
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    await h.db.uow.run(async (repos) => {
      await repos.notes.softDelete({
        id: deletedNoteId,
        updatedBy: h.adminId,
        deletedAt: h.nowIso,
      });
    });

    const afterDelete = await h.work.getProjectOverview(h.admin, h.project.id);
    expect(afterDelete.ok).toBe(true);
    if (!afterDelete.ok) return;
    expect(afterDelete.data.overview.resources).toHaveLength(MAX_OVERVIEW_RESOURCES - 1);
    expect(afterDelete.data.overview.resources.some((r) => r.noteId === deletedNoteId)).toBe(false);

    // Replacing the freed slot up to MAX_OVERVIEW_RESOURCES must succeed and drop the stale deleted note.
    const nextSave = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: afterDelete.data.overview.revision,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [
        ...initialLinks,
        {
          id: "rn_replacement",
          kind: "link",
          title: "Replacement Link",
          url: "https://example.com/replacement",
          description: "",
        },
      ],
    });
    expect(nextSave.ok).toBe(true);
    if (!nextSave.ok) return;
    expect(nextSave.data.overview.resources).toHaveLength(MAX_OVERVIEW_RESOURCES);

    const rawOverview = await h.db.uow.run((repos) => repos.projects.readOverview(h.project.id));
    expect(rawOverview?.content.resources).toHaveLength(MAX_OVERVIEW_RESOURCES);
    expect(rawOverview?.content.resources.some((r) => r.noteId === deletedNoteId)).toBe(false);
  });

  it("hides linked notes from archived source projects and restores them on unarchive", async () => {
    const h = await setupHarness();
    const srcRes = await h.work.createProject(h.admin, h.workspaceId, {
      name: "Archived Notes Source",
      visibility: "workspace",
    });
    if (!srcRes.ok) throw new Error("source project creation failed");
    const srcProject = srcRes.data.project;

    const note1Id = h.idGenerator.next("not");
    const note2Id = h.idGenerator.next("not");
    await h.db.uow.run(async (repos) => {
      for (const [id, title] of [
        [note1Id, "Linked Note"],
        [note2Id, "Unlinked Note"],
      ] as const) {
        await repos.notes.create({
          id,
          workspaceId: h.workspaceId,
          projectId: srcProject.id,
          title,
          icon: null,
          docJson: JSON.stringify({ type: "doc", content: [] }),
          searchText: title.toLowerCase(),
          createdBy: h.adminId,
          createdAt: h.nowIso,
        });
      }
    });

    const linked = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 0,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [
        { id: "rn_src1", kind: "note", title: "Linked Note", noteId: note1Id, description: "" },
      ],
    });
    expect(linked.ok).toBe(true);
    if (!linked.ok) return;
    expect(linked.data.overview.resources.some((r) => r.noteId === note1Id)).toBe(true);

    const archived = await h.work.archiveProject(h.admin, srcProject.id, {
      expectedVersion: srcProject.version,
    });
    expect(archived.ok).toBe(true);
    if (!archived.ok) return;

    const whileArchived = await h.work.getProjectOverview(h.admin, h.project.id);
    expect(whileArchived.ok).toBe(true);
    if (!whileArchived.ok) return;
    expect(whileArchived.data.overview.resources).toEqual([]);

    // Cannot newly link a note from an archived source project.
    const linkArchived = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: whileArchived.data.overview.revision,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [
        { id: "rn_src2", kind: "note", title: "Unlinked Note", noteId: note2Id, description: "" },
      ],
    });
    expect(linkArchived.ok).toBe(false);
    if (!linkArchived.ok) expect(linkArchived.status).toBe(404);

    // Unrelated edit while source project is archived must preserve the hidden link.
    const unrelatedEdit = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: whileArchived.data.overview.revision,
      startDate: null,
      dueDate: null,
      goals: [{ id: "g_arch", title: "Unrelated Goal", detail: "", achieved: false }],
      successCriteria: [],
      resources: [],
    });
    expect(unrelatedEdit.ok).toBe(true);

    const restored = await h.work.restoreProject(h.admin, srcProject.id, {
      expectedVersion: archived.data.project.version,
    });
    expect(restored.ok).toBe(true);

    const afterRestore = await h.work.getProjectOverview(h.admin, h.project.id);
    expect(afterRestore.ok).toBe(true);
    if (!afterRestore.ok) return;
    expect(afterRestore.data.overview.goals.some((g) => g.id === "g_arch")).toBe(true);
    expect(afterRestore.data.overview.resources.some((r) => r.noteId === note1Id)).toBe(true);
  });

  it("validates resource titles by Unicode code points when linking notes", async () => {
    const h = await setupHarness();
    const emojiTitle = "🚀".repeat(150); // 150 code points, 300 UTF-16 code units
    const overLimitTitle = "🚀".repeat(201); // 201 code points
    const noteId = h.idGenerator.next("not");
    await h.db.uow.run(async (repos) => {
      await repos.notes.create({
        id: noteId,
        workspaceId: h.workspaceId,
        projectId: h.project.id,
        title: emojiTitle,
        icon: null,
        docJson: JSON.stringify({ type: "doc", content: [] }),
        searchText: "rocket",
        createdBy: h.adminId,
        createdAt: h.nowIso,
      });
    });

    const saved = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: 0,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [
        { id: "rn_emoji", kind: "note", title: emojiTitle, noteId, description: "" },
      ],
    });
    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.data.overview.resources.find((r) => r.id === "rn_emoji")?.title).toBe(emojiTitle);

    const rejected = await h.work.updateProjectOverview(h.admin, h.project.id, {
      expectedRevision: saved.data.overview.revision,
      startDate: null,
      dueDate: null,
      goals: [],
      successCriteria: [],
      resources: [
        { id: "rn_over", kind: "note", title: overLimitTitle, noteId, description: "" },
      ],
    });
    expect(rejected.ok).toBe(false);
    if (!rejected.ok) expect(rejected.status).toBe(400);
  });
});
