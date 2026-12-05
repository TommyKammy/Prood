import type { ResolvedRuleDefinition } from "@draflow/rules";
import type { WorkflowApprovalPort, WorkspaceId } from "@prood/domain";
import {
  createRulePublicationUseCases,
  PROOD_AGENT_CHANGE_ROUTE_RULE,
  PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
  type DraflowPublishedDefinition,
} from "./work/rule-publication-use-cases.js";
import {
  createWorkflowApprovalUseCases,
  type DraflowHostCommandPort,
  type WorkflowApprovalUseCasesDeps,
  type WorkflowDeliveryItem,
} from "./work/workflow-approval-use-cases.js";

export {
  PROOD_AGENT_CHANGE_ROUTE_RULE,
  PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
};

export interface DraflowRuleReference {
  readonly id: string;
  readonly revision: number;
}

export type DraflowResolvedRuleDefinition = ResolvedRuleDefinition;

export type DraflowRuleResolver = (
  reference: DraflowRuleReference,
  signal?: AbortSignal,
) => Promise<DraflowPublishedDefinition | undefined>;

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

const BUILTIN_PUBLISHED_PROOD_RULES: readonly ResolvedRuleDefinition[] = [
  PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
  PROOD_AGENT_CHANGE_ROUTE_RULE,
];

/**
 * Resolves the two legacy built-in Prood rules (PO decision D-R2-4) synchronously
 * by exact `(id, revision)`. For workspace-stored rules & decision tables, use
 * `createDraflowHostAdapter(deps, workspaceId).resolveRule` or
 * `createRulePublicationUseCases(deps).resolveRule`.
 */
export function resolveProodPublishedRule(
  reference: DraflowRuleReference,
  signal?: AbortSignal,
): ResolvedRuleDefinition | undefined {
  if (signal?.aborted) {
    throw new Error("Aborted");
  }
  if (!reference) {
    return undefined;
  }
  for (const rule of BUILTIN_PUBLISHED_PROOD_RULES) {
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
 * Creates the workspace-scoped Draflow host adapter (I1a plan §6 Contract 8, R2-P1).
 * Accepts the same `deps` object as `createWorkUseCases(deps)` and pins
 * `approvals`, `commands`, `delivery`, and `resolveRule` strictly to `workspaceId`.
 */
export function createDraflowHostAdapter(
  deps: WorkflowApprovalUseCasesDeps,
  workspaceId: WorkspaceId,
): DraflowHostAdapter {
  const workflowApprovals = createWorkflowApprovalUseCases(deps);
  const rulePublication = createRulePublicationUseCases(deps);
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
  const resolveRule: DraflowRuleResolver = (
    reference: DraflowRuleReference,
    signal?: AbortSignal,
  ) => {
    if (!reference) {
      return Promise.resolve(undefined);
    }
    return rulePublication.resolveRule({
      workspaceId,
      id: reference.id,
      revision: reference.revision,
      ...(signal ? { signal } : {}),
    });
  };
  return {
    approvals,
    commands,
    delivery,
    resolveRule,
  };
}
