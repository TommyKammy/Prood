import { rotateReplayGeneration } from "./replay-policy.js";
import { sql } from "kysely";
import { MAX_TASK_PROJECT_HOPS, movedSubtaskStatusResolver } from "@prood/application";
import { setStatusValues, statusExpression } from "./repositories/status-values.js";
import type { WorkspaceId, ProjectId, TaskPublicId, NoteId } from "@prood/domain";
import type { KyselyBackedDatabaseClient as Client } from "./migrations.js";
import { createKyselyRepositories } from "./repositories.js";
import type { DbExecutor } from "./repositories/shared.js";
import { prepareContentPurge } from "./repositories/purge-content.js";

const rethrow = (error: unknown): never => {
  throw error;
};

export async function recoveryPending(db: DbExecutor) {
  return !(await db
    .selectFrom("recovery_permit")
    .select("singleton")
    .where("singleton", "=", 1)
    .executeTakeFirst());
}

export async function assertRecoveryReady(client: Client) {
  if (await recoveryPending(client.kysely))
    throw new Error("Recovery pending: run restore finalize before startup");
}

async function origin(db: DbExecutor) {
  return db
    .selectFrom("recovery_origin")
    .select(["origin", "generation"])
    .where("singleton", "=", 1)
    .executeTakeFirstOrThrow();
}

// The set of surviving IDs lets us recognize purges even after outbox expiry.
// No document, password, session identifier or bearer token leaves the database.
async function readState(db: DbExecutor, driver: Client["driver"]) {
  const repos = createKyselyRepositories(db, rethrow, undefined, driver);
  return {
    ...(await origin(db)),
    users: await db.selectFrom("users").select(["id", "disabled_at", "is_instance_admin"]).execute(),
    workspaces: await db
      .selectFrom("workspace_memberships")
      .select(["workspace_id", "user_id", "role"])
      .execute(),
    projects: await db
      .selectFrom("project_memberships")
      .select(["id", "project_id", "user_id", "role"])
      .execute(),
    visibility: await db.selectFrom("projects").select(["id", "visibility", "deleted_at"]).execute(),
    delegations: await db
      .selectFrom("approval_delegations")
      .select("id")
      .where("revoked_at_ms", "is", null)
      .execute(),
    oauthClients: await db.selectFrom("oauthClient").select(["clientId", "disabled"]).execute(),
    tasks: await db
      .selectFrom("tasks")
      .select(["id", "deleted_at", "parent_task_id", "project_id"])
      .execute(),
    notes: await db.selectFrom("notes").select(["id", "deleted_at"]).execute(),
    attachments: await db.selectFrom("attachments").select(["id", "deleted_at", "upload_status"]).execute(),
    mcp: await repos.instanceSettings.mcpPolicy(),
  };
}
export type RecoveryState = Awaited<ReturnType<typeof readState>>;

export async function captureRecovery(client: Client) {
  // Commit the reservation BEFORE taking the read snapshot. Any backup
  // whose snapshot starts during this capture (including pg_dump) now sees at
  // least this generation, so it cannot accept this potentially older state.
  // Failed captures may leave gaps; never reuse the generation of a peer.
  const reserved = await client.kysely
    .updateTable("recovery_origin")
    .set((eb) => ({ generation: eb("generation", "+", 1) }))
    .where("singleton", "=", 1)
    .where((eb) => eb.exists(eb.selectFrom("recovery_permit").select("singleton").where("singleton", "=", 1)))
    .returning(["origin", "generation"])
    .executeTakeFirst();
  if (!reserved) throw new Error("Cannot export from a pending restore");
  return client.kysely.transaction().execute(async (db) => {
    if (client.driver === "postgres") {
      await sql`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY`.execute(db);
    }
    if (await recoveryPending(db)) throw new Error("Cannot export from a pending restore");
    const state = await readState(db, client.driver);
    if (state.origin !== reserved.origin || state.generation < reserved.generation)
      throw new Error("Recovery origin changed during capture");
    return { ...state, generation: reserved.generation };
  });
}

function lesser(old: string, current: string) {
  const rank = ["viewer", "member", "admin"];
  if (!rank.includes(current) || !rank.includes(old)) throw new Error("Unknown recovery role");
  return rank[Math.min(rank.indexOf(old), rank.indexOf(current))]!;
}

