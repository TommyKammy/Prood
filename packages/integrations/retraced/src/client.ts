import type { OutboxEventRecord } from "@prood/application";
import {
  isAuditGroupAuthorized,
  normalizeAuditGroupPrefix,
  type AuditGroupScope,
} from "./authorization.js";
import { RetracedDispatchError } from "./errors.js";
import {
  mapOutboxEventToRetraced,
  type RetracedAuditGroup,
  type RetracedCreateEventInput,
} from "./mapping.js";

export type RetracedFetch = (
  url: string,
  init: RequestInit,
) => Promise<Response>;

export interface RetracedClientOptions {
  /** Base URL of the Retraced deployment, for example `http://127.0.0.1:3000`. */
  baseUrl: string;
  /** Retraced project id used by the publisher APIs. */
  projectId: string;
  /** Publisher API token sent as `Authorization: token=<token>`. */
  apiToken: string;
  /** Per-request timeout. Defaults to 10 seconds. */
  timeoutMs?: number;
  /** Injectable fetch implementation for tests or custom transports. */
  fetch?: RetracedFetch;
}

export interface RetracedViewerTokenInput {
  groupId: string;
  actorId: string;
  isAdmin?: boolean;
  targetId?: string;
  viewLogAction?: string | boolean;
}

export interface RetracedViewerSession {
  projectId: string;
  token: string;
}

export interface RetracedSearchInput {
  query?: string;
  first?: number;
  last?: number;
  after?: string;
  before?: string;
}

export interface RetracedViewerSearchInput extends RetracedSearchInput {
  sessionToken: string;
  skipViewLogEvent?: boolean;
}

export interface RetracedQueryAuthorizedEventsInput
  extends AuditGroupScope {
  query?: string;
  limit?: number;
  order?: "asc" | "desc";
  /**
   * Continuation cursor returned by a previous `queryAuthorizedEvents` call
   * (`nextCursor`), allowing capped scans to resume without rescanning already
   * inspected upstream pages (even when the previous batch filtered out every
   * row as belonging to other tenants).
   */
  cursor?: string;
  maxPages?: number;
  deduplicateByExternalId?: boolean;
}

export interface RetracedAuditField {
  key: string;
  value: string;
}

export interface RetracedEventActor {
  id: string | null;
  name: string | null;
  fields: RetracedAuditField[];
}

export interface RetracedEventTarget {
  id: string | null;
  name: string | null;
  type: string | null;
}

export interface RetracedEventNode {
  id: string;
  action: string;
  crud: string;
  created: string | null;
  received: string | null;
  canonical_time: string | null;
  external_id: string | null;
  is_failure: boolean | null;
  is_anonymous: boolean | null;
  group: RetracedAuditGroup | null;
  actor: RetracedEventActor | null;
  target: RetracedEventTarget | null;
  fields: RetracedAuditField[];
}

export interface RetracedEventEdge {
  cursor: string | null;
  node: RetracedEventNode;
}

export interface RetracedPageInfo {
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface RetracedSearchResult {
  totalCount: number;
  pageInfo: RetracedPageInfo;
  edges: RetracedEventEdge[];
}

export interface RetracedAuthorizedSearchResult extends RetracedSearchResult {
  /**
   * Opaque upstream cursor to pass back as `cursor` to resume scanning when
   * more pages remain (including when a capped scan returned zero authorized
   * edges). `null` when the scan reached the end of the upstream result set.
   */
  nextCursor: string | null;
}

export interface RetracedClient {
  ingestEvent(
    event: RetracedCreateEventInput,
  ): Promise<{ id: string; hash: string }>;
  createOutboxDispatcher(): (event: OutboxEventRecord) => Promise<void>;
  createViewerToken(input: RetracedViewerTokenInput): Promise<{ token: string }>;
  exchangeViewerSession(
    viewerToken: string,
  ): Promise<RetracedViewerSession>;
  searchViewerEvents(
    input: RetracedViewerSearchInput,
  ): Promise<RetracedSearchResult>;
  revokeViewerSessions(input: {
    groupId: string;
    actorId: string;
  }): Promise<void>;
  searchPublisherEvents(
    input: RetracedSearchInput,
  ): Promise<RetracedSearchResult>;
  queryAuthorizedEvents(
    input: RetracedQueryAuthorizedEventsInput,
  ): Promise<RetracedAuthorizedSearchResult>;
}

const DEFAULT_TIMEOUT_MS = 10_000;
const MAX_BODY_SUMMARY_LENGTH = 500;
const AUTHORIZED_CURSOR_PREFIX = "p1:";
const VIEWER_CURSOR_PREFIX = "v1:";
// Keep continuation cursors bounded so a long filtered scan cannot produce a
// URL that exceeds common HTTP header limits. Dedupe within the recent window
// (including adjacent duplicates) is preserved.
const MAX_CURSOR_SEEN_EXTERNAL_IDS = 256;

function cursorSeenExternalIds(
  seenExternalIds: ReadonlySet<string>,
): string[] {
  const values = [...seenExternalIds];
  return values.length > MAX_CURSOR_SEEN_EXTERNAL_IDS
    ? values.slice(values.length - MAX_CURSOR_SEEN_EXTERNAL_IDS)
    : values;
}

interface DecodedAuthorizedCursor {
  upstreamCursor: string;
  seenExternalIds: string[];
}

function toBase64Url(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary)
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
}

