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
  if (typeof value !== "string" || value.length > 2048 || /[\p{Cc}\s\\]/u.test(value)
    || !/^https?:\/\/[^/?#@]+(?:[/?#]|$)/i.test(value)) return null;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.origin !== registeredOrigin) return null;
    if (url.protocol !== "https:" && !(url.protocol === "http:" && url.hostname === "localhost"
      && allowsLocalSourceHttp(local))) return null;
    return url.href.length <= 2048 ? url.href : null;
  } catch {
    return null;
  }
}

// Call after authorization with the current registration, before inserting a task.
export function parseTaskSource(input: unknown, app: Pick<BusinessApp, "id" | "origin">,
  local?: SourceUrlPolicy): TaskSource | null {
  if (!input || typeof input !== "object" || Array.isArray(input)
    || Object.keys(input).some(key => !fields.has(key))) return null;
  const { recordType, recordId, purpose, recordLabel, url } =
    Object.fromEntries(Object.entries(input)) as Record<string, unknown>;
  if (typeof recordType !== "string" || !code.test(recordType)
    || typeof purpose !== "string" || !code.test(purpose)
    || typeof recordId !== "string" || !identifier.test(recordId)) return null;
  let label: string | null = null;
  if (recordLabel !== undefined) {
    if (typeof recordLabel !== "string" || /\p{Cc}/u.test(recordLabel)) return null;
    label = recordLabel.trim();
    if (!label || Array.from(label).length > 100) return null;
  }
  const normalized = normalizeTaskSourceUrl(url, app.origin, local);
  if (!normalized) return null;
  return { appId: app.id, recordType, recordId, purpose, recordLabel: label, url: normalized, sourceState: "open" };
}

// Trash preserves ownership for restore. Merging transfers it to the destination.
export function holdsTaskSourceKey(task: { completedAt: string | null; triageState: TaskTriageState }): boolean {
  return !isTaskCompleted(task) && task.triageState !== "declined" && task.triageState !== "merged";
}
