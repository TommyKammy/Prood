import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createRealtimeHub,
  createRealtimeUseCases,
  createSystemIdGenerator,
  createWorkUseCases,
} from "@prood/application";
import type {
  DbDriverKind,
  ProjectMemberListResponse,
  UpdateProjectLeadResponse,
} from "@prood/contracts";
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
    const dir = mkdtempSync(join(tmpdir(), "prood-p21-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    cleanups.push(async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    });
  } else {
    const connectionString = process.env.DATABASE_URL;
    if (!connectionString) throw new Error("DATABASE_URL is required for postgres tests");
    const schemaName = `prood_p21_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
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
  const realtime = createRealtimeUseCases({
    uow: db.uow,
    clock,
    idGenerator,
  });
  const work = createWorkUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    realtimeHub,
  });

  const adminId = idGenerator.next("usr");
  const memberId = idGenerator.next("usr");
  const viewerId = idGenerator.next("usr");
  const disabledId = idGenerator.next("usr");
  const workspaceId = idGenerator.next("wks");
  const nowIso = clock.now().toISOString();

  await db.uow.run(async (repos) => {
    await repos.workspaces.create({
      id: workspaceId,
      slug: "phase21-ws",
      name: "Phase 21 WS",
      createdAt: nowIso,
    });
    const users = [
      { id: adminId, email: "admin@example.com", displayName: "Admin User", role: "admin" as const, avatarColor: "blue" as const, disabledAt: null },
      { id: memberId, email: "member@example.com", displayName: "Member User", role: "member" as const, avatarColor: "emerald" as const, disabledAt: null },
      { id: viewerId, email: "viewer@example.com", displayName: "Viewer User", role: "viewer" as const, avatarColor: "slate" as const, disabledAt: null },
      { id: disabledId, email: "disabled@example.com", displayName: "Disabled User", role: "member" as const, avatarColor: null, disabledAt: nowIso },
    ];
    for (const u of users) {
      await repos.users.create({
        id: u.id,
        email: u.email,
        displayName: u.displayName,
        isInstanceAdmin: false,
        createdAt: nowIso,
      });
      if (u.avatarColor && repos.users.updateProfile) {
        await repos.users.updateProfile({
          id: u.id,
          avatarColor: u.avatarColor,
          updatedAt: nowIso,
        });
      }
      if (u.disabledAt) {
        await repos.users.setDisabled(u.id, u.disabledAt, nowIso);
      }
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId,
        userId: u.id,
        role: u.role,
        createdAt: nowIso,
      });
    }
  });

  const actorFor = (userId: UserId): AuditActorContext => ({
    userId,
    actorType: "user",
    channel: "web",
  });

  const adminActor = actorFor(adminId);
  const memberActor = actorFor(memberId);
  const viewerActor = actorFor(viewerId);

  const created = await work.createProject(adminActor, workspaceId, {
    name: "Phase 21 Project",
    visibility: "workspace",
  });
  if (!created.ok) throw new Error(`createProject failed: ${created.code}`);

  return {
    db,
    work,
    realtime,
    workspaceId,
    project: created.data.project,
    adminId,
    memberId,
    viewerId,
    disabledId,
    adminActor,
    memberActor,
    viewerActor,
  };
}

describe("Phase 21 project lead and members contracts", () => {
  it("returns avatarColor, leadId to readers, and leadRevision only to managers", async () => {
    const h = await setupHarness();

    const adminList = await h.work.listProjectMembers(h.adminActor, h.project.id);
    expect(adminList.ok).toBe(true);
    const adminData = (adminList as { ok: true; data: ProjectMemberListResponse }).data;
    expect(adminData.leadId).toBeNull();
    expect(adminData.leadRevision).toBe(0);
    expect(adminData.members.find((m) => m.userId === h.memberId)?.avatarColor).toBe("emerald");

    const updated = await h.work.updateProjectLead(h.adminActor, h.project.id, {
      leadId: h.memberId,
      expectedRevision: 0,
    });
    expect(updated.ok).toBe(true);
    expect((updated as { ok: true; data: UpdateProjectLeadResponse }).data).toMatchObject({
      projectId: h.project.id,
      leadId: h.memberId,
      leadRevision: 1,
    });

    const viewerList = await h.work.listProjectMembers(h.viewerActor, h.project.id);
    expect(viewerList.ok).toBe(true);
    const viewerData = (viewerList as { ok: true; data: ProjectMemberListResponse }).data;
    expect(viewerData.leadId).toBe(h.memberId);
    expect(viewerData.leadRevision).toBeUndefined();
  });

  it("enforces permissions, assignable eligibility, archive lock, and optimistic revision", async () => {
    const h = await setupHarness();

    // Preserves planning priority when setting lead
    const planInit = await h.work.projectPlanning(h.adminActor, h.project.id, {
      body: { action: "profile", revision: 0, priority: "high", leadId: null },
    });
    expect(planInit.ok).toBe(true);

    // Non-manager denied
    const denied = await h.work.updateProjectLead(h.memberActor, h.project.id, {
      leadId: h.memberId,
    });
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.status).toBe(403);

    // Viewer & disabled user rejected as lead
    const viewerRejected = await h.work.updateProjectLead(h.adminActor, h.project.id, {
      leadId: h.viewerId,
    });
    expect(viewerRejected.ok).toBe(false);
    if (!viewerRejected.ok) expect(viewerRejected.status).toBe(400);

    const disabledRejected = await h.work.updateProjectLead(h.adminActor, h.project.id, {
      leadId: h.disabledId,
    });
    expect(disabledRejected.ok).toBe(false);
    if (!disabledRejected.ok) expect(disabledRejected.status).toBe(400);

    // Stale expectedRevision rejected
    const conflict = await h.work.updateProjectLead(h.adminActor, h.project.id, {
      leadId: h.memberId,
      expectedRevision: 0,
    });
    expect(conflict.ok).toBe(false);
    if (!conflict.ok) expect(conflict.status).toBe(409);

    // Valid update preserves priority
    const okUpdate = await h.work.updateProjectLead(h.adminActor, h.project.id, {
      leadId: h.memberId,
      expectedRevision: 1,
    });
    expect(okUpdate.ok).toBe(true);

    const planAfter = await h.work.projectPlanning(h.adminActor, h.project.id);
    expect(planAfter.ok).toBe(true);
    if (planAfter.ok) {
      expect(planAfter.data.editor?.profile).toEqual({
        priority: "high",
        leadId: h.memberId,
      });
    }

    // Portfolio rollup reflects the exact same leadId
    const pf = await h.work.createPortfolio({
      actor: h.adminActor,
      workspaceId: h.workspaceId,
      input: {
        name: "Exec Portfolio",
        projectIds: [h.project.id],
      },
    });
    expect(pf.ok).toBe(true);
    if (pf.ok) {
      const rollup = await h.work.getPortfolioRollup({
        actor: h.adminActor,
        workspaceId: h.workspaceId,
        portfolioId: pf.data.portfolio.id,
        review: true,
      });
      expect(rollup.ok).toBe(true);
      if (rollup.ok) {
        expect(rollup.data.projects[0]?.profile?.leadId).toBe(h.memberId);
      }
    }

    // Archived project blocks lead updates
    const archived = await h.work.archiveProject(h.adminActor, h.project.id, {
      expectedVersion: h.project.version,
    });
    expect(archived.ok).toBe(true);
    const onArchived = await h.work.updateProjectLead(h.adminActor, h.project.id, {
      leadId: null,
    });
    expect(onArchived.ok).toBe(false);
    if (!onArchived.ok) expect(onArchived.status).toBe(409);
  });

  it("clears leadId on demotion, removal, and privatization, and hides private projects", async () => {
    const h = await setupHarness();

    // Add member explicitly and set as lead
    const added = await h.work.upsertProjectMember(h.adminActor, h.project.id, {
      userId: h.memberId,
      role: "member",
    });
    expect(added.ok).toBe(true);

    const displayed = async () => {
      const result = await h.work.listProjectMembers(h.adminActor, h.project.id);
      if (!result.ok) throw new Error(result.code);
      return result.data;
    };
    const currentMember = async () => (await displayed()).members.find(m => m.userId === h.memberId)!.membershipVersion!;
    const original = await currentMember();
    expect(await h.work.upsertProjectMember(h.adminActor, h.project.id, {
      userId: h.memberId, role: "viewer",
    })).toMatchObject({ ok: false, status: 409 });
    expect(await h.work.updateProjectLead(h.adminActor, h.project.id, {
      leadId: h.memberId,
    })).toMatchObject({ ok: false, status: 400 });
    const leadSet = await h.work.updateProjectLead(h.adminActor, h.project.id, {
      expectedRevision: (await displayed()).leadRevision!,
      leadId: h.memberId,
    });
    expect(leadSet.ok).toBe(true);

    // Demoting lead to viewer clears leadId
    const demoted = await h.work.updateProjectMemberRole(h.adminActor, h.project.id, h.memberId, {
      expectedMembershipVersion: original,
      role: "viewer",
    });
    expect(demoted.ok).toBe(true);
    const afterDemote = await h.work.listProjectMembers(h.adminActor, h.project.id);
    expect(afterDemote.ok).toBe(true);
    if (afterDemote.ok) expect(afterDemote.data.leadId).toBeNull();

    // Open subscription before privatization & removal so we verify revocation events
    const sub = await h.realtime.openSubscription(h.memberActor, h.workspaceId);
    expect(sub.ok).toBe(true);

    // Re-promote & set lead, then privatize while removing explicit membership
    await h.work.updateProjectMemberRole(h.adminActor, h.project.id, h.memberId, { role: "member", expectedMembershipVersion: await currentMember() });
    await h.work.updateProjectLead(h.adminActor, h.project.id, { expectedRevision: (await displayed()).leadRevision!, leadId: h.memberId });

    const privatized = await h.work.updateProject(h.adminActor, h.project.id, {
      expectedVersion: h.project.version,
      visibility: "private",
    });
    expect(privatized.ok).toBe(true);

    // Removing explicit member from private project revokes access & clears leadId
    const removed = await h.work.removeProjectMember(h.adminActor, h.project.id, h.memberId, await currentMember());
    expect(removed.ok).toBe(true);

    const memberReadAfter = await h.work.listProjectMembers(h.memberActor, h.project.id);
    expect(memberReadAfter.ok).toBe(false);
    if (!memberReadAfter.ok) expect(memberReadAfter.status).toBe(404);

    const adminReadAfter = await h.work.listProjectMembers(h.adminActor, h.project.id);
    expect(adminReadAfter.ok).toBe(true);
    if (adminReadAfter.ok) {
      expect(adminReadAfter.data.leadId).toBeNull();
    }

    // Re-open, set inherited WS member as lead (no explicit membership), then upsert as viewer -> clears stored leadId
    if (!privatized.ok) throw new Error("Expected private project");
    const reopened = await h.work.updateProject(h.adminActor, h.project.id, {
      expectedVersion: privatized.data.project.version,
      visibility: "workspace",
    });
    await h.work.updateProjectLead(h.adminActor, h.project.id, { expectedRevision: (await displayed()).leadRevision!, leadId: h.memberId });
    const upsertedViewer = await h.work.upsertProjectMember(h.adminActor, h.project.id, {
      userId: h.memberId,
      role: "viewer",
    });
    expect(upsertedViewer.ok).toBe(true);
    expect(await h.work.removeProjectMember(h.adminActor, h.project.id, h.memberId, original))
      .toMatchObject({ ok: false, status: 409, code: "VERSION_CONFLICT" });
    const planAfterUpsert = await h.work.projectPlanning(h.adminActor, h.project.id);
    expect(planAfterUpsert.ok).toBe(true);
    if (planAfterUpsert.ok) {
      expect(planAfterUpsert.data.editor?.profile?.leadId).toBeNull();
    }
    await h.work.removeProjectMember(h.adminActor, h.project.id, h.memberId, await currentMember());

    // Re-set inherited WS member as lead (no explicit membership), then privatize -> clears leadId
    await h.work.updateProjectLead(h.adminActor, h.project.id, { expectedRevision: (await displayed()).leadRevision!, leadId: h.memberId });
    if (!reopened.ok) throw new Error("Expected reopened project");
    await h.work.updateProject(h.adminActor, h.project.id, {
      expectedVersion: reopened.data.project.version,
      visibility: "private",
    });
    const afterPrivatize = await h.work.listProjectMembers(h.adminActor, h.project.id);
    expect(afterPrivatize.ok).toBe(true);
    if (afterPrivatize.ok) expect(afterPrivatize.data.leadId).toBeNull();

    // Verify member received revocation realtime event (projectId: null)
    if (sub.ok) {
      const feed = await h.realtime.pollSubscription(
        h.memberActor,
        h.workspaceId,
        sub.parsedCursor,
      );
      expect(feed.status).toBe("ok");
      if (feed.status === "ok") {
        expect(
          feed.items.some(
            (ev) =>
              (ev.eventType === "project.member.updated" || ev.eventType === "project.updated") &&
              ev.projectId === null,
          ),
        ).toBe(true);
      }
    }
  });
});
