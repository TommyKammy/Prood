import { DEFAULT_LOCALE, type LocaleCode } from "@prood/domain";
import {
  CONTRACT_VERSION,
  type DbDriverKind,
  type HealthResponse,
} from "@prood/contracts";

export type { BusinessAppRequest, BusinessAppResult, BusinessAppHandler } from "./business-app-operations.js";
export { businessAppAuditActorId, checkBusinessAppAccess, authorizeBusinessApp, exchangeBusinessAppSecret } from "./business-app-auth.js";
export * from "./environment.js";
export * from "./ai-ports.js";
export * from "./work/ai-use-cases.js";
export * from "./attachments.js";
export * from "./auth.js";
export * from "./authz-port.js";
export * from "./id.js";
export * from "./mcp.js";
export * from "./persistence.js";
export * from "./realtime-cursor.js";
export * from "./realtime.js";
export * from "./retention.js";
export * from "./retention-policy.js";
export * from "./telemetry.js";
export * from "./work.js";
export { createCollaborationUseCases } from "./work/collaboration-use-cases.js";
export * from "./work/rule-publication-use-cases.js";
export * from "./work/workflow-approval-use-cases.js";
export * from "./draflow-adapter.js";
export * from "./draflow-decisions.js";
export {
  MAX_PARENT_HOPS as MAX_TASK_PROJECT_HOPS,
  movedSubtaskStatusResolver,
  evaluateProjectAuthzInTx,
  hydrateTasksCustomFieldsInTx,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
  type EvaluateProjectAuthzInput,
  type EvaluateProjectAuthzOutput,
} from "./work-helpers.js";

export interface Clock {
  now(): Date;
}

export interface DatabaseHealthPort {
  readonly driver: DbDriverKind;
  ping(): Promise<{ ok: true }>;
}

export interface HealthCheckDeps {
  clock: Clock;
  dbHealth: DatabaseHealthPort;
  locale?: LocaleCode;
}

/**
 * Pure application use case for health verification, independent of HTTP or DB driver.
 */
export function createHealthCheckUseCase(deps: HealthCheckDeps) {
  return async function getHealth(): Promise<HealthResponse> {
    await deps.dbHealth.ping();
    return {
      contractVersion: CONTRACT_VERSION,
      status: "ok",
      dbDriver: deps.dbHealth.driver,
      locale: deps.locale ?? DEFAULT_LOCALE,
      timestamp: deps.clock.now().toISOString(),
    };
  };
}

export * from "./audit.js";
export * from "./audit-backpressure.js";
export * from "./automation.js";
export * from "./automation-compiler.js";
export * from "./draflow-publication.js";
