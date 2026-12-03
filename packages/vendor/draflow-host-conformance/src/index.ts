/**
 * @draflow/host-conformance — conformance kit and minimal test host (H1a-05, H1b).
 *
 * Checks a host against the approval record contract (proposal v0.3, chapter 7) and
 * the business update contract (chapter 9), including the Phase 8.3 receipt contract,
 * using synthetic data only. A host implements `ConformanceHost` over its own
 * application layer and runs `conformanceCases` against it. Private: it is not
 * published, and the test host is not a reference implementation for business use.
 * See docs/adr/0003-approval-binding.md and docs/h1a-plan.md.
 */

import { approvalCases } from './approval-cases.js';
import { businessCases } from './business-cases.js';
import { multiApprovalCases } from './multi-approval-cases.js';
import type { ConformanceCase } from './kit.js';

/** Every case, approval records first, then several approvers (H1b), then business updates. */
export const conformanceCases: readonly ConformanceCase[] = [...approvalCases, ...multiApprovalCases, ...businessCases];

export { approvalCases, businessCases, multiApprovalCases };
export {
  CONFORMANCE_CONTRACTS,
  approvedRequest,
  createRequest,
  keyFor,
  pendingRequest,
  runConformance,
  unsupported,
} from './kit.js';
export type { ConformanceCase, ConformanceContract, ConformanceResult } from './kit.js';
export { createTestHost, TEST_HOST_APPROVAL_MS } from './test-host.js';
export type * from './contract.js';
export type * from './human-task-approval.js';
