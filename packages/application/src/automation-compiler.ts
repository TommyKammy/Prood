import { NodeRegistry, parseWorkflow, validateWorkflow } from "@draflow/core";
import {
  httpRequestNodeV2,
  ifNode,
  ifNodeV2,
  manualTriggerNode,
  noOpNode,
} from "@draflow/nodes";
import type { ProjectId, WorkspaceId } from "@prood/domain";
import {
  evaluateRuleConditionsWithDraflow,
  parseRule,
  type RuleDefinition,
} from "./automation.js";

export { evaluateRuleConditionsWithDraflow };

/**
 * Read-only representation of Draflow `draflow/v1` workflow JSON
 * accepted by Draflow's `parseWorkflow` and Phase 9–10 publication APIs
 * (ADR-0006 §3).
 */
export interface DraflowPortRef {
  readonly node: string;
  readonly port: string;
  readonly index: number;
}

export interface DraflowConnection {
  readonly id: string;
  readonly from: DraflowPortRef;
  readonly to: DraflowPortRef;
}

export interface DraflowWorkflowNode {
  readonly id: string;
  readonly type: string;
  readonly typeVersion: number;
  readonly implementationId?: string;
  readonly name: string;
  readonly position: { readonly x: number; readonly y: number };
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly credentials?: Readonly<Record<string, string>>;
}

export interface DraflowWorkflowDocument {
  readonly schema: "draflow/v1";
  readonly id: string;
  readonly name: string;
  readonly nodes: readonly DraflowWorkflowNode[];
  readonly connections: readonly DraflowConnection[];
  readonly settings: Readonly<Record<string, unknown>>;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export interface CompileRuleWorkflowInput {
  readonly workspaceId: WorkspaceId;
  readonly projectId: ProjectId;
  readonly ruleId: string;
  readonly definition: RuleDefinition;
}

export interface WorkflowConstraintIssue {
  readonly code:
    | "INVALID_SCHEMA"
    | "INVALID_WORKFLOW_ID"
    | "GRAPH_TOO_LARGE"
    | "TOO_MANY_NODES"
    | "DISALLOWED_NODE_TYPE"
    | "DUPLICATE_NODE_ID"
    | "INVALID_CONNECTION"
    | "STRICT_REQUIRED"
    | "DRAFLOW_VALIDATION"
    | "EXPRESSION_INJECTION"
    | "INVALID_HTTP_NODE";
  readonly message: string;
  readonly nodeId?: string;
  readonly draflowCode?: string;
  readonly path?: string;
  readonly connectionId?: string;
}

export interface WorkflowConstraintCheckResult {
  readonly valid: boolean;
  readonly issues: readonly WorkflowConstraintIssue[];
  readonly httpEffectNodeIds: readonly string[];
}

const publicationNodes = [manualTriggerNode, ifNode, ifNodeV2, noOpNode, httpRequestNodeV2];
const registry = new NodeRegistry().registerAll(publicationNodes);
export const ALLOWED_PROOD_DRAFLOW_NODE_TYPES: ReadonlySet<string> = new Set(
  publicationNodes.map((node) => node.type),
);

export const MAX_PROOD_WORKFLOW_NODES = 16;
export const MAX_PROOD_WORKFLOW_JSON_BYTES = 65_536;

const ALLOWED_HTTP_METHODS: ReadonlySet<string> = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
]);

const RULE_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;
const CREDENTIAL_REF_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

/**
 * Computes the deterministic Draflow workflow identifier for a Prood project rule.
 */
export function buildProodDraflowWorkflowId(
  projectId: ProjectId,
  ruleId: string,
): string {
  if (!RULE_ID_PATTERN.test(ruleId)) {
    throw new Error(`Invalid automation rule id: ${ruleId}`);
  }
  return `prood:${projectId}:${ruleId}`;
}

function utf8ByteLength(text: string): number {
  return new TextEncoder().encode(text).byteLength;
}

function containsExpressionValue(value: unknown, depth = 0): boolean {
  if (depth > 8) return true;
  if (typeof value === "string") {
    return value.startsWith("=");
  }
  if (Array.isArray(value)) {
    return value.some((item) => containsExpressionValue(item, depth + 1));
  }
  if (value && typeof value === "object") {
    return Object.values(value).some((entry) =>
      containsExpressionValue(entry, depth + 1),
    );
  }
  return false;
}

