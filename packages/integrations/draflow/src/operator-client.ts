import {
  collectBlockingGrantIssues,
  DraflowPublicationError,
  type DraflowHttpGrantIssue,
  type DraflowHttpGrantReport,
  type DraflowPublicationChange,
  type DraflowPublicationComparison,
  type DraflowPublicationPort,
  type DraflowReleaseResult,
  type DraflowTriggerEffects,
  type DraflowWorkflowDocument,
} from "@prood/application";
import type { WorkspaceId } from "@prood/domain";
import {
  buildDraflowOperatorConsoleUrl,
  normalizeDraflowOperatorUrl,
  resolveDraflowOperatorEnvConfig,
} from "./env.js";

export type DraflowOperatorFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface DraflowOperatorClientConfig {
  /** Base URL of Draflow's operator HTTP server (e.g. `http://127.0.0.1:8788`). */
  readonly baseUrl: string;
  /** Scoped Bearer token for `/operator/:organization/api` (publisher/admin role). */
  readonly serviceToken: string;
  /** Per-request timeout in milliseconds (default 10000). */
  readonly timeoutMs?: number;
  /** Injectable fetch for deterministic unit/contract tests. */
  readonly fetch?: DraflowOperatorFetch;
}

const DEFAULT_TIMEOUT_MS = 10_000;
export const MAX_OPERATOR_RESPONSE_BYTES = 512 * 1024;
const BEARER_TOKEN_PATTERN = /^[\x21-\x7e]{24,512}$/;

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  const contentLengthHeader = response.headers?.get?.("content-length");
  if (contentLengthHeader) {
    const parsedLength = Number(contentLengthHeader);
    if (Number.isFinite(parsedLength) && parsedLength > maxBytes) {
      try {
        await response.body?.cancel();
      } catch {
        // Ignore stream cancellation failures
      }
      throw new Error(
        `Draflow operator API response exceeded ${maxBytes} byte limit`,
      );
    }
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => undefined);
          throw new Error(
            `Draflow operator API response exceeded ${maxBytes} byte limit`,
          );
        }
        chunks.push(value);
      }
    } finally {
      reader.releaseLock();
    }
    const merged = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }
  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new Error(
      `Draflow operator API response exceeded ${maxBytes} byte limit`,
    );
  }
  return text;
}
const REVIEW_DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const REQUEST_ID_PATTERN = /^[a-zA-Z0-9_-]{12,80}$/;

function parseJsonSafe(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    return undefined;
  }
}

function asRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

/**
 * Creates a `DraflowPublicationPort` backed by Draflow's Operator HTTP API
 * (`/operator/:organization/api`, Phase 9–10 `preview` / `checkHttpGrants` /
 * `release` / `releaseWithHttpGrants`).
 */