async function restrictAccess(db: DbExecutor, driver: Client["driver"], state: RecoveryState, now: string) {
  const users = new Map(state.users.map((u) => [u.id, u]));
  for (const u of await db
    .selectFrom("users")
    .select(["id", "disabled_at", "is_instance_admin", "tokens_valid_after"])
    .execute()) {
    const current = users.get(u.id);
    await db
      .updateTable("users")
      .set({
        disabled_at: u.disabled_at ?? (current ? current.disabled_at : now),
        is_instance_admin: current?.is_instance_admin === 1 ? u.is_instance_admin : 0,
        tokens_valid_after: u.tokens_valid_after && u.tokens_valid_after > now ? u.tokens_valid_after : now,
      })
      .where("id", "=", u.id)
      .execute();
  }
  const ws = new Map(state.workspaces.map((m) => [m.workspace_id + "/" + m.user_id, m.role]));
  for (const row of await db.selectFrom("workspace_memberships").selectAll().execute()) {
    const role = ws.get(row.workspace_id + "/" + row.user_id);
    if (!role) await db.deleteFrom("workspace_memberships").where("id", "=", row.id).execute();
    else if (role !== row.role)
      await db
        .updateTable("workspace_memberships")
        .set({ role: lesser(row.role, role) })
        .where("id", "=", row.id)
        .execute();
  }
  const projects = new Map(state.visibility.map((p) => [p.id, p]));
  const open = new Map<string, string>();
  for (const p of await db
    .selectFrom("projects")
    .select(["id", "visibility", "deleted_at", "workspace_id"])
    .execute()) {
    if (p.visibility === "workspace" && projects.get(p.id)?.visibility === "workspace")
      open.set(p.id, p.workspace_id);
    const latest = projects.get(p.id);
    if (!latest || latest.deleted_at || latest.visibility === "private") {
      await db
        .updateTable("projects")
        .set({ visibility: "private", deleted_at: p.deleted_at ?? (latest ? latest.deleted_at : now) })
        .where("id", "=", p.id)
        .execute();
    }
  }
  const memberships = new Map(state.projects.map((m) => [m.project_id + "/" + m.user_id, m.role]));
  const existing = new Set<string>();
  for (const row of await db.selectFrom("project_memberships").selectAll().execute()) {
    existing.add(row.project_id + "/" + row.user_id);
    const role = memberships.get(row.project_id + "/" + row.user_id);
    if (!role) await db.deleteFrom("project_memberships").where("id", "=", row.id).execute();
    else if (role !== row.role)
      await db
        .updateTable("project_memberships")
        .set({ role: lesser(row.role, role) })
        .where("id", "=", row.id)
        .execute();
  }
  // An explicit viewer on a workspace-visible project can restrict an
  // inherited member. Restore that restriction even if added after backup.
  const members = new Set(
    (
      await db
        .selectFrom("workspace_memberships")
        .select(["workspace_id", "user_id"])
        .where("role", "=", "member")
        .execute()
    ).map((m) => m.workspace_id + "/" + m.user_id),
  );
  for (const m of state.projects) {
    const workspace = open.get(m.project_id);
    if (
      m.role === "viewer" &&
      workspace &&
      members.has(workspace + "/" + m.user_id) &&
      !existing.has(m.project_id + "/" + m.user_id)
    ) {
      await db
        .insertInto("project_memberships")
        .values({ ...m, created_at: now, updated_at: now })
        .execute();
    }
  }
  // A workspace membership alone does not determine delegated approval rights.
  const active = new Set(state.delegations.map((d) => d.id));
  for (const d of await db
    .selectFrom("approval_delegations")
    .select("id")
    .where("revoked_at_ms", "is", null)
    .execute()) {
    if (!active.has(d.id)) {
      await db
        .updateTable("approval_delegations")
        .set({ revoked_at_ms: Date.parse(now) })
        .where("id", "=", d.id)
        .execute();
      await db.deleteFrom("user_workspace_ooo_delegations").where("delegation_id", "=", d.id).execute();
    }
  }
  const clients = new Set(state.oauthClients.filter((c) => !c.disabled).map((c) => c.clientId));
  for (const c of await db.selectFrom("oauthClient").select(["clientId", "disabled"]).execute()) {
    if (!c.disabled && !clients.has(c.clientId)) {
      await db
        .updateTable("oauthClient")
        .set({ disabled: driver === "postgres" ? true : 1 })
        .where("clientId", "=", c.clientId)
        .execute();
    }
  }
  const prior = await db
    .selectFrom("instance_settings")
    .select("mcp_clients")
    .where("id", "=", 1)
    .executeTakeFirstOrThrow();
  const allowed = new Set<string>(JSON.parse(prior.mcp_clients));
  await db
    .updateTable("instance_settings")
    .set({
      mcp_clients: JSON.stringify(state.mcp.clients.filter((id) => allowed.has(id))),
      ...(state.mcp.enabled ? {} : { mcp_enabled: 0 }),
    })
    .where("id", "=", 1)
    .execute();
}

