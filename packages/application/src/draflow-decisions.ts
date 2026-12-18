type UnavailableReason =
  | "not-recorded" | "unsupported" | "expired" | "missing" | "integrity"
  | "environment" | "too-large" | "storage" | "incomplete";

export type DraflowDecisionComparison =
  | { status: "unavailable"; reason: UnavailableReason }
  | {
      status: "matched" | "different";
      revision: number;
      comparedRevision: number;
      differences: readonly {
        nodeId: string;
        runIndex: number;
        field: "order" | "arguments" | "route" | "reasons" | "input" | "output" | "status";
      }[];
    };

/** A running WorkflowWorker.host. Never open a second worker to verify a run.
 * There is deliberately no evidence, redrive, delivery or command capability. */
export interface DraflowDecisionReader {
  readonly organization: string | undefined;
  receipt(runId: string): { eventKey: string | null; revision: number } | null | undefined;
  replayDecision(runId: string, revision?: number): Promise<DraflowDecisionComparison>;
}