function isSafeHttpUrl(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || trimmed.startsWith("=")) return false;
  try {
    const parsed = new URL(trimmed);
    return (
      (parsed.protocol === "http:" || parsed.protocol === "https:") &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

/**
 * Compiles a validated Prood `RuleDefinition` into a deterministic Draflow `draflow/v1`
 * workflow graph suitable for Phase 9 (`comparePublication`) and Phase 10
 * (`checkHttpGrants` / `releaseWithHttpGrants`).
 */
export function compileRuleToDraflowWorkflow(
  input: CompileRuleWorkflowInput,
): DraflowWorkflowDocument {
  const validated = parseRule(input.definition);
  if (!validated) {
    throw new Error("Invalid Prood automation rule definition");
  }
  const workflowId = buildProodDraflowWorkflowId(input.projectId, input.ruleId);

  const nodes: DraflowWorkflowNode[] = [
    {
      id: "trigger",
      type: "draflow.manualTrigger",
      typeVersion: 1,
      name: `Prood trigger (${validated.when})`,
      position: { x: 0, y: 0 },
      parameters: {},
    },
    {
      id: "business_action",
      type: "draflow.noOp",
      typeVersion: 1,
      name:
        validated.action.field === "customField"
          ? `Prood action (customField:${validated.action.fieldId})`
          : `Prood action (${validated.action.field})`,
      position: { x: 240, y: 0 },
      parameters: {},
    },
  ];

  const connections: DraflowConnection[] = [
    {
      id: "conn_trigger_business_action",
      from: { node: "trigger", port: "main", index: 0 },
      to: { node: "business_action", port: "main", index: 0 },
    },
  ];

  if (validated.httpRequest) {
    const { method, url, credentialRef } = validated.httpRequest;
    const httpNode: DraflowWorkflowNode = {
      id: "http_effect",
      type: "draflow.httpRequest",
      typeVersion: 2,
      name: `Prood HTTP (${method})`,
      position: { x: 480, y: 0 },
      parameters: {
        method,
        url,
        authentication: credentialRef ? "credential" : "none",
      },
      ...(credentialRef ? { credentials: { httpAuth: credentialRef } } : {}),
    };
    nodes.push(httpNode);
    connections.push({
      id: "conn_business_action_http_effect",
      from: { node: "business_action", port: "main", index: 0 },
      to: { node: "http_effect", port: "main", index: 0 },
    });
  }

  const document: DraflowWorkflowDocument = {
    schema: "draflow/v1",
    id: workflowId,
    name: `Prood Rule ${input.ruleId}`,
    nodes: nodes.map((node) => ({
      ...node,
      implementationId: registry.require(node.type, node.typeVersion).determinism!.implementationId,
    })),
    connections,
    settings: { determinism: "strict" },
    meta: {
      proodWorkspaceId: input.workspaceId,
      proodProjectId: input.projectId,
      proodRuleId: input.ruleId,
      ...(validated.displayName !== undefined ? { displayName: validated.displayName } : {}),
      when: validated.when,
      ...(validated.from !== undefined ? { from: validated.from } : {}),
      ...(validated.to !== undefined ? { to: validated.to } : {}),
      ...(validated.triggerFieldId !== undefined
        ? { triggerFieldId: validated.triggerFieldId }
        : {}),
      ...(validated.triggerChangeKind !== undefined
        ? { triggerChangeKind: validated.triggerChangeKind }
        : {}),
      ...(validated.dueTriggerKind !== undefined
        ? { dueTriggerKind: validated.dueTriggerKind }
        : {}),
      ...(validated.conditions !== undefined
        ? { conditions: validated.conditions }
        : {}),
      ifUnassigned: validated.ifUnassigned === true,
      apply: validated.apply === true,
      reversible: validated.reversible === true,
      actionField: validated.action.field,
      ...(validated.action.field === "customField"
        ? { actionFieldId: validated.action.fieldId }
        : {}),
      actionValue: validated.action.value,
      extraActionCount: validated.extraActions?.length ?? 0,
      extraActionTypes: (validated.extraActions ?? []).map((a) => a.type),
      extraActions: validated.extraActions ?? [],
    },
  };

  const check = inspectDraflowWorkflowConstraints(document);
  if (!check.valid) {
    throw new Error(
      `Compiled Draflow workflow failed constraint check: ${check.issues
        .map((issue) => `${issue.code}:${issue.message}`)
        .join("; ")}`,
    );
  }
  return document;
}

/**
 * Validates that a Draflow `draflow/v1` workflow graph satisfies Prood's closed
 * node vocabulary, size limits, expression-injection guards, and HTTP v2
 * credential binding constraints (ADR-0006 §3).
 */
export function inspectDraflowWorkflowConstraints(
  workflow: DraflowWorkflowDocument,
): WorkflowConstraintCheckResult {
  const issues: WorkflowConstraintIssue[] = [];
  const httpEffectNodeIds: string[] = [];

  if (!workflow || typeof workflow !== "object" || workflow.schema !== "draflow/v1") {
    return {
      valid: false,
      issues: [
        {
          code: "INVALID_SCHEMA",
          message: "Workflow schema must be draflow/v1",
        },
      ],
      httpEffectNodeIds: [],
    };
  }

  if (
    typeof workflow.id !== "string" ||
    workflow.id.length === 0 ||
    workflow.id.length > 256 ||
    !/^[A-Za-z0-9._:-]+$/.test(workflow.id)
  ) {
    issues.push({
      code: "INVALID_WORKFLOW_ID",
      message: "Workflow id must be 1..256 safe ASCII characters",
    });
  }

  const serialized = JSON.stringify(workflow);
  if (utf8ByteLength(serialized) > MAX_PROOD_WORKFLOW_JSON_BYTES) {
    issues.push({
      code: "GRAPH_TOO_LARGE",
      message: `Workflow JSON exceeds ${MAX_PROOD_WORKFLOW_JSON_BYTES} bytes`,
    });
  }

  if (!Array.isArray(workflow.nodes) || workflow.nodes.length === 0) {
    issues.push({
      code: "INVALID_SCHEMA",
      message: "Workflow must contain at least one node",
    });
  } else if (workflow.nodes.length > MAX_PROOD_WORKFLOW_NODES) {
    issues.push({
      code: "TOO_MANY_NODES",
      message: `Workflow node count exceeds limit (${MAX_PROOD_WORKFLOW_NODES})`,
    });
  }

  const nodeIds = new Set<string>();
  for (const node of workflow.nodes ?? []) {
    if (!node || typeof node.id !== "string" || !node.id) {
      issues.push({
        code: "INVALID_SCHEMA",
        message: "Every workflow node must have a non-empty id",
      });
      continue;
    }
    if (nodeIds.has(node.id)) {
      issues.push({
        code: "DUPLICATE_NODE_ID",
        nodeId: node.id,
        message: `Duplicate node id: ${node.id}`,
      });
    }
    nodeIds.add(node.id);

    if (!ALLOWED_PROOD_DRAFLOW_NODE_TYPES.has(node.type)) {
      issues.push({
        code: "DISALLOWED_NODE_TYPE",
        nodeId: node.id,
        message: `Disallowed node type: ${node.type}`,
      });
    }

    if (containsExpressionValue(node.parameters)) {
      issues.push({
        code: "EXPRESSION_INJECTION",
        nodeId: node.id,
        message: `Dynamic expression parameter is forbidden in node ${node.id}`,
      });
    }

    if (node.type === "draflow.httpRequest") {
      httpEffectNodeIds.push(node.id);
      const method = node.parameters?.method;
      const url = node.parameters?.url;
      const auth = node.parameters?.authentication ?? "none";
      const credRef = node.credentials?.httpAuth;
      const extraCredKeys = Object.keys(node.credentials ?? {}).filter(
        (key) => key !== "httpAuth",
      );

      if (
        node.typeVersion !== 2 ||
        typeof method !== "string" ||
        !ALLOWED_HTTP_METHODS.has(method.toUpperCase()) ||
        !isSafeHttpUrl(url) ||
        (auth !== "none" && auth !== "credential") ||
        extraCredKeys.length > 0 ||
        (auth === "credential" &&
          (typeof credRef !== "string" || !CREDENTIAL_REF_PATTERN.test(credRef))) ||
        (auth === "none" && credRef !== undefined)
      ) {
        issues.push({
          code: "INVALID_HTTP_NODE",
          nodeId: node.id,
          message: `HTTP node ${node.id} violates Draflow v2 HTTP/credential binding rules`,
        });
      }
    }
  }

  for (const conn of workflow.connections ?? []) {
    if (
      !conn ||
      typeof conn.id !== "string" ||
      !conn.id ||
      !conn.from ||
      !conn.to ||
      !nodeIds.has(conn.from.node) ||
      !nodeIds.has(conn.to.node)
    ) {
      issues.push({
        code: "INVALID_CONNECTION",
        message: `Connection ${conn?.id ?? "<unknown>"} references missing node`,
      });
    }
  }

  // Only compiler-produced automation graphs go through this gate. Approval
  // workflows consume external answers and are published by the trusted host.
  if (workflow.settings?.determinism !== "strict") {
    issues.push({ code: "STRICT_REQUIRED", message: "Strict determinism is required" });
  }
  if (issues.length === 0) {
    try {
      // validateWorkflow includes inspectDeterminism in strict mode.
      const graph = parseWorkflow(workflow);
      for (const node of graph.nodes) {
        if (!node.implementationId) {
          issues.push({
            code: "STRICT_REQUIRED",
            nodeId: node.id,
            message: "A pinned node implementation is required",
          });
        }
      }
      for (const issue of validateWorkflow(graph, registry).issues) {
        if (issue.severity !== "error") continue;
        issues.push({
          code: "DRAFLOW_VALIDATION",
          draflowCode: issue.code,
          message: issue.message,
          ...(issue.path && { path: issue.path }),
          ...(issue.nodeId && { nodeId: issue.nodeId }),
          ...(issue.connectionId && { connectionId: issue.connectionId }),
        });
      }
    } catch {
      issues.push({ code: "INVALID_SCHEMA", message: "Invalid Draflow workflow document" });
    }
  }
  return {
    valid: issues.length === 0,
    issues,
    httpEffectNodeIds,
  };
}