async function reapplyDeletion(db: DbExecutor, driver: Client["driver"], state: RecoveryState, now: string) {
  const ctx = { executor: db, mapError: rethrow, driver };
  const repos = createKyselyRepositories(db, rethrow, undefined, driver);
  const tasks = new Map(state.tasks.map((t) => [t.id, t]));
  const groups = new Map<string, TaskPublicId[]>();
  const archived = await db
    .selectFrom("tasks")
    .select(["id", "workspace_id", "deleted_at", "parent_task_id", "project_id"])
    .execute();
  const before = new Map(archived.map((t) => [t.id, t]));
  const projects = new Map(
    (await db.selectFrom("projects").select(["id", "workspace_id"]).execute()).map((p) => [
      p.id,
      p.workspace_id,
    ]),
  );
  const survivingProjects = new Set(state.visibility.map((p) => p.id));

  // Inherited children change authorization with their ancestor even when
  // neither of their own edges changes. Resolve both graphs before mutation.
  function effectiveProject(id: string, graph: ReadonlyMap<string, RecoveryState["tasks"][number]>) {
    for (let hop = 0; hop < MAX_TASK_PROJECT_HOPS; hop++) {
      const row = graph.get(id);
      if (!row || row.project_id !== null) return row?.project_id;
      if (!row.parent_task_id) return;
      id = row.parent_task_id;
    }
  }

  for (const t of archived) {
    const current = tasks.get(t.id);
    const target = current && effectiveProject(t.id, tasks);
    const original = effectiveProject(t.id, before);
    const moved = current && target !== original;
    if (
      current &&
      (moved || current.parent_task_id !== t.parent_task_id || current.project_id !== t.project_id)
    ) {
      const parent = current.parent_task_id;
      if (
        parent !== null &&
        (parent === t.id || !tasks.has(parent) || before.get(parent)?.workspace_id !== t.workspace_id)
      )
        throw new Error("Reparented task requires its surviving parent in the backup workspace");
      if (!target || projects.get(target) !== t.workspace_id || !survivingProjects.has(target))
        throw new Error("Moved task requires its destination project in the backup workspace");

      const id = t.id as TaskPublicId;
      const prior =
        moved &&
        (await db
          .selectFrom("tasks")
          .select(statusExpression().as("status"))
          .where("id", "=", id)
          .executeTakeFirstOrThrow());
      await db
        .updateTable("tasks")
        .set({
          parent_task_id: parent,
          project_id: current.project_id,
          ...(moved ? { section_id: null, cycle_id: null } : {}),
          updated_at: now,
          version: sql<number>`version + 1`,
        })
        .where("id", "=", t.id)
        .execute();
      if (moved) {
        // Mirror the project-scoped cleanup in moveTask. A source placement
        // or a scheduled recurrence must not publish the task back there.
        const project = target as ProjectId;
        if (prior && prior.status) {
          const source = original ? await repos.statuses.listByProject(original as ProjectId) : [];
          const resolve = movedSubtaskStatusResolver(await repos.statuses.listByProject(project));
          await setStatusValues(ctx, [id], resolve(source.find((s) => s.id === prior.status)), now);
        }
        await repos.customFields.deleteAllValuesForTask(id);
        await db.deleteFrom("task_project_placements").where("task_id", "=", id).execute();
        await repos.taskRecurrences.updateProjectForTaskIds?.([id], project, now);
        await repos.devFlow.updateTaskGithubLinksProject?.([id], project, now);
      }
    }
    if (!current) {
      const group = groups.get(t.workspace_id) ?? [];
      group.push(t.id as TaskPublicId);
      groups.set(t.workspace_id, group);
    } else if (current.deleted_at && !t.deleted_at) {
      await db.updateTable("tasks").set({ deleted_at: current.deleted_at }).where("id", "=", t.id).execute();
    }
  }
  for (const [ws, ids] of groups) {
    const cleanup = await prepareContentPurge(ctx, "task", ids);
    await repos.notifications.suppressByTaskIds({
      workspaceId: ws as WorkspaceId,
      taskIds: ids,
      reason: "task_deleted",
      updatedAt: now,
    });
    for (let i = 0; i < ids.length; i += 200) {
      await db
        .deleteFrom("tasks")
        .where("id", "in", ids.slice(i, i + 200))
        .execute();
    }
    await cleanup();
    await repos.attachments.markDeletingByOwners("task", ids, now);
  }
  const notes = new Map(state.notes.map((n) => [n.id, n]));
  for (const n of await db.selectFrom("notes").select(["id", "deleted_at"]).execute()) {
    const current = notes.get(n.id);
    if (!current) {
      await db.updateTable("notes").set({ deleted_at: now }).where("id", "=", n.id).execute();
      if (!(await repos.notes.purgeById(n.id as NoteId))) throw new Error("Note reconciliation failed");
      await repos.attachments.markDeletingByOwners("note", [n.id], now);
    } else if (current.deleted_at && !n.deleted_at) {
      await db.updateTable("notes").set({ deleted_at: current.deleted_at }).where("id", "=", n.id).execute();
    }
  }
  const attachments = new Map(state.attachments.map((a) => [a.id, a]));
  for (const a of await db.selectFrom("attachments").select(["id", "deleted_at"]).execute()) {
    const current = attachments.get(a.id);
    if (!current || current.upload_status === "deleting") {
      await db
        .updateTable("attachments")
        .set({ filename: "deleted", upload_status: "deleting", deleted_at: now, updated_at: now })
        .where("id", "=", a.id)
        .execute();
    } else if (!a.deleted_at && current.deleted_at) {
      await db
        .updateTable("attachments")
        .set({ deleted_at: current.deleted_at })
        .where("id", "=", a.id)
        .execute();
    }
  }
  await db.deleteFrom("csv_export_jobs").execute();
}

