/**
 * @draflow/host-conformance — conformance kit and minimal test host (H1a-05, H1b, I1a-04).
 *
 * Checks a host against the approval record contract (proposal v0.3, chapter 7), the
 * business update contract (chapter 9, with the Phase 8.3 receipt contract), and what
 * I1a needs from a host: workflow delivery and business commands run for Draflow
 * (docs/i1a-plan.md, section 6), using synthetic data only. A host implements `ConformanceHost` over its own
 * application layer and runs `conformanceCases` against it. Private: it is not
 * published, and the test host is not a reference implementation for business use.
 * See docs/adr/0003-approval-binding.md and docs/h1a-plan.md.
 */

import { approvalCases } from './approval-cases.js';
import { businessCases } from './business-cases.js';
import { commandCases } from './command-cases.js';
import { deliveryCases } from './delivery-cases.js';
import { multiApprovalCases } from './multi-approval-cases.js';
import type { ConformanceCase } from './kit.js';

/**
 * Every case: approval records, several approvers (H1b), business updates, then what I1a
 * adds (I1a-04): workflow delivery and the business commands Draflow runs.
 */
export const conformanceCases: readonly ConformanceCase[] = [
  ...approvalCases,
  ...multiApprovalCases,
  ...businessCases,
  ...deliveryCases,
  ...commandCases,
];

export { approvalCases, businessCases, commandCases, deliveryCases, multiApprovalCases };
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