export function createDraflowOperatorClient(
  config: DraflowOperatorClientConfig,
): DraflowPublicationPort {
  const normalizedBase = normalizeDraflowOperatorUrl(config.baseUrl);
  const serviceToken = config.serviceToken.trim();
  if (!BEARER_TOKEN_PATTERN.test(serviceToken)) {
    throw new Error(
      "Draflow operator serviceToken must be 24..512 printable ASCII characters",
    );
  }
  const timeoutMs = config.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error("Draflow operator timeoutMs must be a positive integer");
  }
  const fetchImpl: DraflowOperatorFetch = config.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("No fetch implementation available for Draflow operator client");
  }

  async function postOperatorApi(
    workspaceId: WorkspaceId,
    payload: Record<string, unknown>,
  ): Promise<{ status: number; data: unknown; rawText: string }> {
    const endpoint = new URL(
      `/operator/${encodeURIComponent(workspaceId)}/api`,
      normalizedBase.origin,
    ).href;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response: Response;
    let rawText: string;
    try {
      response = await fetchImpl(endpoint, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json",
          authorization: `Bearer ${serviceToken}`,
        },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: controller.signal,
      });
      rawText = await readBoundedResponseText(
        response,
        MAX_OPERATOR_RESPONSE_BYTES,
      );
    } catch (error) {
      throw new DraflowPublicationError(
        `Draflow operator API request failed: ${
          error instanceof Error ? error.message : String(error)
        }`,
        { kind: "unavailable", cause: error },
      );
    } finally {
      clearTimeout(timer);
    }
    return {
      status: response.status,
      data: parseJsonSafe(rawText),
      rawText,
    };
  }

  function mapErrorStatus(
    status: number,
    op: string,
    issues?: readonly DraflowHttpGrantIssue[],
  ): DraflowPublicationError {
    if (status === 422) {
      return new DraflowPublicationError(
        `Draflow rejected ${op} with HTTP 422 (HTTP credential grant drift)`,
        { kind: "http_grant_drift", status, issues },
      );
    }
    if (status === 409) {
      return new DraflowPublicationError(
        `Draflow rejected ${op} with HTTP 409 (revision/review conflict)`,
        { kind: "revision_conflict", status },
      );
    }
    if (status === 401) {
      return new DraflowPublicationError(
        `Draflow rejected ${op} with HTTP 401 (unauthorized)`,
        { kind: "unauthorized", status },
      );
    }
    if (status === 403) {
      return new DraflowPublicationError(
        `Draflow rejected ${op} with HTTP 403 (forbidden)`,
        { kind: "forbidden", status },
      );
    }
    if (status === 400) {
      return new DraflowPublicationError(
        `Draflow rejected ${op} with HTTP 400 (invalid workflow or command)`,
        { kind: "invalid_workflow", status },
      );
    }
    return new DraflowPublicationError(
      `Draflow operator API returned HTTP ${status} for ${op}`,
      { kind: "unavailable", status },
    );
  }

  async function inspectGrants(input: {
    workspaceId: WorkspaceId;
    workflow: DraflowWorkflowDocument;
    compareActive?: boolean;
  }): Promise<DraflowHttpGrantReport> {
    const compareActive = input.compareActive === true;
    const { status, data } = await postOperatorApi(input.workspaceId, {
      op: "checkHttpGrants",
      workflow: input.workflow,
      compareActive,
    });
    if (status < 200 || status >= 300) {
      throw mapErrorStatus(status, "checkHttpGrants");
    }
    const record = asRecord(data);
    if (!record) {
      throw new DraflowPublicationError(
        "Draflow checkHttpGrants returned invalid JSON payload",
        { kind: "unavailable", status },
      );
    }
    const triggers = Array.isArray(record.triggers)
      ? (record.triggers as readonly DraflowTriggerEffects[])
      : undefined;
    const changes = Array.isArray(record.changes)
      ? (record.changes as readonly DraflowPublicationChange[])
      : undefined;
    const issues = collectBlockingGrantIssues({ triggers, changes });
    return {
      workflowId:
        typeof record.workflowId === "string"
          ? record.workflowId
          : input.workflow.id,
      workflowName:
        typeof record.workflowName === "string"
          ? record.workflowName
          : input.workflow.name,
      activeRevision:
        typeof record.activeRevision === "number" || record.activeRevision === null
          ? record.activeRevision
          : undefined,
      ...(triggers ? { triggers } : {}),
      ...(changes ? { changes } : {}),
      blocked: issues.length > 0,
      issues,
    };
  }

  return {
    async previewPublication(input): Promise<DraflowPublicationComparison> {
      const compareActive = input.compareActive !== false;
      const { status, data } = await postOperatorApi(input.workspaceId, {
        op: "preview",
        workflow: input.workflow,
        compareActive,
      });
      if (status < 200 || status >= 300) {
        throw mapErrorStatus(status, "preview");
      }
      const record = asRecord(data);
      if (
        !record ||
        typeof record.workflowId !== "string" ||
        typeof record.workflowName !== "string" ||
        (compareActive &&
          (typeof record.review !== "string" ||
            !REVIEW_DIGEST_PATTERN.test(record.review)))
      ) {
        throw new DraflowPublicationError(
          "Draflow preview returned unexpected response payload",
          { kind: "unavailable", status },
        );
      }
      return {
        workflowId: record.workflowId,
        workflowName: record.workflowName,
        activeRevision:
          typeof record.activeRevision === "number" ? record.activeRevision : null,
        changes: Array.isArray(record.changes)
          ? (record.changes as readonly DraflowPublicationChange[])
          : [],
        review: typeof record.review === "string" ? record.review : "",
      };
    },

    checkHttpGrants: inspectGrants,

    async releaseWorkflow(input): Promise<DraflowReleaseResult> {
      if (!REVIEW_DIGEST_PATTERN.test(input.review)) {
        throw new DraflowPublicationError(
          "Draflow release requires a valid 64-hex review digest",
          { kind: "invalid_workflow", status: 400 },
        );
      }
      if (!REQUEST_ID_PATTERN.test(input.idempotencyKey)) {
        throw new DraflowPublicationError(
          "Draflow release requires a valid 12..80 character idempotency key",
          { kind: "invalid_workflow", status: 400 },
        );
      }
      const op = input.requireHttpGrants ? "releaseWithHttpGrants" : "release";
      const { status, data } = await postOperatorApi(input.workspaceId, {
        op,
        target: input.workflow.id,
        request: input.idempotencyKey,
        reason: "release",
        review: input.review,
        workflow: input.workflow,
      });

      if (status === 422) {
        let issues: readonly DraflowHttpGrantIssue[] = [];
        try {
          const report = await inspectGrants({
            workspaceId: input.workspaceId,
            workflow: input.workflow,
            compareActive: false,
          });
          issues = report.issues;
        } catch {
          // Best-effort diagnostics; never mask the authoritative 422 drift.
        }
        throw mapErrorStatus(422, op, issues);
      }

      if (status < 200 || status >= 300) {
        throw mapErrorStatus(status, op);
      }

      if (typeof data !== "number" || !Number.isSafeInteger(data) || data < 1) {
        throw new DraflowPublicationError(
          "Draflow release returned invalid revision number",
          { kind: "unavailable", status },
        );
      }

      return {
        workflowId: input.workflow.id,
        draflowRevision: data,
        review: input.review,
      };
    },

    buildOperatorConsoleUrl(options) {
      return buildDraflowOperatorConsoleUrl(normalizedBase.origin, options);
    },
  };
}

/**
 * Creates a `DraflowPublicationPort` from process environment variables when
 * `PROOD_DRAFLOW_OPERATOR_URL` and `PROOD_DRAFLOW_SERVICE_TOKEN` (or
 * `PROOD_DRAFLOW_OPERATOR_TOKEN`) are configured.
 */
export function createDraflowOperatorClientFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  fetchImpl?: DraflowOperatorFetch,
): DraflowPublicationPort | undefined {
  const cfg = resolveDraflowOperatorEnvConfig(env);
  if (!cfg) {
    return undefined;
  }
  return createDraflowOperatorClient({
    baseUrl: cfg.operatorBaseUrl,
    serviceToken: cfg.serviceToken,
    timeoutMs: cfg.timeoutMs,
    ...(fetchImpl ? { fetch: fetchImpl } : {}),
  });
}
