import type { WorkspaceId } from "@prood/domain";
import type { ApiErrorResponse, CONTRACT_VERSION } from "./index.js";

export type RulePublishRefusalCode =
  | "forbidden"
  | "invalid_definition"
  | "id_mismatch"
  | "already_published"
  | "revision_conflict"
  | "revision_not_newer"
  | "invalid_tests"
  | "tests_failed";

export interface PublishRuleDefinitionRequest {
  readonly definition: unknown;
  readonly tests?: unknown;
}

export interface PublishRuleDefinitionResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly status: "published";
  readonly id: string;
  readonly revision: number;
  readonly contentDigest: string;
}

export interface PublishRuleDefinitionRefusedResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly status: "refused";
  readonly reasons: RulePublishRefusalCode[];
  readonly error: ApiErrorResponse["error"];
}

export interface PublishedRuleRevisionSummaryDto {
  readonly revision: number;
  readonly contentDigest: string;
  readonly publishedBy: string;
  readonly publishedAt: number;
  /**
   * True only for the two pre-R2 built-in revision-1 rules (`due-change.long-delay-route@1`
   * and `agent-change.route@1`) whose digest was computed via legacy `JSON.stringify`
   * prior to the `@draflow/rules/manage` canonical digest rule (PO decision D-R2-4).
   */
  readonly legacyDigest: boolean;
}

export interface PublishedRuleRevisionListResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly workspaceId: WorkspaceId;
  readonly ruleId: string;
  readonly revisions: PublishedRuleRevisionSummaryDto[];
}

export interface PublishedRuleRevisionDetailResponse {
  readonly contractVersion: typeof CONTRACT_VERSION;
  readonly workspaceId: WorkspaceId;
  readonly id: string;
  readonly revision: number;
  readonly definition: unknown;
  readonly contentDigest: string;
  readonly publishedBy: string;
  readonly publishedAt: number;
  readonly legacyDigest: boolean;
  readonly tests?: unknown;
}
