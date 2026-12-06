import type { WorkspaceId } from "@prood/domain";
import type { DraflowWorkflowDocument } from "./automation-compiler.js";

export type DraflowGrantStatus =
  | "matched"
  | "anonymous"
  | "runtime"
  | "invalidBinding"
  | "invalidDestination"
  | "noGrant"
  | "disabled"
  | "unavailable"
  | "originMismatch"
  | "versionUnavailable"
  | string;

export interface DraflowPublicationEffect {
  readonly workflowId: string;
  readonly revision: number | null;
  readonly nodeId: string;
  readonly nodeName: string;
  readonly phase: "execution" | "compensation";
  readonly kind: "read" | "write" | "unknown" | "undeclared" | "blocked";
  readonly mayRedirect?: boolean;
  readonly method?: string | null;
  readonly destination?: string | null;
  readonly credentialRefs: readonly string[];
  readonly grantStatus?: DraflowGrantStatus;
}

export interface DraflowTriggerEffects {
  readonly triggerId?: string;
  readonly triggerName?: string;
  readonly effects: readonly DraflowPublicationEffect[];
}

export interface DraflowPublicationChange {
  readonly trigger?: string;
  readonly added?: readonly DraflowPublicationEffect[];
  readonly removed?: readonly DraflowPublicationEffect[];
  readonly changed?: readonly Record<string, unknown>[];
  readonly [key: string]: unknown;
}

export interface DraflowPublicationComparison {
  readonly workflowId: string;
  readonly workflowName: string;
  readonly activeRevision: number | null;
  readonly changes: readonly DraflowPublicationChange[];
  readonly review: string;
}

export interface DraflowHttpGrantReport {
  readonly workflowId?: string;
  readonly workflowName?: string;
  readonly activeRevision?: number | null;
  readonly triggers?: readonly DraflowTriggerEffects[];
  readonly changes?: readonly DraflowPublicationChange[];
  readonly blocked: boolean;
  readonly issues: readonly DraflowHttpGrantIssue[];
}

export interface DraflowHttpGrantIssue {
  readonly workflowId: string;
  readonly nodeId: string;
  readonly nodeName?: string;
  readonly method?: string | null;
  readonly destination?: string | null;
  readonly credentialRefs: readonly string[];
  readonly grantStatus: DraflowGrantStatus;
}

export interface DraflowReleaseResult {
  readonly workflowId: string;
  readonly draflowRevision: number;
  readonly review: string;
}

export type DraflowPublicationErrorKind =
  | "revision_conflict"
  | "http_grant_drift"
  | "unauthorized"
  | "forbidden"
  | "invalid_workflow"
  | "unavailable";

export interface DraflowPublicationErrorOptions {
  readonly kind: DraflowPublicationErrorKind;
  readonly status?: number;
  readonly issues?: readonly DraflowHttpGrantIssue[];
  readonly cause?: unknown;
}

/**
 * Structured error thrown by `DraflowPublicationPort` implementations so
 * Prood's application layer can distinguish HTTP credential grant drift (`422`)
 * from revision/review conflicts (`409`) and transport/auth failures.
 */
export class DraflowPublicationError extends Error {
  readonly kind: DraflowPublicationErrorKind;
  readonly status: number | undefined;
  readonly issues: readonly DraflowHttpGrantIssue[];

  constructor(message: string, options: DraflowPublicationErrorOptions) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "DraflowPublicationError";
    this.kind = options.kind;
    this.status = options.status;
    this.issues = options.issues ?? [];
  }
}

export function isDraflowPublicationError(
  error: unknown,
): error is DraflowPublicationError {
  return error instanceof DraflowPublicationError;
}

/**
 * Returns true if a Draflow `grantStatus` value blocks `releaseWithHttpGrants`.
 * Matches Draflow's `operator-store.ts` semantics: only `undefined`, `"matched"`,
 * and `"anonymous"` are non-blocking.
 */
export function isBlockingDraflowGrantStatus(
  grantStatus: DraflowGrantStatus | undefined,
): boolean {
  return (
    grantStatus !== undefined &&
    grantStatus !== "matched" &&
    grantStatus !== "anonymous"
  );
}

/**
 * Extracts all blocking HTTP grant issues from a Draflow `checkHttpGrants` or
 * `compareHttpGrants` payload.
 */
export function collectBlockingGrantIssues(
  report: Pick<DraflowHttpGrantReport, "triggers" | "changes">,
): DraflowHttpGrantIssue[] {
  const issues: DraflowHttpGrantIssue[] = [];
  const seen = new Set<string>();

  const inspectEffect = (effect: DraflowPublicationEffect) => {
    if (!isBlockingDraflowGrantStatus(effect.grantStatus)) {
      return;
    }
    const status = effect.grantStatus!;
    const key = `${effect.workflowId}|${effect.nodeId}|${status}|${effect.destination ?? ""}`;
    if (seen.has(key)) return;
    seen.add(key);
    issues.push({
      workflowId: effect.workflowId,
      nodeId: effect.nodeId,
      nodeName: effect.nodeName,
      method: effect.method ?? null,
      destination: effect.destination ?? null,
      credentialRefs: [...(effect.credentialRefs ?? [])],
      grantStatus: status,
    });
  };

  const asPublicationEffect = (
    raw: unknown,
  ): DraflowPublicationEffect | null => {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return null;
    }
    const candidate = raw as Record<string, unknown>;
    if (
      typeof candidate.workflowId === "string" &&
      typeof candidate.nodeId === "string" &&
      typeof candidate.grantStatus === "string"
    ) {
      return candidate as unknown as DraflowPublicationEffect;
    }
    return null;
  };

  for (const trigger of report.triggers ?? []) {
    for (const effect of trigger.effects ?? []) {
      inspectEffect(effect);
    }
  }
  for (const change of report.changes ?? []) {
    for (const effect of change.added ?? []) {
      inspectEffect(effect);
    }
    for (const changedEntry of change.changed ?? []) {
      // Draflow compareHttpGrants may represent a modified effect directly or
      // under `{ after }` / `{ next }` / `{ current }` / `{ effect }`.
      const direct = asPublicationEffect(changedEntry);
      if (direct) {
        inspectEffect(direct);
        continue;
      }
      if (changedEntry && typeof changedEntry === "object") {
        const rec = changedEntry as Record<string, unknown>;
        for (const key of ["after", "next", "current", "effect", "to"] as const) {
          const nested = asPublicationEffect(rec[key]);
          if (nested) {
            inspectEffect(nested);
          }
        }
      }
    }
  }

  return issues;
}

/**
 * Pure port for Phase 9–10 Draflow publication preview, HTTP credential grant
 * verification, and checked release (ADR-0006 §4).
 *
 * Implementations MUST run outside Prood database transactions.
 */
export interface DraflowPublicationPort {
  previewPublication(input: {
    workspaceId: WorkspaceId;
    workflow: DraflowWorkflowDocument;
    compareActive?: boolean;
  }): Promise<DraflowPublicationComparison>;

  checkHttpGrants(input: {
    workspaceId: WorkspaceId;
    workflow: DraflowWorkflowDocument;
    compareActive?: boolean;
  }): Promise<DraflowHttpGrantReport>;

  releaseWorkflow(input: {
    workspaceId: WorkspaceId;
    workflow: DraflowWorkflowDocument;
    review: string;
    idempotencyKey: string;
    requireHttpGrants: boolean;
  }): Promise<DraflowReleaseResult>;

  buildOperatorConsoleUrl?(input: {
    workspaceId?: WorkspaceId;
    runId?: string;
    workflowId?: string;
  }): string | undefined;
}
