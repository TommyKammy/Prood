import { isValidEntityId } from "./id.js";
import { isValidIsoDate } from "./iso-date.js";
import { normalizeIdempotencyKey } from "./idempotency.js";
import type { BusinessApp } from "./business-app.js";
import type { TaskTriageState } from "./dev-flow.js";
import { isTaskCompleted } from "./task-filter.js";

export class TaskSourceConflict extends Error {
  constructor() {
    super("Task source ownership conflict");
  }
}

export interface TaskSourceKey {
  readonly appId: BusinessApp["id"];
  readonly recordType: string;
  readonly recordId: string;
  readonly purpose: string;
}

export interface TaskSource extends TaskSourceKey {
  readonly recordLabel: string | null;
  readonly url: string;
  readonly sourceState: "open" | "resolved" | "deleted";
}

export interface TaskSourceLink extends TaskSource {
  readonly appName: string;
  readonly appStatus: BusinessApp["status"];
}

const fields = new Set(["recordType", "recordId", "purpose", "recordLabel", "url"]);
const code = /^[a-z][a-z0-9_]{0,63}$/;
const identifier = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/;

export interface SourceUrlPolicy {
  readonly nodeEnv: string | undefined;
  readonly allowHttpLocalhost: boolean;
}

export function allowsLocalSourceHttp(policy?: SourceUrlPolicy): boolean {
  return policy?.nodeEnv === "development" && policy.allowHttpLocalhost === true;
}

// Configuration comes from the server, never from the source payload.
export function normalizeTaskSourceUrl(value: unknown, registeredOrigin: string,
  local?: SourceUrlPolicy): string | null {
  const url = sourceUrl(value);
  if (!url || url.origin !== registeredOrigin) return null;
  if (url.protocol === "http:" && !allowsLocalSourceHttp(local)) return null;
  return url.href;
}

function sourceUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 2048 || /[\p{Cc}\s\\]/u.test(value)
    || !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.href.length > 2048) return null;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost")) return null;
    return url;
  } catch {
    return null;
  }
}

function invalid(field: string) {
  return { ok: false, code: "INVALID_FIELD", field } as const;
}

// Structural checks only. The registered origin is checked again inside the write transaction.
function validateSourceFields(input: unknown):
  | { ok: false; code: "UNKNOWN_FIELD" | "INVALID_FIELD"; field: string }
  | { ok: true; value: Omit<TaskSource, "appId" | "sourceState"> } {
  if (!input || typeof input !== "object" || Array.isArray(input)) return invalid("source");
  const extra = Object.keys(input).find(key => !fields.has(key));
  if (extra !== undefined) return { ok: false, code: "UNKNOWN_FIELD", field: "source." + extra };
  const { recordType, recordId, purpose, recordLabel, url } =
    Object.fromEntries(Object.entries(input)) as Record<string, unknown>;
  if (typeof recordType !== "string" || !code.test(recordType)) return invalid("source.recordType");
  if (typeof purpose !== "string" || !code.test(purpose)) return invalid("source.purpose");
  if (typeof recordId !== "string" || !identifier.test(recordId)) return invalid("source.recordId");
  let label: string | null = null;
  if (recordLabel !== undefined) {
    if (typeof recordLabel !== "string" || /\p{Cc}/u.test(recordLabel)) return invalid("source.recordLabel");
    label = recordLabel.trim();
    if (!label || Array.from(label).length > 100) return invalid("source.recordLabel");
  }
  if (typeof url !== "string" || !sourceUrl(url)) return invalid("source.url");
  return { ok: true, value: { recordType, recordId, purpose, recordLabel: label, url } };
}

// Call after authorization with the current registration, before inserting a task.
export function parseTaskSource(input: unknown, app: Pick<BusinessApp, "id" | "origin">,
  local?: SourceUrlPolicy): TaskSource | null {
  const parsed = validateSourceFields(input);
  if (!parsed.ok) return null;
  const { recordType, recordId, purpose, recordLabel, url } = parsed.value;
  const normalized = normalizeTaskSourceUrl(url, app.origin, local);
  if (!normalized) return null;
  return { appId: app.id, recordType, recordId, purpose, recordLabel, url: normalized, sourceState: "open" };
}

// Trash preserves ownership for restore. Merging transfers it to the destination.
export function holdsTaskSourceKey(task: { completedAt: string | null; triageState: TaskTriageState }): boolean {
  return !isTaskCompleted(task) && task.triageState !== "declined" && task.triageState !== "merged";
}

const createFields = new Set(["projectId", "title", "source", "dueOn"]);

// v1 never accepts actor, workflow or assignment fields from the caller.
export function parseIntegrationTaskCreate(body: unknown, key: string | undefined) {
  const idempotencyKey = normalizeIdempotencyKey(key ?? "");
  if (!idempotencyKey) return invalid("Idempotency-Key");
  if (!body || typeof body !== "object" || Array.isArray(body)) return invalid("body");
  const extra = Object.keys(body).find(name => !createFields.has(name));
  if (extra !== undefined) return { ok: false, code: "UNKNOWN_FIELD", field: extra } as const;
  const { projectId, title, source, dueOn } = Object.fromEntries(Object.entries(body)) as Record<string, unknown>;
  if (typeof projectId !== "string" || !isValidEntityId("prj", projectId)) return invalid("projectId");
  if (typeof title !== "string" || !title.trim() || /\p{Cc}/u.test(title)
    || Array.from(title.trim()).length > 500) return invalid("title");
  if (dueOn !== undefined && (typeof dueOn !== "string" || !isValidIsoDate(dueOn)
    || dueOn.startsWith("0000-"))) return invalid("dueOn");
  const parsed = validateSourceFields(source);
  if (!parsed.ok) return parsed;
  const { recordLabel, ...reference } = parsed.value;
  return {
    ok: true, idempotencyKey,
    input: {
      projectId, title: title.trim(), ...(dueOn === undefined ? {} : { dueOn }),
      source: recordLabel === null ? reference : { ...reference, recordLabel },
    },
  } as const;
}

/** Minimal authorized list metadata. No external URL, label or record ID. */
export type SourceTag = Pick<TaskSourceLink, "appId" | "appName" | "recordType" | "purpose">;

export function validSourceFilter(value: unknown): value is string {
  if (typeof value !== "string") return false;
  return value === "linked" || value === "human" || isValidEntityId("app", value)
    || /^(type|purpose):[a-z][a-z0-9_]{0,63}$/.test(value);
}

export function matchesSource(tags: readonly SourceTag[], source: string) {
  if (source === "human") return !tags.length;
  if (source === "linked") return tags.length > 0;
  return tags.some(tag => tag.appId === source || "type:" + tag.recordType === source || "purpose:" + tag.purpose === source);
}