export async function applyRecovery(client: Client, state: RecoveryState, now: string) {
  return client.kysely.transaction().execute(async (db) => {
    const source = await origin(db);
    if (!(await recoveryPending(db))) throw new Error("Database already finalized");
    if (
      source.origin !== state.origin ||
      !Number.isSafeInteger(state.generation) ||
      state.generation <= source.generation
    )
      throw new Error("Recovery export must follow this backup");
    // A backup can predate a rotation, suspension or grant revocation. Never restore authority.
    await db.deleteFrom("worker_operations").execute();
    await db.deleteFrom("worker_tokens").execute();
    await db.deleteFrom("worker_credentials").execute();
    await db.deleteFrom("worker_grants").execute();
    await db.deleteFrom("worker_limits").execute();
    await db.updateTable("worker_duties").set({ origins_json: "[]" }).execute();
    await db.updateTable("ai_workers").set({
      status: "suspended", generation: sql<number>`generation + 1`, version: sql<number>`version + 1`,
    }).execute();
    // Unlike a normal suspension, restore also invalidates assignments awaiting human review.
    await db.updateTable("worker_assignments").set({
      state: "returned", claim_id: null, expires_at: null, review_at: null, answer: null, reason: "restore", version: sql<number>`version + 1`,
    }).where("state", "in", ["pending", "working", "waiting", "review"]).execute();
    await restrictAccess(db, client.driver, state, now);
    await reapplyDeletion(db, client.driver, state, now);
    await db.deleteFrom("business_app_tokens").execute();
    await db.deleteFrom("business_app_credentials").execute();
    await db.deleteFrom("business_app_token_limits").execute();
    await db.updateTable("business_apps").set({
      status: "suspended", operations_json: "[]", project_ids_json: "[]", version: sql<number>`version + 1`,
    }).where("status", "!=", "deleted").execute();
    await db.deleteFrom("oauthAccessToken").execute();
    await db.deleteFrom("oauthRefreshToken").execute();
    await db.deleteFrom("auth_verification").execute();
    await db.deleteFrom("password_reset_tokens").execute();
    await db.deleteFrom("bootstrap_tokens").execute();
    await db.deleteFrom("workspace_invitations").execute();
    await db.deleteFrom("auth_session").execute();
    await db
      .updateTable("recovery_origin")
      .set({ generation: state.generation })
      .where("singleton", "=", 1)
      .execute();
    await rotateReplayGeneration(db, client.driver);
    await db.insertInto("recovery_permit").values({ singleton: 1 }).execute();
  });
}
