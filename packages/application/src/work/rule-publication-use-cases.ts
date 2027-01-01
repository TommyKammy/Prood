import type { ResolvedRuleDefinition } from "@draflow/rules";
import {
  checkPublication,
  type PublicationReason,
  type SavedTests,
} from "@draflow/rules/manage";
import type { ResolvedDecisionTable } from "@draflow/rules/table";
import {
  isValidEntityId,
  type ActorType,
  type EventChannel,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type { AuditBackpressureGuard } from "../audit-backpressure.js";
import type { IdGenerator } from "../id.js";
import type { Clock } from "../index.js";
import type {
  PublishedRuleRevisionRecord,
  PublishedRuleSchemaKind,
  UnitOfWork,
} from "../persistence.js";

/**
 * Published definition returned to Draflow's Rule Evaluate node (R2-P1):
 * either a `draflow.rule` or a `draflow.decisionTable`, never falling back
 * to another revision or latest.
 */
export type DraflowPublishedDefinition =
  | ResolvedRuleDefinition
  | ResolvedDecisionTable;

export type RulePublishRefusal = "forbidden" | PublicationReason;

export type RulePublishOutcome =
  | {
      readonly status: "published";
      readonly id: string;
      readonly revision: number;
      readonly contentDigest: string;
    }
  | {
      readonly status: "refused";
      readonly reasons: RulePublishRefusal[];
    };

export interface PublishedRuleRevisionSummary {
  readonly revision: number;
  readonly contentDigest: string;
  readonly publishedBy: string;
  readonly publishedAt: number;
}

export interface PublishedRuleRevisionSummaryWithLegacy
  extends PublishedRuleRevisionSummary {
  readonly legacyDigest: boolean;
}

export interface PublishedRuleRevisionDetail {
  readonly id: string;
  readonly revision: number;
  readonly definition: unknown;
  readonly contentDigest: string;
  readonly publishedBy: string;
  readonly publishedAt: number;
  readonly legacyDigest: boolean;
  readonly tests?: unknown;
}

export type MemberRuleQueryResult<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      readonly status: 401 | 404;
      readonly code: "UNAUTHORIZED" | "NOT_FOUND";
      readonly messageKey: string;
    };

export interface PublishRuleDefinitionInput {
  readonly workspaceId: WorkspaceId;
  readonly actorUserId: string;
  readonly definition: unknown;
  readonly tests?: unknown;
  readonly actorType?: ActorType;
  readonly channel?: EventChannel;
}

export interface ResolveRuleDefinitionInput {
  readonly workspaceId: WorkspaceId;
  readonly id: string;
  readonly revision: number;
  readonly signal?: AbortSignal;
}

export interface ListPublishedRuleRevisionsInput {
  readonly workspaceId: WorkspaceId;
  readonly id: string;
}

export interface RulePublicationUseCasesDeps {
  readonly uow: UnitOfWork;
  readonly idGenerator: IdGenerator;
  readonly clock: Clock;
  readonly auditBackpressure?: AuditBackpressureGuard;
}

/**
 * Legacy pre-R2 published Prood rule definition for I1a due-date change routing
 * (Proposal v0.3 §6.3): requests delaying a task by 14 or more calendar days
 * route to `projectAdmin`.
 *
 * PO decision D-R2-4: this revision 1 retains its original pre-canonical-digest
 * `JSON.stringify` SHA-256 verbatim rather than being recomputed under the R2
 * canonical digest rule.
 */
