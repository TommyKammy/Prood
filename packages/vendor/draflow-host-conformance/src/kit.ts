import type { ApprovalCreateRequest } from './human-task-approval.js';
import type { ConformanceHost, PolicyRef, Scene } from './contract.js';

/** The contracts the kit checks. */
export const CONFORMANCE_CONTRACTS = ['approval-record', 'business-update', 'workflow-delivery', 'host-command'] as const;
export type ConformanceContract = (typeof CONFORMANCE_CONTRACTS)[number];

/** One check the kit runs against a host. It throws when the host breaks the contract. */
export interface ConformanceCase {
  /** Stable, for reports and for selecting cases. */
  id: string;
  contract: ConformanceContract;
  /**
   * The acceptance conditions it covers: H-A IDs from proposal 7.9, X and I IDs from 14.2,
   * `8.3` for the Phase 8.3 receipt contract it keeps from regressing, and D-I IDs for
   * the I1a plan decisions it checks.
   */
  covers: readonly string[];
  title: string;
  /** Host capabilities it needs. Without them the case is skipped, not failed. */
  needs?: readonly ('faults' | 'multiApproval' | 'workflowDelivery' | 'commands')[];
  run(host: ConformanceHost): Promise<void>;
}

export interface ConformanceResult {
  id: string;
  contract: ConformanceContract;
  covers: readonly string[];
  title: string;
  status: 'passed' | 'failed' | 'skipped';
  /** Why the case failed: its own error first, else the host's failure to open or close. */
  error?: unknown;
  /** The host's `close` failed. A case whose host cannot be closed fails. */
  cleanupError?: unknown;
}

/** Whether a host can run a case, and why not. */
export function unsupported(host: ConformanceHost, check: ConformanceCase): string | undefined {
  if (check.needs?.includes('faults') && !host.faults) return 'the host has no fault injection';
  if (check.needs?.includes('multiApproval') && !host.multiApproval) return 'the host approves with one approver only';
  if (check.needs?.includes('workflowDelivery') && !host.workflowDelivery) return 'the host has no workflow delivery queue';
  if (check.needs?.includes('commands') && !host.commands) return 'the host runs no business commands for Draflow';
  return undefined;
}

/**
 * Runs cases against hosts from `open`, one fresh host per case, and reports each. It
 * never throws: a case that fails, a host that cannot be opened and a host that cannot
 * be closed are each reported on their case, and the run goes on. A test runner can
 * instead register each case itself from `conformanceCases`.
 */
export async function runConformance(
  open: () => ConformanceHost | Promise<ConformanceHost>,
  cases: readonly ConformanceCase[],
): Promise<ConformanceResult[]> {
  const results: ConformanceResult[] = [];
  for (const check of cases) {
    const { id, contract, covers, title } = check;
    const result: ConformanceResult = { id, contract, covers, title, status: 'passed' };
    let host: ConformanceHost | undefined;
    try {
      host = await open();
      if (unsupported(host, check)) result.status = 'skipped';
      else await check.run(host);
    } catch (error) {
      result.status = 'failed';
      result.error = error;
    }
    try {
      await host?.close?.();
    } catch (error) {
      result.cleanupError = error;
      if (result.status !== 'failed') result.error = error;
      result.status = 'failed';
    }
    results.push(result);
  }
  return results;
}

const signal = () => new AbortController().signal;

/** What Draflow would send to create the approval request of an operation. */
export function createRequest(
  scene: Scene,
  operationId: string,
  overrides: Partial<ApprovalCreateRequest> & { policy?: PolicyRef } = {},
): ApprovalCreateRequest {
  const { policy = scene.policy, ...rest } = overrides;
  return {
    tenantId: scene.tenantId,
    operationId,
    approvalStepId: scene.approvalStepId,
    occurrence: 1,
    policyId: policy.id,
    policyRevision: policy.revision,
    runId: 'run-conformance',
    nodeId: 'approval',
    ...rest,
  };
}

/** A stable key for a request, standing in for Draflow's derived key. */
export const keyFor = (request: ApprovalCreateRequest) =>
  ['conformance', request.tenantId, request.operationId, request.approvalStepId, request.occurrence].join(':');

/** A scene with one open operation and its pending request. */
export async function pendingRequest(host: ConformanceHost, value = '2027-02-15') {
  const scene = await host.setup();
  const { operationId } = await host.openOperation({ tenantId: scene.tenantId, actor: scene.requester, value });
  const request = createRequest(scene, operationId);
  const created = await host.approvals(scene.tenantId).create(request, keyFor(request), signal());
  if (created.status !== 'created') throw new Error(`Expected the request to be created, got ${JSON.stringify(created)}`);
  return { scene, operationId, request, requestId: created.requestId, createdAt: host.clock.now() };
}

/** A scene with one operation whose request the approver has approved. */
export async function approvedRequest(host: ConformanceHost, value = '2027-02-15') {
  const pending = await pendingRequest(host, value);
  const { scene, requestId } = pending;
  const answered = await host.answer({
    tenantId: scene.tenantId,
    actor: scene.approver,
    requestId,
    answer: 'approve',
    requestKey: 'answer-' + requestId,
  });
  if (answered.status !== 'accepted') throw new Error(`Expected the approval to be accepted, got ${JSON.stringify(answered)}`);
  const receipt = await host.receipt(scene.tenantId, requestId);
  if (!receipt) throw new Error('The approved request has no receipt');
  return { ...pending, receipt };
}

export { signal };