function fromBase64Url(encoded: string): string {
  const normalized = encoded.replace(/-/g, "+").replace(/_/g, "/");
  const padding = (4 - (normalized.length % 4)) % 4;
  const binary = atob(`${normalized}${"=".repeat(padding)}`);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return new TextDecoder().decode(bytes);
}

function encodeAuthorizedCursor(
  upstreamCursor: string,
  seenExternalIds: ReadonlySet<string>,
  deduplicate: boolean,
): string {
  const payload =
    deduplicate && seenExternalIds.size > 0
      ? { c: upstreamCursor, s: cursorSeenExternalIds(seenExternalIds) }
      : { c: upstreamCursor };
  return `${AUTHORIZED_CURSOR_PREFIX}${toBase64Url(JSON.stringify(payload))}`;
}

/**
 * Viewer continuation cursor used by the audit adapter. It carries both the
 * Retraced `before` cursor and the external ids already emitted, so dedupe
 * survives page boundaries where Retraced repeats an event.
 */
export function encodeViewerCursor(
  upstreamCursor: string,
  seenExternalIds: ReadonlySet<string>,
): string {
  const payload =
    seenExternalIds.size > 0
      ? { c: upstreamCursor, s: cursorSeenExternalIds(seenExternalIds) }
      : { c: upstreamCursor };
  return `${VIEWER_CURSOR_PREFIX}${toBase64Url(JSON.stringify(payload))}`;
}

function decodeCursor(
  prefix: string,
  raw: string,
  label: string,
): DecodedAuthorizedCursor {
  if (!raw.startsWith(prefix)) {
    return { upstreamCursor: raw, seenExternalIds: [] };
  }
  const encoded = raw.slice(prefix.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(fromBase64Url(encoded)) as unknown;
  } catch (error) {
    throw new RangeError(`Invalid Retraced ${label} continuation cursor`, {
      cause: error,
    });
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new RangeError(`Invalid Retraced ${label} continuation cursor`);
  }
  const record = parsed as Record<string, unknown>;
  const upstreamCursor =
    typeof record.c === "string" && record.c.trim() ? record.c.trim() : null;
  if (!upstreamCursor) {
    throw new RangeError(`Invalid Retraced ${label} continuation cursor`);
  }
  const seenExternalIds: string[] = [];
  if (record.s !== undefined) {
    if (!Array.isArray(record.s)) {
      throw new RangeError(`Invalid Retraced ${label} continuation cursor`);
    }
    for (const entry of record.s) {
      if (typeof entry !== "string" || !entry.trim()) {
        throw new RangeError(`Invalid Retraced ${label} continuation cursor`);
      }
      seenExternalIds.push(entry.trim());
    }
  }
  return { upstreamCursor, seenExternalIds };
}

function decodeAuthorizedCursor(raw: string): DecodedAuthorizedCursor {
  return decodeCursor(AUTHORIZED_CURSOR_PREFIX, raw, "authorized");
}

export function decodeViewerCursor(raw: string): DecodedAuthorizedCursor {
  return decodeCursor(VIEWER_CURSOR_PREFIX, raw, "viewer");
}