export const PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE: ResolvedRuleDefinition = {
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
 * Legacy pre-R2 published Prood rule definition for I1b agent task change-set
 * routing (D-B1): change sets affecting 5 or more tasks route to `workspaceAdmin`.
 *
 * PO decision D-R2-4: this revision 1 retains its original pre-canonical-digest
 * `JSON.stringify` SHA-256 verbatim rather than being recomputed under the R2
 * canonical digest rule.
 */
export const PROOD_AGENT_CHANGE_ROUTE_RULE: ResolvedRuleDefinition = {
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

const BUILTIN_PUBLISHED_PROOD_RULES: readonly ResolvedRuleDefinition[] = [
  PROOD_DUE_CHANGE_LONG_DELAY_ROUTE_RULE,
  PROOD_AGENT_CHANGE_ROUTE_RULE,
];

const MAX_PG_INT4 = 2_147_483_647;
const MAX_PUBLISH_CONFLICT_ATTEMPTS = 5;

function findBuiltinRule(
  ruleId: string,
  revision?: number,
): ResolvedRuleDefinition | undefined {
  for (const rule of BUILTIN_PUBLISHED_PROOD_RULES) {
    if (
      rule.definition.id === ruleId &&
      (revision === undefined || rule.definition.revision === revision)
    ) {
      return structuredClone(rule);
    }
  }
  return undefined;
}

/**
 * Returns true iff `(ruleId, revision, contentDigest)` matches one of the two
 * pre-R2 built-in rules whose digest was produced via legacy `JSON.stringify`
 * rather than `@draflow/rules/manage`'s canonical digest rule (PO decision D-R2-4).
 */
export function isLegacyBuiltinRuleDigest(
  ruleId: string,
  revision: number,
  contentDigest: string,
): boolean {
  const builtin = findBuiltinRule(ruleId, revision);
  return builtin !== undefined && builtin.contentDigest === contentDigest;
}

function isValidRevisionNumber(revision: unknown): revision is number {
  return (
    typeof revision === "number" &&
    Number.isInteger(revision) &&
    revision >= 1 &&
    revision <= MAX_PG_INT4
  );
}

function toResolvedDefinition(
  record: PublishedRuleRevisionRecord,
): DraflowPublishedDefinition {
  return {
    definition: JSON.parse(record.definitionJson),
    contentDigest: record.contentDigest,
    dependencies: [],
  } as DraflowPublishedDefinition;
}

function safeClone<T>(value: T): T {
  try {
    return structuredClone(value);
  } catch {
    return value;
  }
}

export function createRulePublicationUseCases(deps: RulePublicationUseCasesDeps) {
  function runRead<T>(
    fn: Parameters<UnitOfWork["run"]>[0] extends (repos: infer R) => unknown
      ? (repos: R) => Promise<T>
      : never,
  ): Promise<T> {
    if (deps.uow.runReadOnly) {
      return deps.uow.runReadOnly(fn);
    }
    return deps.uow.run(fn);
  }

  return {
    /**
     * Validates and immutably publishes a `draflow.rule` or `draflow.decisionTable`
     * revision for a workspace (R2-P1, ADR 0005 §5).
     *
     * Authorization: only active (non-disabled) workspace `admin` members may publish.
     * Serialization: per-`(workspaceId, ruleId)` advisory lock on PostgreSQL +
     * `UNIQUE (workspace_id, rule_id, revision)` conflict retry across SQLite/PostgreSQL.
     */
    async publishRuleDefinition(
      input: PublishRuleDefinitionInput,
    ): Promise<RulePublishOutcome> {
      const candidateSnapshot = safeClone(input.definition);
      const testsSnapshot =
        input.tests !== undefined ? safeClone(input.tests) : undefined;

      const candidateObj =
        candidateSnapshot !== null && typeof candidateSnapshot === "object"
          ? (candidateSnapshot as Record<string, unknown>)
          : null;
      const candidateRuleId =
        candidateObj &&
        typeof candidateObj.id === "string" &&
        candidateObj.id.length > 0
          ? candidateObj.id
          : null;

      await deps.auditBackpressure?.enforceOrThrow("automation.rule.publish");

      for (let attempt = 0; attempt < MAX_PUBLISH_CONFLICT_ATTEMPTS; attempt += 1) {
        const outcome = await deps.uow.run<RulePublishOutcome | null>(
          async (repos) => {
            if (!isValidEntityId("usr", input.actorUserId)) {
              return { status: "refused", reasons: ["forbidden"] };
            }
            const actorUserId = input.actorUserId as UserId;
            const [user, membership] = await Promise.all([
              repos.users.findById(actorUserId),
              repos.memberships.findByWorkspaceAndUser(
                input.workspaceId,
                actorUserId,
              ),
            ]);
            if (
              !user ||
              user.disabledAt !== null ||
              !membership ||
              membership.role !== "admin"
            ) {
                if (user && user.disabledAt === null && membership) {
                  await repos.outbox.append({
                    id: deps.idGenerator.next("out"), eventId: deps.idGenerator.next("evt"), schemaVersion: 1,
                    workspaceId: input.workspaceId, projectId: null, actorUserId,
                    actorType: input.actorType ?? "user", channel: input.channel ?? "system",
                    eventType: "rule.publish.denied", action: "rule.publish", outcome: "denied",
                    targetType: "workspace", targetId: input.workspaceId, reasonCode: "FORBIDDEN",
                    payload: {}, occurredAt: deps.clock.now().toISOString(),
                  });
                }
              return { status: "refused", reasons: ["forbidden"] };
            }

            let previous: DraflowPublishedDefinition | undefined;
            if (candidateRuleId !== null) {
              await repos.publishedRules.lockForPublish(
                input.workspaceId,
                candidateRuleId,
              );
              const latestDb =
                await repos.publishedRules.findLatestByWorkspaceAndRuleId(
                  input.workspaceId,
                  candidateRuleId,
                );
              if (latestDb) {
                previous = toResolvedDefinition(latestDb);
              } else {
                previous = findBuiltinRule(candidateRuleId);
              }
            }

            const check = await checkPublication({
              candidate: candidateSnapshot,
              ...(previous ? { previous } : {}),
              ...(testsSnapshot !== undefined
                ? { tests: testsSnapshot as SavedTests }
                : {}),
            });

            if (!check.publishable) {
              return {
                status: "refused",
                reasons: [...check.reasons],
              };
            }

            const validatedObj = candidateSnapshot as Record<string, unknown>;
            const ruleId = validatedObj.id as string;
            const revision = validatedObj.revision as number;
            const schemaKind = validatedObj.schema as PublishedRuleSchemaKind;
            const contentDigest = check.contentDigest;

            if (
              typeof ruleId !== "string" ||
              ruleId.length === 0 ||
              !isValidRevisionNumber(revision) ||
              (schemaKind !== "draflow.rule" &&
                schemaKind !== "draflow.decisionTable") ||
              typeof contentDigest !== "string" ||
              contentDigest.length === 0
            ) {
              return { status: "refused", reasons: ["invalid_definition"] };
            }

            const nowIso = deps.clock.now().toISOString();
            const inserted = await repos.publishedRules.insertIfAbsent({
              id: deps.idGenerator.next("rul"),
              workspaceId: input.workspaceId,
              ruleId,
              revision,
              schemaKind,
              definitionJson: JSON.stringify(candidateSnapshot),
              contentDigest,
              testsJson:
                testsSnapshot !== undefined
                  ? JSON.stringify(testsSnapshot)
                  : null,
              publishedBy: actorUserId,
              publishedAt: nowIso,
            });

            if (!inserted) {
              // Concurrent publisher won the `(workspaceId, ruleId, revision)` slot;
              // retry in a fresh transaction so `checkPublication` computes the exact refusal reason.
              return null;
            }

            await repos.outbox.append({
              id: deps.idGenerator.next("out"),
              eventId: deps.idGenerator.next("evt"),
              schemaVersion: 1,
              workspaceId: input.workspaceId,
              projectId: null,
              eventType: "rule.definition.published",
              action: "rule.publish",
              outcome: "succeeded",
              actorUserId,
              actorType: input.actorType ?? "user",
              channel: input.channel ?? "system",
              targetType: "rule_definition",
              targetId: `${ruleId}@${revision}`,
              reasonCode: null,
              payload: {
                ruleId,
                revision,
                schemaKind,
                contentDigest: inserted.contentDigest,
                publishedBy: inserted.publishedBy,
                publishedAt: inserted.publishedAt,
              },
              occurredAt: nowIso,
            });

            return {
              status: "published",
              id: inserted.ruleId,
              revision: inserted.revision,
              contentDigest: inserted.contentDigest,
            };
          },
        );

        if (outcome !== null) {
          return outcome;
        }
      }

      return { status: "refused", reasons: ["revision_conflict"] };
    },

    /**
     * Resolves an exact `(workspaceId, id, revision)` published definition.
     * Never falls back to another revision or latest. Returns a fresh copy on
     * every call, or `undefined` if not published in the workspace (with D-R2-4
     * fallback for the two legacy revision-1 Prood rules).
     */
    async resolveRule(
      input: ResolveRuleDefinitionInput,
    ): Promise<DraflowPublishedDefinition | undefined> {
      if (input.signal?.aborted) {
        throw new Error("Aborted");
      }
      if (
        typeof input.id !== "string" ||
        input.id.length === 0 ||
        !isValidRevisionNumber(input.revision)
      ) {
        return undefined;
      }
      const record = await runRead((repos) =>
        repos.publishedRules.findByWorkspaceAndKey(
          input.workspaceId,
          input.id,
          input.revision,
        ),
      );
      if (record) {
        return toResolvedDefinition(record);
      }
      return findBuiltinRule(input.id, input.revision);
    },

    /**
     * Lists every published revision record of `id` in `workspaceId` in ascending
     * revision order.
     */
    async listRevisions(
      input: ListPublishedRuleRevisionsInput,
    ): Promise<PublishedRuleRevisionSummary[]> {
      if (typeof input.id !== "string" || input.id.length === 0) {
        return [];
      }
      const rows = await runRead((repos) =>
        repos.publishedRules.listByWorkspaceAndRuleId(
          input.workspaceId,
          input.id,
        ),
      );
      const summaries: PublishedRuleRevisionSummary[] = rows.map((row) => ({
        revision: row.revision,
        contentDigest: row.contentDigest,
        publishedBy: row.publishedBy,
        publishedAt: Date.parse(row.publishedAt),
      }));

      const builtin = findBuiltinRule(input.id, 1);
      if (builtin && !summaries.some((entry) => entry.revision === 1)) {
        summaries.unshift({
          revision: 1,
          contentDigest: builtin.contentDigest,
          publishedBy: "system",
          publishedAt: 0,
        });
      }
      return summaries;
    },

    /**
     * Lists published revisions for an active workspace member (any workspace
     * role). Annotates legacy D-R2-4 built-in revision-1 entries with
     * `legacyDigest: true`.
     */
    async listRevisionsForMember(input: {
      readonly workspaceId: WorkspaceId;
      readonly actorUserId: string;
      readonly id: string;
    }): Promise<MemberRuleQueryResult<PublishedRuleRevisionSummaryWithLegacy[]>> {
      if (!isValidEntityId("usr", input.actorUserId)) {
        return {
          ok: false,
          status: 401,
          code: "UNAUTHORIZED",
          messageKey: "error.unauthorized",
        };
      }
      const actorUserId = input.actorUserId as UserId;
      return runRead(async (repos) => {
        const [user, membership] = await Promise.all([
          repos.users.findById(actorUserId),
          repos.memberships.findByWorkspaceAndUser(
            input.workspaceId,
            actorUserId,
          ),
        ]);
        if (!user || user.disabledAt !== null) {
          return {
            ok: false,
            status: 401,
            code: "UNAUTHORIZED",
            messageKey: "error.userDisabled",
          };
        }
        if (!membership) {
          return {
            ok: false,
            status: 404,
            code: "NOT_FOUND",
            messageKey: "error.notFound",
          };
        }
        if (typeof input.id !== "string" || input.id.length === 0) {
          return { ok: true, data: [] };
        }
        const rows = await repos.publishedRules.listByWorkspaceAndRuleId(
          input.workspaceId,
          input.id,
        );
        const revisions: PublishedRuleRevisionSummaryWithLegacy[] = rows.map(
          (row) => ({
            revision: row.revision,
            contentDigest: row.contentDigest,
            publishedBy: row.publishedBy,
            publishedAt: Date.parse(row.publishedAt),
            legacyDigest: false,
          }),
        );
        const builtin = findBuiltinRule(input.id, 1);
        if (builtin && !revisions.some((entry) => entry.revision === 1)) {
          revisions.unshift({
            revision: 1,
            contentDigest: builtin.contentDigest,
            publishedBy: "system",
            publishedAt: 0,
            legacyDigest: true,
          });
        }
        return { ok: true, data: revisions };
      });
    },

    /**
     * Fetches an exact published revision for an active workspace member (any
     * workspace role). Never resolves `latest` or falls back to another revision.
     */
    async getRevisionForMember(input: {
      readonly workspaceId: WorkspaceId;
      readonly actorUserId: string;
      readonly id: string;
      readonly revision: number;
    }): Promise<MemberRuleQueryResult<PublishedRuleRevisionDetail>> {
      if (!isValidEntityId("usr", input.actorUserId)) {
        return {
          ok: false,
          status: 401,
          code: "UNAUTHORIZED",
          messageKey: "error.unauthorized",
        };
      }
      const actorUserId = input.actorUserId as UserId;
      return runRead(async (repos) => {
        const [user, membership] = await Promise.all([
          repos.users.findById(actorUserId),
          repos.memberships.findByWorkspaceAndUser(
            input.workspaceId,
            actorUserId,
          ),
        ]);
        if (!user || user.disabledAt !== null) {
          return {
            ok: false,
            status: 401,
            code: "UNAUTHORIZED",
            messageKey: "error.userDisabled",
          };
        }
        if (!membership) {
          return {
            ok: false,
            status: 404,
            code: "NOT_FOUND",
            messageKey: "error.notFound",
          };
        }
        if (
          typeof input.id !== "string" ||
          input.id.length === 0 ||
          !isValidRevisionNumber(input.revision)
        ) {
          return {
            ok: false,
            status: 404,
            code: "NOT_FOUND",
            messageKey: "error.notFound",
          };
        }
        const row = await repos.publishedRules.findByWorkspaceAndKey(
          input.workspaceId,
          input.id,
          input.revision,
        );
        if (row) {
          const parsedTests =
            row.testsJson !== null ? JSON.parse(row.testsJson) : undefined;
          return {
            ok: true,
            data: {
              id: row.ruleId,
              revision: row.revision,
              definition: JSON.parse(row.definitionJson),
              contentDigest: row.contentDigest,
              publishedBy: row.publishedBy,
              publishedAt: Date.parse(row.publishedAt),
              legacyDigest: false,
              ...(parsedTests !== undefined ? { tests: parsedTests } : {}),
            },
          };
        }
        const builtin = findBuiltinRule(input.id, input.revision);
        if (builtin) {
          return {
            ok: true,
            data: {
              id: builtin.definition.id,
              revision: builtin.definition.revision,
              definition: builtin.definition,
              contentDigest: builtin.contentDigest,
              publishedBy: "system",
              publishedAt: 0,
              legacyDigest: true,
            },
          };
        }
        return {
          ok: false,
          status: 404,
          code: "NOT_FOUND",
          messageKey: "error.notFound",
        };
      });
    },
  };
}
