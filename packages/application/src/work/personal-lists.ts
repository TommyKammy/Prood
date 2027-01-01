import { CONTRACT_VERSION, type PersonalListsResponse } from "@prood/contracts";
import {
  isTaskDueFilter,
  TASK_DUE_QUICK_FILTERS,
  isValidEntityId,
  validateCustomFieldSearchClauses,
  type AuditActorContext,
} from "@prood/domain";
import { fail, isPlainObject, type WorkRuntime, type WorkUseCaseResult } from "./shared.js";

const widgets = new Set(["metrics", "agenda", "tasks", "waiting", "projects", "approvals", "search", "saved", "load", "completedWeek"]);
const text = (x: unknown, max = 60): x is string => typeof x === "string" && x.length <= max;
const id = (x: unknown) => text(x, 128) && /^[a-zA-Z0-9_-]+$/.test(x);
const unique = (items: unknown[]) => new Set(items).size === items.length;
const ids = (items: unknown): items is string[] =>
  Array.isArray(items) && items.every(id) && unique(items);

function valid(kind: string, items: unknown[]) {
  if (JSON.stringify(items).length > 256_000) return false;
  if (kind === "my-order" || kind === "inbox-saved") return ids(items);
  if (kind === "pf-pin") return items.length <= 1 && items.every(x => typeof x === "string" && isValidEntityId("ptf", x));
  if (kind === "pf-views" || kind === "pf-drafts") {
    return items.length <= 100 && items.every(x => {
      if (!isPlainObject(x) || typeof x.id !== "string" || !isValidEntityId("ptf", x.id)) return false;
      if (kind === "pf-drafts") return ids(x.projects) && x.projects.length <= 100 &&
        x.projects.every(key => isValidEntityId("prj", key)) && text(x.changes, 4000) &&
        text(x.concerns, 4000) && text(x.decisions, 4000);
      return text(x.health) && text(x.lead, 128) && text(x.report) && text(x.sort) &&
        typeof x.manual === "boolean" && ids(x.hidden) &&
        x.hidden.every(key => ["lead","priority","milestone","counts"].includes(key));
    }) && unique(items.map(x => (x as { id: string }).id));
  }
  if (kind === "home") return unique(items) && items.every(x => text(x) && widgets.has(x));
  if (kind === "sections") {
    if (items.length !== 1 || !isPlainObject(items[0])) return false;
    const { groups, rule, applied } = items[0];
    if (!Array.isArray(groups) || groups.length > 100 || !groups.every(g =>
      isPlainObject(g) && id(g.id) && g.id !== "unassigned" && text(g.name) && g.name.trim() && ids(g.tasks))) return false;
    if (!unique(groups.map(g => g.id)) || !unique(groups.flatMap(g => g.tasks))) return false;
    return (rule === null || (isPlainObject(rule) && groups.some(g => g.id === rule.target)
      && (rule.days === 0 || rule.days === 1 || rule.days === 7))) && ids(applied);
  }
  if (kind !== "my-views" && kind !== "search") return false;
  return items.length <= 200 && items.every(item => {
    if (!isPlainObject(item) || !text(item.name) || !item.name.trim() || !text(item.due) || !text(item.completion)) return false;
    if (item.due && !isTaskDueFilter(item.due)) return false;
    if (kind === "search") {
      if (item.cfFilters !== undefined && !validateCustomFieldSearchClauses(item.cfFilters).ok) {
        return false;
      }
      return text(item.query, 2048) && text(item.assignee, 128) && text(item.project, 128) && text(item.filter)
        && ["all", "task", "project", "note"].includes(item.filter)
        && ["", "completed", "incomplete"].includes(item.completion);
    }
    return text(item.group) && text(item.sort) && ["completed", "completedWeek", "incomplete", "all"].includes(item.completion)
      && (!item.due || TASK_DUE_QUICK_FILTERS.some(due => due === item.due))
      && ["calendar", "personal", "none", "due", "project"].includes(item.group)
      && ["due", "priority", "manual", "title"].includes(item.sort);
  }) && unique(items.map(item => (item as { name: string }).name));
}

export function personalListOperations({ trackedUow, appendOutbox }: WorkRuntime) {
  return {
    async personalLists(actor: AuditActorContext, workspace: string, change?: { body: unknown }): Promise<WorkUseCaseResult<PersonalListsResponse>> {
      const user = actor.userId;
      if (!user || !isValidEntityId("wks", workspace)) return fail(404, "NOT_FOUND", "error.notFound");
      return trackedUow.run(async repos => {
        const membership = await repos.memberships.findByWorkspaceAndUser(workspace, user);
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const header = { contractVersion: CONTRACT_VERSION, userId: user, workspaceId: workspace };
        if (!change) {
          const lists = await repos.userUiPreferences.personalLists(workspace, user);
          return { ok: true as const, data: { ...header, lists } };
        }
        const body = change.body;
        if (!isPlainObject(body) || body.userId !== user || typeof body.kind !== "string" ||
            typeof body.revision !== "number" || !Number.isSafeInteger(body.revision) || body.revision < 0 ||
            !Array.isArray(body.items) || !valid(body.kind, body.items)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (body.kind === "pf-drafts" && membership.role === "viewer") {
          await appendOutbox(repos, {
            workspaceId: membership.workspaceId, projectId: null, actor,
            eventType: "personal_list.save.denied", action: "personal_list.save", outcome: "denied",
            targetType: "workspace", targetId: membership.workspaceId,
            reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const saved = await repos.userUiPreferences.savePersonalList(workspace, user, body.kind, body.revision, body.items);
        if (!saved) return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        return { ok: true as const, data: { ...header, revision: body.revision + 1 } };
      });
    },
  };
}