export const RETRACED_SEARCH_QUERY = `query ProodSearch($query: String, $first: Int, $last: Int, $after: String, $before: String) {
  search(query: $query, first: $first, last: $last, after: $after, before: $before) {
    totalCount
    pageInfo {
      hasNextPage
      hasPreviousPage
    }
    edges {
      cursor
      node {
        id
        action
        crud
        created
        received
        canonical_time
        external_id
        is_failure
        is_anonymous
        group {
          id
          name
        }
        actor {
          id
          name
          fields {
            key
            value
          }
        }
        target {
          id
          name
          type
        }
        fields {
          key
          value
        }
      }
    }
  }
}`;

function nonEmpty(value: string | undefined | null): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function requireNonEmpty(value: string, label: string): string {
  const trimmed = nonEmpty(value);
  if (!trimmed) {
    throw new Error(`${label} must not be empty`);
  }
  return trimmed;
}

function readRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  return null;
}

function asBoolean(value: unknown): boolean | null {
  return typeof value === "boolean" ? value : null;
}

function isRetryableStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function summarizeBody(text: string): string {
  const trimmed = text.trim();
  if (!trimmed) {
    return "(empty response)";
  }
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>;
      for (const key of ["error", "message", "detail", "code"]) {
        const value = record[key];
        if (typeof value === "string" && value.trim()) {
          return value.trim().slice(0, MAX_BODY_SUMMARY_LENGTH);
        }
      }
    }
  } catch {
    // Fall through to the raw response below.
  }
  return trimmed.length > MAX_BODY_SUMMARY_LENGTH
    ? `${trimmed.slice(0, MAX_BODY_SUMMARY_LENGTH)}...`
    : trimmed;
}

function normalizeGroup(value: unknown): RetracedAuditGroup | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  const id = asString(record.id);
  if (id === null) {
    return null;
  }
  return { id, name: asString(record.name) ?? id };
}

function normalizeFields(value: unknown): RetracedAuditField[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const fields: RetracedAuditField[] = [];
  for (const entry of value) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const record = entry as Record<string, unknown>;
    const key = asString(record.key);
    const fieldValue = asString(record.value);
    if (key !== null && fieldValue !== null) {
      fields.push({ key, value: fieldValue });
    }
  }
  return fields;
}

function normalizeActor(value: unknown): RetracedEventActor | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  return {
    id: asString(record.id),
    name: asString(record.name),
    fields: normalizeFields(record.fields),
  };
}

function normalizeTarget(value: unknown): RetracedEventTarget | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  return {
    id: asString(record.id),
    name: asString(record.name),
    type: asString(record.type),
  };
}

function normalizeNode(value: unknown): RetracedEventNode {
  const record = readRecord(value);
  return {
    id: asString(record.id) ?? "",
    action: asString(record.action) ?? "",
    crud: asString(record.crud) ?? "",
    created: asString(record.created),
    received: asString(record.received),
    canonical_time: asString(record.canonical_time),
    external_id: asString(record.external_id),
    is_failure: asBoolean(record.is_failure),
    is_anonymous: asBoolean(record.is_anonymous),
    group: normalizeGroup(record.group),
    actor: normalizeActor(record.actor),
    target: normalizeTarget(record.target),
    fields: normalizeFields(record.fields),
  };
}

function normalizeSearchResult(search: unknown): RetracedSearchResult {
  const record = readRecord(search);
  const rawEdges = Array.isArray(record.edges) ? record.edges : [];
  const edges: RetracedEventEdge[] = [];
  for (const entry of rawEdges) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      continue;
    }
    const edge = entry as Record<string, unknown>;
    edges.push({
      cursor: asString(edge.cursor),
      node: normalizeNode(edge.node),
    });
  }

  const pageInfo = readRecord(record.pageInfo);
  const totalCount =
    typeof record.totalCount === "number" && Number.isFinite(record.totalCount)
      ? record.totalCount
      : edges.length;

  return {
    totalCount,
    pageInfo: {
      hasNextPage: asBoolean(pageInfo.hasNextPage) ?? false,
      hasPreviousPage: asBoolean(pageInfo.hasPreviousPage) ?? false,
    },
    edges,
  };
}

function normalizeSearchVariables(
  input: RetracedSearchInput,
): Record<string, string | number> {
  const variables: Record<string, string | number> = {};
  for (const key of ["query", "after", "before"] as const) {
    const value = nonEmpty(input[key]);
    if (value !== null) {
      variables[key] = value;
    }
  }
  for (const key of ["first", "last"] as const) {
    const value = input[key];
    if (value !== undefined) {
      if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError(`${key} must be a positive integer`);
      }
      variables[key] = value;
    }
  }
  return variables;
}

