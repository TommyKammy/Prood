import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  AnswerInput,
  AnswerOutcome,
  CancelTaskOutcome,
  ConformanceHost,
  FaultBoundary,
  ResourceState,
  Scene,
} from "@draflow/host-conformance";
import {
  createDraflowHostAdapter,
  createRulePublicationUseCases,
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
  type Clock,
  type WorkflowApprovalFaultHooks,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import {
  canWriteProjectTasks,
  isValidEntityId,
  type AuditActorContext,
  type ProjectId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { KyselyBackedDatabaseClient } from "@prood/persistence-common";
import {
  createPostgresDatabase,
  createPostgresSchema,
  dropPostgresSchema,
} from "@prood/persistence-postgres";
import { createSqliteDatabase } from "@prood/persistence-sqlite";
import { createProodWorker } from "@prood/worker";

export const PROOD_CONFORMANCE_APPROVAL_MS = 3 * 86_400_000;
const APPROVAL_STEP_ID = "manager";
const ALLOWED_APPROVAL_STEPS = ["manager", "reviewer"] as const;

export interface OpenProodConformanceHostOptions {
  driver: DbDriverKind;
  allowMultiApproval?: boolean;
  startMs?: number;
}

/**
 * Opens a real-persistence Prood `ConformanceHost` backed by an isolated
 * SQLite file or PostgreSQL schema, Prood's application use cases, and Prood's
 * unified worker (`createProodWorker().runApprovalExpiryOnce()`).
 */
export async function openProodConformanceHost(
  options: OpenProodConformanceHostOptions,
): Promise<ConformanceHost> {
  const startMs = options.startMs ?? Date.UTC(2027, 0, 4, 9, 0, 0, 0);
  let currentMs = startMs;
  const clock: Clock = { now: () => new Date(currentMs) };
  const idGenerator = createSystemIdGenerator();

  let db: KyselyBackedDatabaseClient;
  let cleanupDb: () => Promise<void>;

  if (options.driver === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "prood-p1-conformance-sqlite-"));
    db = createSqliteDatabase({ filePath: join(dir, "prood.sqlite") });
    await db.migrate();
    cleanupDb = async () => {
      await db.close();
      rmSync(dir, { recursive: true, force: true });
    };
  } else {
    const url = process.env.DATABASE_URL;
    if (!url) {
      throw new Error(
        "DATABASE_URL is required when PROOD_TEST_DB=postgres",
      );
    }
    const schema = `prood_p1_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
    await createPostgresSchema(url, schema);
    db = createPostgresDatabase({ connectionString: url, schema });
    await db.migrate();
    cleanupDb = async () => {
      await db.close();
      await dropPostgresSchema(url, schema);
    };
  }

  interface ApplyPauseHandle {
    notifyReached(): void;
    waitRelease: Promise<void>;
    release(): void;
  }

  let armedFault: FaultBoundary | undefined;
  let pendingApplyPause: ApplyPauseHandle | undefined;
  const faultHooks: WorkflowApprovalFaultHooks = {
    beforeCommit() {
      if (armedFault === "beforeCommit") {
        armedFault = undefined;
        throw new Error("Injected fault before commit");
      }
    },
    afterCommit() {
      if (armedFault === "afterCommit") {
        armedFault = undefined;
        throw new Error("Injected fault after commit: response lost");
      }
    },
    receiptLookup() {
      if (armedFault === "receiptLookup") {
        armedFault = undefined;
        throw new Error("Injected fault during receipt lookup");
      }
    },
    async beforeApplyWrite() {
      const pause = pendingApplyPause;
      if (!pause) {
        return;
      }
      pendingApplyPause = undefined;
      pause.notifyReached();
      await pause.waitRelease;
    },
  };

  const allowMultiApproval = options.allowMultiApproval ?? true;
  const work = createWorkUseCases({ uow: db.uow, idGenerator, clock });
  const rulePublication = createRulePublicationUseCases({
    uow: db.uow,
    idGenerator,
    clock,
  });
  const workflowApprovals = createWorkflowApprovalUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    allowMultiApproval,
    allowedStepIds: ALLOWED_APPROVAL_STEPS,
    faultHooks,
  });
  const worker = createProodWorker({
    uow: db.uow,
    idGenerator,
    clock,
    workflowApprovals,
    retentionEnabled: false,
    onError: () => undefined,
  });

  const tenantTaskMap = new Map<string, TaskPublicId>();
  const tenantProjectMap = new Map<string, ProjectId>();
  const tenantChangeSetMap = new Map<
    string,
    {
      projectId: ProjectId;
      agent: string;
      owner: string;
      resourceIds: TaskPublicId[];
    }
  >();
  let sceneSeq = 0;

  async function ensureStatusByName(
    workspaceId: WorkspaceId,
    projectId: ProjectId,
    name: string,
  ): Promise<StatusId> {
    return db.uow.run(async (repos) => {
      const existing = await repos.statuses.listByProject(projectId);
      const found = existing.find((s) => s.name === name);
      if (found) {
        return found.id;
      }
      const created = await repos.statuses.create({
        id: idGenerator.next("sts"),
        workspaceId,
        projectId,
        name,
        category: "todo",
        position: existing.length,
        createdAt: clock.now().toISOString(),
      });
      return created.id;
    });
  }

  async function seedTenant(
    tag: string,
    roleNames: readonly string[],
  ): Promise<{ workspaceId: WorkspaceId; users: Record<string, UserId>; taskId: TaskPublicId }> {
    const workspaceId = idGenerator.next("wks");
    const seedAdminId = idGenerator.next("usr");
    const nowIso = clock.now().toISOString();
    const users: Record<string, UserId> = {};

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: workspaceId,
        slug: `p1-${tag}-${++sceneSeq}`,
        name: `P1 Conformance ${tag}`,
        createdAt: nowIso,
      });

      await repos.users.create({
        id: seedAdminId,
        email: `seed-admin.${workspaceId}@example.com`,
        displayName: `Seed Admin (${tag})`,
        createdAt: nowIso,
        isInstanceAdmin: false,
      });
      await repos.memberships.create({
        id: idGenerator.next("mbr"),
        workspaceId,
        userId: seedAdminId,
        role: "admin",
        createdAt: nowIso,
      });

      for (let i = 0; i < roleNames.length; i += 1) {
        const roleName = roleNames[i]!;
        const userId = idGenerator.next("usr");
        users[roleName] = userId;
        await repos.users.create({
          id: userId,
          email: `${roleName}.${workspaceId}@example.com`,
          displayName: `${roleName} (${tag})`,
          createdAt: nowIso,
          isInstanceAdmin: false,
        });
        await repos.memberships.create({
          id: idGenerator.next("mbr"),
          workspaceId,
          userId,
          role: "member",
          createdAt: nowIso,
        });
      }
    });

    const actor: AuditActorContext = {
      userId: seedAdminId,
      actorType: "user",
      channel: "web",
    };
    const projRes = await work.createProject(actor, workspaceId, {
      name: `Conformance Project ${tag}`,
      kind: "general",
      visibility: "workspace",
    });
    if (!projRes.ok) {
      throw new Error(`Failed to create project: ${projRes.code}`);
    }
    const taskRes = await work.createTask(actor, projRes.data.project.id, {
      title: `Conformance Task ${tag}`,
      description: "",
      dueOn: "2027-01-31",
    });
    if (!taskRes.ok) {
      throw new Error(`Failed to create task: ${taskRes.code}`);
    }
    tenantTaskMap.set(workspaceId, taskRes.data.task.id);
    tenantProjectMap.set(workspaceId, projRes.data.project.id);
    return { workspaceId, users, taskId: taskRes.data.task.id };
  }

  return {
    approvals(tenantId: string) {
      return workflowApprovals.createApprovalPort(tenantId as WorkspaceId);
    },

    clock: {
      now: () => currentMs,
      advance(ms: number) {
        currentMs += ms;
      },
    },

    async setup(): Promise<Scene> {
      const main = await seedTenant("main", [
        "requester",
        "approver",
        "secondApprover",
        "member",
      ]);
      const foreign = await seedTenant("foreign", ["user"]);
      const wsId = main.workspaceId;
      const requester = main.users.requester!;
      const approver = main.users.approver!;
      const secondApprover = main.users.secondApprover!;
      const member = main.users.member!;

      const policySpecs = [
        { id: "single", revision: 3, mode: "single" as const, approvers: [approver, approver] },
        { id: "empty", revision: 1, mode: "single" as const, approvers: [] },
        { id: "self", revision: 1, mode: "single" as const, approvers: [requester] },
        { id: "all", revision: 1, mode: "all" as const, approvers: [approver, secondApprover] },
        { id: "any", revision: 1, mode: "any" as const, approvers: [approver, secondApprover] },
        {
          id: "duplicate",
          revision: 1,
          mode: "all" as const,
          approvers: [approver, secondApprover, approver],
        },
        {
          id: "group-self",
          revision: 1,
          mode: "any" as const,
          approvers: [approver, requester],
        },
        {
          id: "agent-change.workspace-admin",
          revision: 1,
          mode: "single" as const,
          approvers: [approver],
        },
        {
          id: "agent-change.project-lead",
          revision: 1,
          mode: "single" as const,
          approvers: [approver],
        },
      ];

      for (const spec of policySpecs) {
        await workflowApprovals.upsertPolicy({
          workspaceId: wsId,
          policyId: spec.id,
          revision: spec.revision,
          mode: spec.mode,
          approvalMs: PROOD_CONFORMANCE_APPROVAL_MS,
          approvers: spec.approvers,
        });
      }

      return {
        tenantId: wsId,
        requester,
        approver,
        secondApprover,
        member,
        foreign: {
          tenantId: foreign.workspaceId,
          user: foreign.users.user!,
        },
        approvalStepId: APPROVAL_STEP_ID,
        approvalMs: PROOD_CONFORMANCE_APPROVAL_MS,
        policy: { id: "single", revision: 3 },
        emptyPolicy: { id: "empty", revision: 1 },
        selfPolicy: { id: "self", revision: 1 },
        allPolicy: { id: "all", revision: 1 },
        anyPolicy: { id: "any", revision: 1 },
        duplicatePolicy: { id: "duplicate", revision: 1 },
        groupSelfPolicy: { id: "group-self", revision: 1 },
      };
    },

    async answer(input: AnswerInput): Promise<AnswerOutcome> {
      return workflowApprovals.answerApproval({
        workspaceId: input.tenantId as WorkspaceId,
        actorUserId: input.actor as UserId,
        requestId: input.requestId,
        answer: input.answer,
        requestKey: input.requestKey,
        ...(input.onBehalfOf !== undefined
          ? { onBehalfOfUserId: input.onBehalfOf as UserId }
          : {}),
      });
    },

    sendBack: true as const,

    reassignment: {
      async prepare(scene: Scene) {
        const admin = idGenerator.next("usr");
        const nowIso = clock.now().toISOString();
        await db.uow.run(async (repos) => {
          await repos.users.create({
            id: admin,
            email: `reassign-admin.${admin}@example.com`,
            displayName: "Reassignment Admin",
            createdAt: nowIso,
            isInstanceAdmin: false,
          });
          await repos.memberships.create({
            id: idGenerator.next("mbr"),
            workspaceId: scene.tenantId as WorkspaceId,
            userId: admin,
            role: "admin",
            createdAt: nowIso,
          });
        });
        return { admin };
      },

      async reassign(input) {
        return workflowApprovals.reassignApproval({
          workspaceId: input.tenantId as WorkspaceId,
          actorUserId: input.actor as UserId,
          requestId: input.requestId,
          fromUserId: input.from as UserId,
          toUserId: input.to as UserId,
          reason: input.reason,
          requestKey: input.requestKey,
        });
      },
    },

    delegation: {
      async delegate(input) {
        return workflowApprovals.delegateApproval({
          workspaceId: input.tenantId as WorkspaceId,
          fromUserId: input.from as UserId,
          toUserId: input.to as UserId,
          startsAtMs: input.startsAt,
          endsAtMs: input.endsAt,
          requestKey: input.requestKey,
        });
      },

      async revokeDelegation(input) {
        return workflowApprovals.revokeApprovalDelegation({
          workspaceId: input.tenantId as WorkspaceId,
          actorUserId: input.actor as UserId,
          delegationId: input.delegationId,
        });
      },
    },

    async cancelTask(input): Promise<CancelTaskOutcome> {
      return workflowApprovals.cancelApprovalByActor({
        workspaceId: input.tenantId as WorkspaceId,
        actorUserId: input.actor as UserId,
        requestId: input.requestId,
      });
    },

    async runExpiry(): Promise<void> {
      await worker.runApprovalExpiryOnce();
    },

    async receipt(tenantId: string, requestId: string) {
      return workflowApprovals.getReceipt(tenantId as WorkspaceId, requestId);
    },

    async decisionEvents(tenantId: string) {
      return workflowApprovals.listDecisionEvents(tenantId as WorkspaceId);
    },

    async revoke(tenantId: string, userId: string): Promise<void> {
      await db.uow.run(async (repos) => {
        await repos.memberships.deleteByWorkspaceAndUser(
          tenantId as WorkspaceId,
          userId as UserId,
        );
      });
    },

    async openOperation(input) {
      const taskId = tenantTaskMap.get(input.tenantId);
      if (!taskId) {
        throw new Error(`Unknown tenant: ${input.tenantId}`);
      }
      const op = await workflowApprovals.openOperation({
        workspaceId: input.tenantId as WorkspaceId,
        taskId,
        requesterUserId: input.actor as UserId,
        requestedDueOn: input.value,
      });
      return { operationId: op.id };
    },

    async record(tenantId: string): Promise<ResourceState> {
      const taskId = tenantTaskMap.get(tenantId);
      if (!taskId) {
        throw new Error(`Unknown tenant: ${tenantId}`);
      }
      const task = await db.uow.run((repos) => repos.tasks.findById(taskId));
      if (!task) {
        throw new Error(`Task not found: ${taskId}`);
      }
      return {
        resourceType: "task",
        resourceId: task.id,
        subject: task.dueOn ?? "",
        note: task.description,
        recordVersion: task.version,
        subjectContentVersion: task.subjectContentVersion ?? 1,
      };
    },

    async execute(command) {
      return workflowApprovals.executeOperation(command);
    },
    async cancelOperation(command) {
      return workflowApprovals.cancelOperation(command);
    },
    async edit(input) {
      const taskId = tenantTaskMap.get(input.tenantId);
      if (!taskId) {
        return { status: "rejected", reason: "forbidden" };
      }
      const actor: AuditActorContext = {
        userId: input.actor as UserId,
        actorType: "user",
        channel: "web",
      };
      const patch =
        input.field === "subject"
          ? { dueOn: input.value, expectedVersion: input.expectedRecordVersion }
          : {
              description: input.value,
              expectedVersion: input.expectedRecordVersion,
            };
      const updated = await work.updateTask(actor, taskId, patch, {
        workspaceId: input.tenantId as WorkspaceId,
        requireExpectedVersion: true,
      });
      if (!updated.ok) {
        if (updated.code === "VERSION_CONFLICT") {
          return { status: "rejected", reason: "stale_version" };
        }
        return { status: "rejected", reason: "forbidden" };
      }
      return { status: "saved", recordVersion: updated.data.task.version };
    },
    async commandResult(input) {
      return workflowApprovals.getCommandResult({
        workspaceId: input.tenantId as WorkspaceId,
        actorUserId: input.actor as UserId,
        commandType: input.commandType,
        commandId: input.commandId,
      });
    },
    async businessEvents(tenantId: string) {
      return workflowApprovals.listBusinessEvents(tenantId as WorkspaceId);
    },

    workflowDelivery: {
      async claim(input) {
        return workflowApprovals.claimWorkflowDelivery({
          workspaceId: input.tenantId as WorkspaceId,
          leaseToken: input.leaseToken,
          leaseMs: input.leaseMs,
        });
      },
      async confirm(input) {
        return workflowApprovals.confirmWorkflowDelivery({
          workspaceId: input.tenantId as WorkspaceId,
          deliveryId: input.deliveryId,
          leaseToken: input.leaseToken,
          receipt: input.receipt,
        });
      },
    },

    commands: {
      port(tenantId: string) {
        return workflowApprovals.createHostCommandPort(
          tenantId as WorkspaceId,
        );
      },
      async reflections(tenantId: string, operationId: string) {
        return workflowApprovals.listOperationReflections(
          tenantId as WorkspaceId,
          operationId,
        );
      },
    },

    changeSets: {
      async prepare(scene: Scene) {
        const wsId = scene.tenantId as WorkspaceId;
        const projectId = tenantProjectMap.get(wsId);
        if (!projectId) {
          throw new Error(`Unknown tenant: ${scene.tenantId}`);
        }
        const openStatusId = await ensureStatusByName(wsId, projectId, "open");
        const actor: AuditActorContext = {
          userId: scene.requester as UserId,
          actorType: "user",
          channel: "web",
        };
        const resourceIds: TaskPublicId[] = [];
        for (let index = 1; index <= 4; index += 1) {
          const res = await work.createTask(actor, projectId, {
            title: `ChangeSet Task ${index}`,
            description: "",
            statusId: openStatusId,
          });
          if (!res.ok) {
            throw new Error(`Failed to create changeSet task: ${res.code}`);
          }
          resourceIds.push(res.data.task.id);
        }
        const agent = `agt_${wsId}`;
        tenantChangeSetMap.set(wsId, {
          projectId,
          agent,
          owner: scene.requester,
          resourceIds,
        });
        return { agent, resourceIds };
      },

      async open(input) {
        const wsId = input.tenantId as WorkspaceId;
        const state = tenantChangeSetMap.get(wsId);
        if (!state || state.agent !== input.agent || state.owner !== input.actor) {
          throw new Error("Agent does not act for this actor");
        }
        if (input.changes.length === 0 || input.changes.length > 20) {
          throw new Error("A change set holds 1 to 20 changes");
        }
        const seen = new Set<string>();
        for (const change of input.changes) {
          if (
            typeof change.value !== "string" ||
            change.value === "" ||
            !isValidEntityId("tsk", change.resourceId) ||
            seen.has(change.resourceId)
          ) {
            throw new Error("Invalid or duplicate change entry");
          }
          seen.add(change.resourceId);
        }
        await db.uow.run(async (repos) => {
          const membership = await repos.memberships.findByWorkspaceAndUser(
            wsId,
            input.actor as UserId,
          );
          if (!membership) {
            throw new Error("Forbidden");
          }
          for (const change of input.changes) {
            const task = await repos.tasks.findById(change.resourceId as TaskPublicId);
            if (!task || task.workspaceId !== wsId || task.deletedAt !== null) {
              throw new Error("Unknown task");
            }
            const resolved = await resolveTaskEffectiveProject(repos, task);
            if (!resolved || resolved.project.workspaceId !== wsId) {
              throw new Error("Unknown task project");
            }
            const role = await resolveActorProjectRole(
              repos,
              input.actor as UserId,
              resolved.project,
            );
            if (!canWriteProjectTasks(role)) {
              throw new Error("Forbidden");
            }
          }
        });
        const statusIds: StatusId[] = [];
        for (const change of input.changes) {
          statusIds.push(
            await ensureStatusByName(wsId, state.projectId, change.value),
          );
        }
        const op = await workflowApprovals.openChangeSetOperation({
          workspaceId: wsId,
          requesterUserId: input.actor as UserId,
          agentId: input.agent,
          changes: input.changes.map((change, idx) => ({
            taskRef: change.resourceId,
            statusId: statusIds[idx]!,
          })),
        });
        return { operationId: op.id };
      },

      async edit(input) {
        const wsId = input.tenantId as WorkspaceId;
        const taskId = input.resourceId as TaskPublicId;
        if (!isValidEntityId("tsk", taskId)) {
          return { status: "rejected", reason: "forbidden" };
        }
        const existing = await db.uow.run((repos) => repos.tasks.findById(taskId));
        if (!existing || existing.workspaceId !== wsId || existing.deletedAt !== null) {
          return { status: "rejected", reason: "forbidden" };
        }
        const actor: AuditActorContext = {
          userId: input.actor as UserId,
          actorType: "user",
          channel: "web",
        };
        if (input.field === "subject") {
          const authorized = await db.uow.run(async (repos) => {
            const membership = await repos.memberships.findByWorkspaceAndUser(
              wsId,
              input.actor as UserId,
            );
            if (!membership) return null;
            const resolved = await resolveTaskEffectiveProject(repos, existing);
            if (!resolved || resolved.project.workspaceId !== wsId) return null;
            const role = await resolveActorProjectRole(
              repos,
              input.actor as UserId,
              resolved.project,
            );
            return canWriteProjectTasks(role) ? resolved.project.id : null;
          });
          if (!authorized) {
            return { status: "rejected", reason: "forbidden" };
          }
          const statusId = await ensureStatusByName(wsId, authorized, input.value);
          const updated = await work.updateTask(
            actor,
            taskId,
            { statusId, expectedVersion: input.expectedRecordVersion },
            { workspaceId: wsId, requireExpectedVersion: true },
          );
          if (!updated.ok) {
            return updated.code === "VERSION_CONFLICT"
              ? { status: "rejected", reason: "stale_version" }
              : { status: "rejected", reason: "forbidden" };
          }
          return { status: "saved", recordVersion: updated.data.task.version };
        }
        const updated = await work.updateTask(
          actor,
          taskId,
          { description: input.value, expectedVersion: input.expectedRecordVersion },
          { workspaceId: wsId, requireExpectedVersion: true },
        );
        if (!updated.ok) {
          return updated.code === "VERSION_CONFLICT"
            ? { status: "rejected", reason: "stale_version" }
            : { status: "rejected", reason: "forbidden" };
        }
        return { status: "saved", recordVersion: updated.data.task.version };
      },

      async records(tenantId: string): Promise<ResourceState[]> {
        const state = tenantChangeSetMap.get(tenantId);
        if (!state) {
          return [];
        }
        return db.uow.run(async (repos) => {
          const statuses = await repos.statuses.listByProject(state.projectId);
          const statusNames = new Map(statuses.map((s) => [s.id, s.name]));
          const out: ResourceState[] = [];
          for (const taskId of state.resourceIds) {
            const task = await repos.tasks.findById(taskId);
            if (!task) continue;
            out.push({
              resourceType: "task",
              resourceId: task.id,
              subject: task.statusId ? (statusNames.get(task.statusId) ?? "") : "",
              note: task.description,
              recordVersion: task.version,
              subjectContentVersion: task.subjectContentVersion ?? 1,
            });
          }
          return out;
        });
      },
    },

    faults: {
      arm(boundary: FaultBoundary) {
        armedFault = boundary;
      },
    },

    races: {
      pauseApply() {
        pendingApplyPause?.release();
        const runInCallerContext = AsyncLocalStorage.snapshot();
        let resolveReached!: () => void;
        const reached = new Promise<void>((resolve) => {
          resolveReached = resolve;
        });
        let resolveRelease!: () => void;
        let released = false;
        const waitRelease = new Promise<void>((resolve) => {
          resolveRelease = resolve;
        });
        const release = () => {
          if (released) return;
          released = true;
          resolveRelease();
        };
        pendingApplyPause = {
          notifyReached: () => {
            runInCallerContext(() => {
              resolveReached();
            });
          },
          waitRelease,
          release,
        };
        return { reached, release };
      },
    },

    rulePublication: {
      async prepare(scene: Scene) {
        const publisher = idGenerator.next("usr");
        const nowIso = clock.now().toISOString();
        await db.uow.run(async (repos) => {
          await repos.users.create({
            id: publisher,
            email: `publisher.${publisher}@example.com`,
            displayName: "Rule Publisher",
            createdAt: nowIso,
            isInstanceAdmin: false,
          });
          await repos.memberships.create({
            id: idGenerator.next("mbr"),
            workspaceId: scene.tenantId as WorkspaceId,
            userId: publisher,
            role: "admin",
            createdAt: nowIso,
          });
        });
        return { publisher };
      },

      async prepareEditor(scene: Scene) {
        const editor = idGenerator.next("usr");
        const nowIso = clock.now().toISOString();
        await db.uow.run(async (repos) => {
          await repos.users.create({
            id: editor,
            email: `editor.${editor}@example.com`,
            displayName: "Rule Editor",
            createdAt: nowIso,
            isInstanceAdmin: false,
          });
          await repos.memberships.create({
            id: idGenerator.next("mbr"),
            workspaceId: scene.tenantId as WorkspaceId,
            userId: editor,
            role: "member",
            createdAt: nowIso,
          });
        });
        return { editor };
      },

      async publish(input) {
        return rulePublication.publishRuleDefinition({
          workspaceId: input.tenantId as WorkspaceId,
          actorUserId: input.actor,
          definition: input.definition,
          ...(input.tests !== undefined ? { tests: input.tests } : {}),
        });
      },

      async resolve(input) {
        const adapter = createDraflowHostAdapter(
          { uow: db.uow, idGenerator, clock },
          input.tenantId as WorkspaceId,
        );
        const resolved = await adapter.resolveRule({
          id: input.id,
          revision: input.revision,
        });
        if (!resolved) {
          return undefined;
        }
        return {
          definition: resolved.definition as unknown as {
            [key: string]: unknown;
          },
          contentDigest: resolved.contentDigest,
          dependencies: resolved.dependencies.map((dep) => ({
            id: dep.id,
            revision: dep.revision,
            contentDigest: "",
          })),
        };
      },

      async revisions(input) {
        return rulePublication.listRevisions({
          workspaceId: input.tenantId as WorkspaceId,
          id: input.id,
        });
      },
    },

    ...(allowMultiApproval
      ? {
          multiApproval: {
            async setApprovers(
              tenantId: string,
              policyId: string,
              users: readonly string[],
            ): Promise<void> {
              const updated = await workflowApprovals.setPolicyApprovers({
                workspaceId: tenantId as WorkspaceId,
                policyId,
                approvers: users as readonly UserId[],
              });
              if (!updated) {
                throw new Error(`Unknown approval policy: ${policyId}`);
              }
            },
          },
        }
      : {}),

    async close(): Promise<void> {
      pendingApplyPause?.release();
      pendingApplyPause = undefined;
      await worker.stop();
      await cleanupDb();
    },
  };
}
