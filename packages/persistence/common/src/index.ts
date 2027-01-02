export * from "./purge-preflight.js";
export * from "./recovery.js";
import type { DatabaseHealthPort } from "@prood/application";
import type { DbDriverKind } from "@prood/contracts";

export * from "./backup-crypto.js";
export * from "./completion-preflight.js";
export { changeStatusRole } from "./status-role.js";
export { statusFieldMigration, readStatusFieldPreflight } from "./status-fields.js";
export * from "./errors.js";
export * from "./migrations.js";
export { businessEventMigration } from "./business-events.js";
export { businessAppMigration, businessAppAuthMigration, businessAppOperationMigration, taskSourceMigration, integrationTaskMigration, taskSourceAliasMigration } from "./business-apps.js";
export { taskActivityMigration } from "./task-activity.js";
export { timelineIndexMigration } from "./timeline-index.js";
export * from "./repositories.js";
export { buildAttachmentGcBacklogQuery } from "./repositories/retention.js";
export * from "./retry.js";
export * from "./schema.js";
export * from "./task-filter.js";
export { normalizeSearchText } from "@prood/domain";

export interface SmokeProbeResult {
  driver: DbDriverKind;
  persistedParentValue: string;
  persistedChildId: string;
  foreignKeyEnforced: boolean;
}

/**
 * Common persistence smoke adapter implemented by both SQLite and PostgreSQL backends.
 */
export interface DbSmokeAdapter extends DatabaseHealthPort {
  runPersistenceRoundTripCheck(
    probeKey: string,
    probeValue: string,
  ): Promise<SmokeProbeResult>;
}

export { taskDeliveryMigration } from "./task-delivery-migration.js";
export * from "./replay-policy.js";
export { retentionGraceAndIndexesMigration } from "./retention-migration.js";
export { workerMigration, workerJobMigration, workerResultMigration, workerInboxMigration, workerAuditMigration } from "./worker-migration.js";
export * from "./ai-workers.js";
