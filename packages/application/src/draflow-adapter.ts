import type { WorkflowApprovalPort, WorkspaceId } from "@prood/domain";
import {
  createWorkflowApprovalUseCases,
  type DraflowHostCommandPort,
  type WorkflowApprovalUseCasesDeps,
  type WorkflowDeliveryItem,
} from "./work/workflow-approval-use-cases.js";

export interface DraflowRuleReference {
  readonly id: string;
  readonly revision: number;
}

export interface DraflowResolvedRuleDefinition {
  readonly definition: {
    readonly schema: "draflow.rule";
    readonly schemaVersion: 1;
    readonly id: string;
    readonly revision: number;
    readonly semanticsVersion: "strict/1";
    readonly inputSchema: {
      readonly id: string;
      readonly revision: number;
      readonly fields: Readonly<
        Record<
          string,
          {
            readonly type: "number" | "string" | "boolean";
            readonly integer?: boolean;
            readonly required: boolean;
            readonly nullable: boolean;
          }
        >
      >;
    };
    readonly outputSchema: {
      readonly id: string;
      readonly revision: number;
      readonly type: "object";
      readonly fields: Readonly<
        Record<
          string,
          {
            readonly type: "number" | "string" | "boolean";
            readonly required: boolean;
            readonly nullable: boolean;
          }
        >
      >;
    };
    readonly when: Record<string, unknown>;
    readonly then: Record<string, unknown>;
  };
  readonly contentDigest: string;
  readonly dependencies: readonly { readonly id: string; readonly revision: number }[];
}

export type DraflowRuleResolver = (
  reference: DraflowRuleReference,
  signal?: AbortSignal,
) => DraflowResolvedRuleDefinition | undefined;

export interface DraflowHostDeliveryQueue {
  claim(input: {
    leaseToken: string;
    leaseMs: number;
  }): Promise<WorkflowDeliveryItem | undefined>;
  confirm(input: {
    deliveryId: string;
    leaseToken: string;
    receipt: string;
  }): Promise<boolean>;
}

export interface DraflowHostAdapter {
  readonly approvals: WorkflowApprovalPort;
  readonly commands: DraflowHostCommandPort;
  readonly delivery: DraflowHostDeliveryQueue;
  readonly resolveRule: DraflowRuleResolver;
}

/**
 * Published Prood rule definition for I1a due-date change routing (Proposal v0.3 §6.3):
 * requests delaying a task by 14 or more calendar days route to `projectAdmin`.
 */
export const PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE: DraflowResolvedRuleDefinition =
  {
    definition: {
      schema: "draflow.rule",
      schemaVersion: 1,
      id: "due-change.long-delay-route",
      revision: 1,
      semanticsVersion: "strict/1",
      inputSchema: {
        id: "due-change.approval-facts",
        revision: 1,
        fields: {
          delayDays: {
            type: "number",
            integer: true,
            required: true,
            nullable: false,
          },
        },
      },
      outputSchema: {
        id: "due-change.approval-route",
        revision: 1,
        type: "object",
        fields: {
          approvalRoute: {
            type: "string",
            required: true,
            nullable: false,
          },
        },
      },
      when: { all: [{ field: "delayDays", op: "gte", value: 14 }] },
      then: { approvalRoute: "projectAdmin" },
    },
    contentDigest:
      "sha256:8aa31896db19581f8a8743f283375031bfe96d3476adaec7e4f30b9a735fe257",
    dependencies: [],
  };

/**
 * Published Prood rule definition for I1b agent task change-set routing (D-B1):
 * change sets affecting 5 or more tasks route to `workspaceAdmin`.
 */
export const PROOD_AGENT_CHANGE_ROUTE_RULE: DraflowResolvedRuleDefinition = {
  definition: {
    schema: "draflow.rule",
    schemaVersion: 1,
    id: "agent-change.route",
    revision: 1,
    semanticsVersion: "strict/1",
    inputSchema: {
      id: "agent-change.approval-facts",
      revision: 1,
      fields: {
        targetCount: {
          type: "number",
          integer: true,
          required: true,
          nullable: false,
        },
      },
    },
    outputSchema: {
      id: "agent-change.approval-route",
      revision: 1,
      type: "object",
      fields: {
        approvalRoute: {
          type: "string",
          required: true,
          nullable: false,
        },
      },
    },
    when: { all: [{ field: "targetCount", op: "gte", value: 5 }] },
    then: { approvalRoute: "workspaceAdmin" },
  },
  contentDigest:
    "sha256:34fb4a031aa016bbfa922c20278d74f677bedc227314a11b59de68f29e84752c",
  dependencies: [],
};

const PUBLISHED_PROOD_RULES: readonly DraflowResolvedRuleDefinition[] = [
  PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
  PROOD_AGENT_CHANGE_ROUTE_RULE,
];

/**
 * Resolves a Prood-published Draflow rule by exact `(id, revision)`.
 * Returns `undefined` for unknown IDs or unpublished revisions.
 */
export function resolveProodPublishedRule(
  reference: DraflowRuleReference,
  signal?: AbortSignal,
): DraflowResolvedRuleDefinition | undefined {
  if (signal?.aborted) {
    throw new Error("Aborted");
  }
  if (!reference) {
    return undefined;
  }
  for (const rule of PUBLISHED_PROOD_RULES) {
    if (
      reference.id === rule.definition.id &&
      reference.revision === rule.definition.revision
    ) {
      return structuredClone(rule);
    }
  }
  return undefined;
}

/**
 * Creates the workspace-scoped Draflow host adapter (I1a plan §6 Contract 8).
 * Accepts the same `deps` object as `createWorkUseCases(deps)` and pins
 * `approvals`, `commands`, and `delivery` strictly to `workspaceId`.
 */
export function createDraflowHostAdapter(
  deps: WorkflowApprovalUseCasesDeps,
  workspaceId: WorkspaceId,
): DraflowHostAdapter {
  const workflowApprovals = createWorkflowApprovalUseCases(deps);
  const approvals = workflowApprovals.createApprovalPort(workspaceId);
  const commands = workflowApprovals.createHostCommandPort(workspaceId);
  const delivery: DraflowHostDeliveryQueue = {
    claim(input: { leaseToken: string; leaseMs: number }) {
      return workflowApprovals.claimWorkflowDelivery({
        workspaceId,
        leaseToken: input.leaseToken,
        leaseMs: input.leaseMs,
      });
    },
    confirm(input: {
      deliveryId: string;
      leaseToken: string;
      receipt: string;
    }) {
      return workflowApprovals.confirmWorkflowDelivery({
        workspaceId,
        deliveryId: input.deliveryId,
        leaseToken: input.leaseToken,
        receipt: input.receipt,
      });
    },
  };
  return {
    approvals,
    commands,
    delivery,
    resolveRule: resolveProodPublishedRule,
  };
}
