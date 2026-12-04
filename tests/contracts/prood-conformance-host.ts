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
  createSystemIdGenerator,
  createWorkflowApprovalUseCases,
  createWorkUseCases,
  type Clock,
  type WorkflowApprovalFaultHooks,
} from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";
import type {
  AuditActorContext,
  TaskPublicId,
  UserId,
  WorkspaceId,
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

  let armedFault: FaultBoundary | undefined;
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
  };

  const allowMultiApproval = options.allowMultiApproval ?? true;
  const work = createWorkUseCases({ uow: db.uow, idGenerator, clock });
  const workflowApprovals = createWorkflowApprovalUseCases({
    uow: db.uow,
    idGenerator,
    clock,
    allowMultiApproval,
    allowedStepIds: [APPROVAL_STEP_ID],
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
  let sceneSeq = 0;

  async function seedTenant(
    tag: string,
    roleNames: readonly string[],
  ): Promise<{ workspaceId: WorkspaceId; users: Record<string, UserId>; taskId: TaskPublicId }> {
    const workspaceId = idGenerator.next("wks");
    const nowIso = clock.now().toISOString();
    const users: Record<string, UserId> = {};

    await db.uow.run(async (repos) => {
      await repos.workspaces.create({
        id: workspaceId,
        slug: `p1-${tag}-${++sceneSeq}`,
        name: `P1 Conformance ${tag}`,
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
          role: i === 0 ? "admin" : "member",
          createdAt: nowIso,
        });
      }
    });

    const firstUserId = users[roleNames[0]!]!;
    const actor: AuditActorContext = {
      userId: firstUserId,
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
      });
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

    faults: {
      arm(boundary: FaultBoundary) {
        armedFault = boundary;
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
      await worker.stop();
      await cleanupDb();
    },
  };
}