function emptySearchResult(): RetracedSearchResult {
  return {
    totalCount: 0,
    pageInfo: { hasNextPage: false, hasPreviousPage: false },
    edges: [],
  };
}

function buildQueryString(
  params: ReadonlyArray<readonly [string, string | undefined]>,
): string {
  const search = new URLSearchParams();
  for (const [key, value] of params) {
    if (value !== undefined) {
      search.set(key, value);
    }
  }
  const encoded = search.toString();
  return encoded ? `?${encoded}` : "";
}

interface RequestResult {
  status: number;
  text: string;
  json: unknown;
}

export function createRetracedClient(
  options: RetracedClientOptions,
): RetracedClient {
  const baseUrl = requireNonEmpty(
    options.baseUrl,
    "Retraced baseUrl",
  ).replace(/\/+$/, "");
  const parsedBaseUrl = new URL(baseUrl);
  if (
    parsedBaseUrl.protocol !== "http:" &&
    parsedBaseUrl.protocol !== "https:"
  ) {
    throw new Error(`Retraced baseUrl must use http(s): ${options.baseUrl}`);
  }
  const projectId = requireNonEmpty(options.projectId, "Retraced projectId");
  const apiToken = requireNonEmpty(options.apiToken, "Retraced apiToken");
  const timeoutMs =
    options.timeoutMs === undefined
      ? DEFAULT_TIMEOUT_MS
      : Math.max(1, Math.trunc(options.timeoutMs));
  if (!Number.isFinite(timeoutMs)) {
    throw new RangeError(`Invalid Retraced timeoutMs: ${options.timeoutMs}`);
  }
  const fetchImpl = options.fetch ?? globalThis.fetch;
  if (typeof fetchImpl !== "function") {
    throw new Error("No fetch implementation is available for Retraced");
  }

  const projectBaseUrl = () =>
    `${baseUrl}/publisher/v1/project/${encodeURIComponent(projectId)}`;

  async function request(input: {
    method: "GET" | "POST" | "DELETE";
    url: string;
    headers?: Record<string, string>;
    body?: string;
    requireJson: boolean;
  }): Promise<RequestResult> {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeoutError = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(
          new RetracedDispatchError(
            `Retraced request timed out after ${timeoutMs}ms`,
            {
              retryable: true,
              bodySummary: `timeout after ${timeoutMs}ms`,
            },
          ),
        );
      }, timeoutMs);
      if (typeof timer === "object" && "unref" in timer) {
        timer.unref();
      }
    });

    let response: Response;
    let text: string;
    try {
      const requestPromise = (async () => {
        const res = await fetchImpl(input.url, {
          method: input.method,
          ...(input.headers ? { headers: input.headers } : {}),
          ...(input.body !== undefined ? { body: input.body } : {}),
          signal: controller.signal,
          redirect: "error",
        });
        // Keep the abort timer armed until the body has been fully read so a
        // stalled server cannot hold the worker or an HTTP request open.
        const bodyText = await res.text();
        return { res, bodyText };
      })();
      // Prevent late unhandled rejections if the timeout wins the race.
      void requestPromise.catch(() => undefined);

      const completed = await Promise.race([requestPromise, timeoutError]);
      response = completed.res;
      text = completed.bodyText;
    } catch (error) {
      if (error instanceof RetracedDispatchError) {
        throw error;
      }
      const aborted =
        controller.signal.aborted ||
        (error instanceof Error && error.name === "AbortError");
      const message = error instanceof Error ? error.message : String(error);
      throw new RetracedDispatchError(
        aborted
          ? `Retraced request timed out after ${timeoutMs}ms`
          : `Retraced request failed: ${message}`,
        {
          retryable: true,
          bodySummary: aborted
            ? `timeout after ${timeoutMs}ms`
            : summarizeBody(message),
          cause: error,
        },
      );
    } finally {
      if (timer !== undefined) {
        clearTimeout(timer);
      }
    }

    if (!response.ok) {
      const bodySummary = summarizeBody(text);
      throw new RetracedDispatchError(
        `Retraced request rejected (${response.status}): ${bodySummary}`,
        {
          retryable: isRetryableStatus(response.status),
          statusCode: response.status,
          bodySummary,
        },
      );
    }

    let json: unknown = undefined;
    if (input.requireJson) {
      if (!text.trim()) {
        throw new RetracedDispatchError(
          "Retraced returned an empty JSON response",
          {
            retryable: true,
            statusCode: response.status,
            bodySummary: "(empty response)",
          },
        );
      }
      try {
        json = JSON.parse(text) as unknown;
      } catch (error) {
        throw new RetracedDispatchError(
          "Retraced returned malformed JSON",
          {
            retryable: true,
            statusCode: response.status,
            bodySummary: summarizeBody(text),
            cause: error,
          },
        );
      }
    }

    return { status: response.status, text, json };
  }

  async function requestJson(input: {
    method: "GET" | "POST";
    url: string;
    headers?: Record<string, string>;
    body?: string;
  }): Promise<RequestResult> {
    return request({ ...input, requireJson: true });
  }

  async function ingestEvent(
    event: RetracedCreateEventInput,
  ): Promise<{ id: string; hash: string }> {
    const result = await requestJson({
      method: "POST",
      url: `${projectBaseUrl()}/event`,
      headers: {
        Authorization: `token=${apiToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(event),
    });
    const record = readRecord(result.json);
    const nested = readRecord(record.event);
    const id =
      nonEmpty(asString(record.id)) ?? nonEmpty(asString(nested.id));
    const hash =
      nonEmpty(asString(record.hash)) ?? nonEmpty(asString(nested.hash));
    if (!id || !hash) {
      throw new RetracedDispatchError(
        "Retraced accepted the event without returning id/hash",
        {
          retryable: true,
          statusCode: result.status,
          bodySummary: summarizeBody(result.text),
        },
      );
    }
    return { id, hash };
  }

  function createOutboxDispatcher(): (
    event: OutboxEventRecord,
  ) => Promise<void> {
    return async (event) => {
      await ingestEvent(mapOutboxEventToRetraced(event));
    };
  }

  async function createViewerToken(
    input: RetracedViewerTokenInput,
  ): Promise<{ token: string }> {
    const url = `${projectBaseUrl()}/viewertoken${buildQueryString([
      ["group_id", requireNonEmpty(input.groupId, "Retraced groupId")],
      ["actor_id", requireNonEmpty(input.actorId, "Retraced actorId")],
      ["is_admin", String(input.isAdmin === true)],
      ["target_id", nonEmpty(input.targetId) ?? undefined],
      [
        "view_log_action",
        input.viewLogAction === undefined
          ? undefined
          : String(input.viewLogAction),
      ],
    ])}`;
    const result = await requestJson({
      method: "GET",
      url,
      headers: { Authorization: `token=${apiToken}` },
    });
    const token = nonEmpty(asString(readRecord(result.json).token));
    if (!token) {
      throw new RetracedDispatchError(
        "Retraced viewer token response did not include a token",
        {
          retryable: true,
          statusCode: result.status,
          bodySummary: summarizeBody(result.text),
        },
      );
    }
    return { token };
  }

  async function exchangeViewerSession(
    viewerToken: string,
  ): Promise<RetracedViewerSession> {
    const normalizedToken = requireNonEmpty(
      viewerToken,
      "Retraced viewerToken",
    );
    const result = await requestJson({
      method: "POST",
      url: `${baseUrl}/viewer/v1/viewersession`,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ token: normalizedToken }),
    });
    const record = readRecord(result.json);
    const token = nonEmpty(asString(record.token));
    const responseProjectId =
      nonEmpty(asString(record.projectId)) ??
      nonEmpty(asString(record.project_id));
    if (!token || !responseProjectId) {
      throw new RetracedDispatchError(
        "Retraced viewer session response did not include project_id/token",
        {
          retryable: true,
          statusCode: result.status,
          bodySummary: summarizeBody(result.text),
        },
      );
    }
    return { projectId: responseProjectId, token };
  }

  async function runGraphqlSearch(
    url: string,
    authorization: string,
    variables: Record<string, string | number>,
  ): Promise<RetracedSearchResult> {
    const result = await requestJson({
      method: "POST",
      url,
      headers: {
        Authorization: authorization,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        query: RETRACED_SEARCH_QUERY,
        variables,
      }),
    });
    const record = readRecord(result.json);
    const errors = Array.isArray(record.errors) ? record.errors : [];
    if (errors.length > 0) {
      const errorText = errors
        .map((entry) => {
          const errorRecord = readRecord(entry);
          return asString(errorRecord.message) ?? JSON.stringify(entry);
        })
        .join("; ");
      throw new RetracedDispatchError(
        `Retraced GraphQL search failed: ${errorText}`,
        {
          retryable: false,
          statusCode: result.status,
          bodySummary: summarizeBody(errorText),
        },
      );
    }
    const data = readRecord(record.data);
    if (!data.search) {
      throw new RetracedDispatchError(
        "Retraced GraphQL response did not include data.search",
        {
          retryable: true,
          statusCode: result.status,
          bodySummary: summarizeBody(result.text),
        },
      );
    }
    return normalizeSearchResult(data.search);
  }

  async function searchViewerEvents(
    input: RetracedViewerSearchInput,
  ): Promise<RetracedSearchResult> {
    const sessionToken = requireNonEmpty(
      input.sessionToken,
      "Retraced sessionToken",
    );
    const skipQuery = input.skipViewLogEvent ? "?skipViewLogEvent=true" : "";
    try {
      return await runGraphqlSearch(
        `${baseUrl}/viewer/v1/graphql${skipQuery}`,
        sessionToken,
        normalizeSearchVariables(input),
      );
    } catch (error) {
      // Retraced v1.13.1 throws a plain `Error("Invalid token")` inside
      // `validateViewerDescriptorVoucher` when a viewer descriptor has been
      // revoked or passed its 5-minute TTL, which its router surfaces as
      // HTTP 500 `{ "status": 500, "error": "Invalid token", "type": "Error" }`.
      // Normalize that exact auth rejection to a non-retryable 401 so callers
      // never treat expired/revoked viewer sessions as transient 5xx outages.
      if (
        error instanceof RetracedDispatchError &&
        error.statusCode === 500 &&
        /^(invalid token|jwt expired|invalid signature|jwt malformed)$/i.test(
          error.bodySummary.trim(),
        )
      ) {
        throw new RetracedDispatchError(
          `Retraced viewer session unauthorized (401): ${error.bodySummary}`,
          {
            retryable: false,
            statusCode: 401,
            bodySummary: error.bodySummary,
            cause: error,
          },
        );
      }
      throw error;
    }
  }

  async function revokeViewerSessions(input: {
    groupId: string;
    actorId: string;
  }): Promise<void> {
    const groupId = requireNonEmpty(input.groupId, "Retraced groupId");
    const actorId = requireNonEmpty(input.actorId, "Retraced actorId");
    await request({
      method: "DELETE",
      url: `${baseUrl}/viewer/v1/project/${encodeURIComponent(
        projectId,
      )}/group/${encodeURIComponent(groupId)}/actor/${encodeURIComponent(
        actorId,
      )}/viewersessions`,
      headers: { Authorization: `token=${apiToken}` },
      requireJson: false,
    });
  }

  async function searchPublisherEvents(
    input: RetracedSearchInput,
  ): Promise<RetracedSearchResult> {
    return runGraphqlSearch(
      `${projectBaseUrl()}/graphql`,
      `token=${apiToken}`,
      normalizeSearchVariables(input),
    );
  }

  async function queryAuthorizedEvents(
    input: RetracedQueryAuthorizedEventsInput,
  ): Promise<RetracedAuthorizedSearchResult> {
    const scope: AuditGroupScope = {
      ...(input.allowedGroupIds
        ? { allowedGroupIds: input.allowedGroupIds }
        : {}),
      ...(input.allowedWorkspacePrefix
        ? { allowedWorkspacePrefix: input.allowedWorkspacePrefix }
        : {}),
    };
    const hasExplicitGroups = (input.allowedGroupIds ?? []).some(
      (groupId) => nonEmpty(groupId) !== null,
    );
    if (
      !hasExplicitGroups &&
      normalizeAuditGroupPrefix(input.allowedWorkspacePrefix) === null
    ) {
      return { ...emptySearchResult(), nextCursor: null };
    }

    const limit = input.limit;
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit <= 0)) {
      throw new RangeError("limit must be a positive integer");
    }
    const maxPages = input.maxPages ?? 20;
    if (!Number.isSafeInteger(maxPages) || maxPages <= 0) {
      throw new RangeError("maxPages must be a positive integer");
    }
    const order = input.order ?? "asc";
    const pageSize =
      limit !== undefined ? Math.min(200, Math.max(limit, 50)) : 100;

    const deduplicate = input.deduplicateByExternalId !== false;
    const rawInputCursor = nonEmpty(input.cursor);
    const decodedCursor =
      rawInputCursor !== null ? decodeAuthorizedCursor(rawInputCursor) : null;
    const seenExternalIds = new Set<string>(
      deduplicate && decodedCursor ? decodedCursor.seenExternalIds : [],
    );
    const edges: RetracedEventEdge[] = [];

    let cursor: string | undefined = decodedCursor?.upstreamCursor;
    let hasMoreUpstream = false;
    let hasPreviousPage = false;
    let nextUpstreamCursor: string | null = null;

    for (let page = 0; page < maxPages; page += 1) {
      const searchInput: RetracedSearchInput = {
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(order === "desc"
          ? { last: pageSize, ...(cursor ? { before: cursor } : {}) }
          : { first: pageSize, ...(cursor ? { after: cursor } : {}) }),
      };
      const result = await searchPublisherEvents(searchInput);
      hasPreviousPage = result.pageInfo.hasPreviousPage;

      let hitLimitWithRemainder = false;
      // Tracks the furthest edge already processed on this page (emitted,
      // unauthorized, or skipped duplicate) so mid-page cutoffs resume right
      // before the first unemitted authorized edge without rewinding over
      // already-consumed duplicates or unrelated tenant rows.
      let lastConsumedCursor: string | null = cursor ?? null;
      for (let i = 0; i < result.edges.length; i += 1) {
        const edge = result.edges[i]!;
        const edgeCursor = nonEmpty(edge.cursor);
        const groupId = edge.node.group?.id ?? null;
        if (!isAuditGroupAuthorized(groupId, scope)) {
          if (edgeCursor !== null) {
            lastConsumedCursor = edgeCursor;
          }
          continue;
        }
        const externalId = nonEmpty(edge.node.external_id);
        if (deduplicate && externalId !== null && seenExternalIds.has(externalId)) {
          if (edgeCursor !== null) {
            lastConsumedCursor = edgeCursor;
          }
          continue;
        }
        if (limit !== undefined && edges.length >= limit) {
          hitLimitWithRemainder = true;
          break;
        }
        if (deduplicate && externalId !== null) {
          seenExternalIds.add(externalId);
        }
        edges.push(edge);
        if (edgeCursor !== null) {
          lastConsumedCursor = edgeCursor;
        }
      }

      const upstreamHasMore =
        order === "desc"
          ? result.pageInfo.hasPreviousPage
          : result.pageInfo.hasNextPage;

      const lastCursor =
        result.edges.length > 0
          ? nonEmpty(result.edges[result.edges.length - 1]!.cursor)
          : null;

      if (hitLimitWithRemainder) {
        const resumeCursor = lastConsumedCursor ?? lastCursor;
        hasMoreUpstream = resumeCursor !== null;
        nextUpstreamCursor = resumeCursor;
        break;
      }

      if (
        !upstreamHasMore ||
        result.edges.length === 0 ||
        !lastCursor ||
        lastCursor === cursor
      ) {
        hasMoreUpstream = false;
        nextUpstreamCursor = null;
        break;
      }

      if (limit !== undefined && edges.length >= limit) {
        hasMoreUpstream = upstreamHasMore;
        nextUpstreamCursor = upstreamHasMore ? lastCursor : null;
        break;
      }

      cursor = lastCursor;
      hasMoreUpstream = upstreamHasMore;
      nextUpstreamCursor = upstreamHasMore ? lastCursor : null;
    }

    const nextCursor =
      hasMoreUpstream && nextUpstreamCursor !== null
        ? encodeAuthorizedCursor(
            nextUpstreamCursor,
            seenExternalIds,
            deduplicate,
          )
        : null;

    return {
      totalCount: edges.length,
      pageInfo: {
        hasNextPage: order === "asc" ? hasMoreUpstream : false,
        hasPreviousPage: order === "desc" ? hasMoreUpstream : hasPreviousPage,
      },
      edges,
      nextCursor,
    };
  }

  return {
    ingestEvent,
    createOutboxDispatcher,
    createViewerToken,
    exchangeViewerSession,
    searchViewerEvents,
    revokeViewerSessions,
    searchPublisherEvents,
    queryAuthorizedEvents,
  };
}
