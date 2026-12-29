import { matchesSource, validSourceFilter, type SourceTag } from "@prood/domain";
import {
  CONTRACT_VERSION,
  type SearchNotesResponse,
  type WorkspaceSearchEntityType,
  type WorkspaceSearchItemDto,
  type WorkspaceSearchMatchField,
  type WorkspaceSearchResponse,
} from "@prood/contracts";
import {
  buildNoteSearchSnippet,
  DEFAULT_WORKSPACE_TIMEZONE,
  formatDateInTimezone,
  isTaskCompleted,
  isTaskDueFilter,
  matchesTaskDueFilter,
  matchesCustomFieldSearchClauses,
  validateCustomFieldSearchClauses,
  canReadProject,
  formatIssueKey,
  isValidEntityId,
  normalizeSearchText,
  parseIssueKey,
  type AuditActorContext,
  type CustomFieldId,
  type CustomFieldSearchClause,
  type CustomFieldValue,
  type NoteId,
  type ProjectId,
  type ProjectRole,
  type TaskPublicId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  NoteRecord,
  ProjectRecord,
  TaskIssueKeyView,
  TaskRecord,
  TransactionRepositories,
} from "../persistence.js";
import {
  hydrateTasksCustomFieldsInTx,
  resolveActorProjectRole,
  resolveTaskEffectiveProject,
} from "../work-helpers.js";
import { taskPlacementOperations } from "./task-placements.js";
import type { WorkRuntime } from "./shared.js";
import { fail, type WorkUseCaseResult } from "./shared.js";

const MATCH_RANK: Record<WorkspaceSearchMatchField, number> = {
  exact_id: 0,
  exact_key: 1,
  title_exact: 2,
  title_prefix: 3,
  title_match: 4,
  body_match: 5,
};

const MAX_SEARCH_LIMIT = 100;
const DEFAULT_SEARCH_LIMIT = 20;

function isSearchEntityType(value: unknown): value is WorkspaceSearchEntityType {
  return value === "task" || value === "note" || value === "project";
}

function computeTitleMatchRank(title: string, queryNorm: string): number {
  const titleNorm = normalizeSearchText(title);
  if (titleNorm === queryNorm) return 0;
  if (titleNorm.startsWith(queryNorm)) return 1;
  if (titleNorm.includes(queryNorm)) return 2;
  return 3;
}

function classifyTextMatch(
  titleNorm: string,
  bodyNorm: string,
  queryNorm: string,
): WorkspaceSearchMatchField | null {
  if (titleNorm === queryNorm) return "title_exact";
  if (titleNorm.startsWith(queryNorm)) return "title_prefix";
  if (titleNorm.includes(queryNorm)) return "title_match";
  if (bodyNorm.includes(queryNorm)) return "body_match";
  return null;
}

export function compareWorkspaceSearchItems(
  a: WorkspaceSearchItemDto,
  b: WorkspaceSearchItemDto,
): number {
  const rankDiff = MATCH_RANK[a.matchField] - MATCH_RANK[b.matchField];
  if (rankDiff !== 0) return rankDiff;
  if (a.updatedAt !== b.updatedAt) {
    return a.updatedAt > b.updatedAt ? -1 : 1;
  }
  if (a.entityType !== b.entityType) {
    const order = { task: 0, note: 1, project: 2 };
    return order[a.entityType] - order[b.entityType];
  }
  if (a.id !== b.id) {
    return a.id > b.id ? -1 : 1;
  }
  return 0;
}

function toNoteSummary(record: NoteRecord) {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    title: record.title,
    icon: record.icon,
    version: record.version,
    createdBy: record.createdBy,
    updatedBy: record.updatedBy,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    deletedAt: record.deletedAt,
  };
}

export function createSearchUseCases(runtime: WorkRuntime) {
  const { deps, appendOutbox, trackedUow, evaluateProjectAuthz } = runtime;

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly
      ? deps.uow.runReadOnly(fn)
      : deps.uow.run(fn);
  }

  function isAccessKitActive(): boolean {
    return Boolean(
      deps.authzEvaluator && deps.authzEvaluator.getMode() !== "off",
    );
  }

  async function listReadableProjects(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
  ): Promise<Array<{ project: ProjectRecord; role: ProjectRole | null }> | null> {
    if (!actor.userId) return null;
    const membership = await repos.memberships.findByWorkspaceAndUser(
      workspaceId,
      actor.userId,
    );
    if (!membership) return null;
    const projects = await repos.projects.listByWorkspace(workspaceId);
    const readable: Array<{ project: ProjectRecord; role: ProjectRole | null }> =
      [];
    for (const project of projects) {
      const role = await resolveActorProjectRole(repos, actor.userId, project);
      const authz = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "project",
        resourceId: project.id,
        resourceVersion: project.version,
        action: "search",
        legacyAllowed: canReadProject(role),
        entryPoint: "search",
      });
      if (authz.allowed) {
        readable.push({ project, role });
      }
    }
    return readable;
  }

  async function resolveNoteReadable(
    repos: TransactionRepositories,
    actor: AuditActorContext,
    workspaceId: WorkspaceId,
    note: NoteRecord,
    allowedProjectMap: ReadonlyMap<
      ProjectId,
      { project: ProjectRecord; role: ProjectRole | null }
    >,
  ): Promise<boolean> {
    if (note.deletedAt !== null || note.workspaceId !== workspaceId) {
      return false;
    }
    if (note.projectId === null) {
      return true;
    }
    const entry = allowedProjectMap.get(note.projectId);
    if (!entry) {
      return false;
    }
    if (!isAccessKitActive()) {
      return true;
    }
    const noteSearchAuthz = await evaluateProjectAuthz(
      repos,
      actor,
      entry.project,
      {
        resourceType: "note",
        resourceId: note.id,
        resourceVersion: note.version,
        action: "search",
        legacyAllowed: canReadProject(entry.role),
        entryPoint: "search",
      },
    );
    return noteSearchAuthz.allowed;
  }

  return {
    async searchWorkspace(
      actor: AuditActorContext,
      workspaceIdRaw: string,
      input: {
        query?: string;
        types?: readonly string[];
        projectId?: string | null;
        limit?: number;
        offset?: number;
        assignee?: string;
        source?: string;
        includeSourceTags?: boolean;
        completion?: string;
        due?: string;
        cfFilters?: unknown;
      },
    ): Promise<WorkUseCaseResult<WorkspaceSearchResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("wks", workspaceIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = workspaceIdRaw as WorkspaceId;
      const rawQuery = typeof input.query === "string" ? input.query : "";
      const trimmedQuery = rawQuery.trim();
      const rawLimit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.trunc(input.limit)
          : DEFAULT_SEARCH_LIMIT;
      const size = Math.min(Math.max(rawLimit, 1), MAX_SEARCH_LIMIT);
      const { offset = 0, assignee, completion, due } = input;
      const cfValidation = validateCustomFieldSearchClauses(input.cfFilters);
      if (!cfValidation.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const cfClauses: CustomFieldSearchClause[] = cfValidation.clauses;
      if (!Number.isSafeInteger(offset) || offset < 0 ||
          (assignee && assignee !== "me" && assignee !== "none" && !isValidEntityId("usr", assignee)) ||
          (input.source && !validSourceFilter(input.source)) ||
          (completion && completion !== "completed" && completion !== "incomplete") ||
          (due && !isTaskDueFilter(due))) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const taskOnly = Boolean(input.source || assignee || completion || due || cfClauses.length > 0);
      const limit = offset + size + 1;

      let types: WorkspaceSearchEntityType[];
      if (input.types === undefined || input.types.length === 0) {
        types = ["task", "note"];
      } else {
        const unique = new Set<WorkspaceSearchEntityType>();
        for (const rawType of input.types) {
          if (!isSearchEntityType(rawType)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          unique.add(rawType);
        }
        types = Array.from(unique);
      }
      const includeTasks = types.includes("task");
      const includeNotes = !taskOnly && types.includes("note");

      let projectFilter: ProjectId | null | undefined;
      if (input.projectId === null) {
        projectFilter = null;
      } else if (input.projectId !== undefined && input.projectId !== "") {
        if (
          typeof input.projectId !== "string" ||
          !isValidEntityId("prj", input.projectId)
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        projectFilter = input.projectId as ProjectId;
      }

      const readResult = await runRead(async (repos) => {
        const readableProjects = await listReadableProjects(
          repos,
          actor,
          workspaceId,
        );
        if (!readableProjects) {
          return { kind: "not_found" as const };
        }
        const allowedProjectMap = new Map(
          readableProjects.map((entry) => [entry.project.id, entry]),
        );

        let scopedProject: ProjectRecord | null = null;
        if (projectFilter !== undefined && projectFilter !== null) {
          const candidate = allowedProjectMap.get(projectFilter)?.project ?? null;
          if (!candidate) {
            const denied = await repos.projects.findById(projectFilter);
            return {
              kind: "denied" as const,
              project: denied && denied.workspaceId === workspaceId ? denied : null,
            };
          }
          scopedProject = candidate;
        }

        const hasScopeFilter =
          projectFilter !== undefined ||
          (input.types !== undefined &&
            input.types.length > 0 &&
            types.length < 3);
        if (!trimmedQuery && !taskOnly && !hasScopeFilter) {
          return { kind: "ok" as const, items: [] as WorkspaceSearchItemDto[] };
        }

        const workspaceRootOnly = projectFilter === null;
        const accessKitActive = isAccessKitActive();
        const queryNorm = normalizeSearchText(trimmedQuery);
        // Scope only tasks, never notes or projects from the source project.
        const scope = scopedProject && includeTasks
          ? await taskPlacementOperations(runtime).searchScope(repos, actor, scopedProject) : null;
        const searchableProjectIds = workspaceRootOnly
          ? []
          : scopedProject !== null
            ? scope ? [...scope.projects] : [scopedProject.id]
            : readableProjects.map((entry) => entry.project.id);
        const activeNamespaces =
          searchableProjectIds.length > 0
            ? await repos.issueKeys.findNamespacesByProjectIds(
                searchableProjectIds,
              )
            : [];
        const devProjectIds = new Set<ProjectId>(
          activeNamespaces
            .map((ns) => ns.projectId)
            .filter((id): id is ProjectId => id !== null),
        );

        const selected: WorkspaceSearchItemDto[] = [];
        const seen = new Set<string>();

        const pushItem = (item: WorkspaceSearchItemDto): void => {
          if (seen.has(`${item.entityType}:${item.id}`)) return;
          seen.add(`${item.entityType}:${item.id}`);
          selected.push(item);
        };

        if (!taskOnly && types.includes("project") && (trimmedQuery || hasScopeFilter)) {
          for (const { project } of readableProjects) {
            if (projectFilter !== undefined && project.id !== projectFilter) continue;
            if (project.archivedAt || project.deletedAt) continue;
            const matchField = queryNorm
              ? classifyTextMatch(normalizeSearchText(project.name), "", queryNorm)
              : "title_match";
            if (matchField) pushItem({
              entityType: "project", id: project.id, projectId: project.id,
              title: project.name, snippet: "", updatedAt: project.updatedAt, matchField,
            });
          }
        }

        const settings = due ? await repos.workspaceSettings.findByWorkspaceId(workspaceId) : null;
        const today = due ? formatDateInTimezone(deps.clock.now(), settings?.timezone ?? DEFAULT_WORKSPACE_TIMEZONE) : "";
        const cfDefsByProject = new Map<
          ProjectId,
          import("../persistence.js").CustomFieldDefinitionRecord[]
        >();
        if (cfClauses.length > 0 && searchableProjectIds.length > 0) {
          const allProjectDefs = repos.customFields.listDefinitionsByProjectIds
            ? await repos.customFields.listDefinitionsByProjectIds(searchableProjectIds)
            : [];
          for (const d of allProjectDefs) {
            if (d.deletedAt !== null) continue;
            const arr = cfDefsByProject.get(d.projectId);
            if (arr) arr.push(d);
            else cfDefsByProject.set(d.projectId, [d]);
          }
        }
        let pageTags = new Map<string, SourceTag[]>();
        const resolveTaskItem = async (
          task: TaskRecord,
          preResolved?: {
            effective?: Awaited<ReturnType<typeof resolveTaskEffectiveProject>>;
            cfMap?: Map<TaskPublicId, Record<CustomFieldId, CustomFieldValue>>;
          },
        ): Promise<WorkspaceSearchItemDto | null> => {
          if (workspaceRootOnly) {
            return null;
          }
          if (assignee && task.assigneeId !== (assignee === "none" ? null : assignee === "me" ? actor.userId : assignee)) return null;
          if (isTaskDueFilter(due) && !matchesTaskDueFilter(task.dueOn, today, due)) return null;
          const effective =
            preResolved && "effective" in preResolved
              ? preResolved.effective
              : await resolveTaskEffectiveProject(repos, task);
          const entry = effective
            ? allowedProjectMap.get(effective.project.id)
            : undefined;
          if (!entry) {
            return null;
          }
          if (scope && !scope.includes(task.id, entry.project.id)) {
            return null;
          }
          if (cfClauses.length > 0) {
            let defs = cfDefsByProject.get(entry.project.id);
            if (!defs) {
              defs = (
                await repos.customFields.listDefinitionsByProject(entry.project.id)
              ).filter((d) => d.deletedAt === null);
              cfDefsByProject.set(entry.project.id, defs);
            }
            const taskCfVals = preResolved?.cfMap
              ? (preResolved.cfMap.get(task.id) ?? {})
              : ((await hydrateTasksCustomFieldsInTx(repos, [
                  { id: task.id, effectiveProjectId: entry.project.id },
                ])).get(task.id) ?? {});
            if (
              !matchesCustomFieldSearchClauses(
                taskCfVals,
                defs.map((d) => ({
                  id: d.id,
                  libraryFieldId: d.libraryFieldId ?? null,
                  fieldType: d.fieldType,
                })),
                cfClauses,
              )
            ) {
              return null;
            }
          }
          if (completion && isTaskCompleted(task) !== (completion === "completed")) return null;
          if (accessKitActive) {
            const taskSearchAuthz = await evaluateProjectAuthz(
              repos,
              actor,
              entry.project,
              {
                resourceType: "task",
                resourceId: task.id,
                resourceVersion: task.version,
                action: "search",
                legacyAllowed: canReadProject(entry.role),
                entryPoint: "search",
              },
            );
            if (!taskSearchAuthz.allowed) {
              return null;
            }
          }
          const tags = (input.includeSourceTags || input.source)
            ? (pageTags.has(task.id) ? pageTags : await repos.businessApps.sourceTags(workspaceId, [task.id])).get(task.id) ?? [] : [];
          if (input.source && !matchesSource(tags, input.source)) return null;
          return {
            ...(input.includeSourceTags && tags.length && { sourceTags: tags }),
            entityType: "task",
            id: task.id,
            projectId: entry.project.id,
            title: task.title,
            snippet: buildNoteSearchSnippet(
              task.description || task.title,
              trimmedQuery,
            ),
            matchField: "body_match",
            updatedAt: task.updatedAt,
          };
        };

        const resolveNoteItem = async (
          note: NoteRecord,
          matchField: WorkspaceSearchMatchField,
        ): Promise<WorkspaceSearchItemDto | null> => {
          if (
            !(await resolveNoteReadable(
              repos,
              actor,
              workspaceId,
              note,
              allowedProjectMap,
            ))
          ) {
            return null;
          }
          if (workspaceRootOnly && note.projectId !== null) {
            return null;
          }
          if (scopedProject && note.projectId !== scopedProject.id) {
            return null;
          }
          return {
            entityType: "note",
            id: note.id,
            projectId: note.projectId,
            title: note.title,
            snippet: buildNoteSearchSnippet(
              note.searchText || note.title,
              trimmedQuery,
            ),
            matchField,
            icon: note.icon,
            updatedAt: note.updatedAt,
          };
        };

        // 1) exact task public ID
        if (includeTasks && !workspaceRootOnly && isValidEntityId("tsk", trimmedQuery)) {
          const task = await repos.tasks.findById(trimmedQuery as TaskPublicId);
          if (task && task.workspaceId === workspaceId) {
            const item = await resolveTaskItem(task);
            if (item) pushItem({ ...item, matchField: "exact_id" });
          }
        }

        // 1b) exact note ID
        if (includeNotes && isValidEntityId("not", trimmedQuery)) {
          const note = await repos.notes.findById(trimmedQuery as NoteId);
          if (note && note.workspaceId === workspaceId) {
            const item = await resolveNoteItem(note, "exact_id");
            if (item) pushItem(item);
          }
        }

        // 2) exact issue key (current or historical prefix alias, NFKC-normalized)
        if (includeTasks && !workspaceRootOnly) {
          const parsedKey = parseIssueKey(trimmedQuery.normalize("NFKC"));
          if (parsedKey) {
            const taskId = await repos.issueKeys.findTaskIdByWorkspaceKey(
              workspaceId,
              parsedKey.prefix,
              parsedKey.number,
            );
            if (taskId) {
              const task = await repos.tasks.findById(taskId);
              if (task && task.workspaceId === workspaceId) {
                const item = await resolveTaskItem(task);
                if (item) pushItem({ ...item, matchField: "exact_key" });
              }
            }
          }
        }

        // 3) title/body text matches via normalized FTS5 / pg_trgm indexes
        //    ordered in SQL by match tier (title_exact > title_prefix > title_match > body_match)
        //    so older higher-tier matches are never truncated by newer body-only rows.
        if (includeTasks && !workspaceRootOnly && searchableProjectIds.length > 0) {
          const pageSize = Math.min(Math.max(limit * 4, 50), 200);
          let cursor:
            | { updatedAt: string; id: TaskPublicId; matchRank: number }
            | undefined;
          let visibleTextTasks = 0;
          while (visibleTextTasks < limit) {
            const tasks = await repos.tasks.searchInWorkspace({
              workspaceId,
              allowedProjectIds: searchableProjectIds,
              placementScope: scope?.placementScope,
              query: trimmedQuery,
              limit: pageSize,
              orderByMatchRank: true,
              includeDetails: !!queryNorm,
              ...(cursor ? { before: cursor } : {}),
            });
            if (tasks.length === 0) break;
            if (input.includeSourceTags || input.source) {
              pageTags = await repos.businessApps.sourceTags(workspaceId, tasks.map(task => task.id));
              for (const task of tasks) if (!pageTags.has(task.id)) pageTags.set(task.id, []);
            }
            const detailIds = queryNorm ? tasks.filter(task =>
              !classifyTextMatch(normalizeSearchText(task.title), normalizeSearchText(task.description), queryNorm)
            ).map(task => task.id) : [];
            const details = detailIds.length
              ? await repos.tasks.searchDetailMatches(workspaceId, detailIds, trimmedQuery) : [];
            // Batch-hydrate custom fields once per page when cfFilters are active.
            const effectiveByTask = new Map<
              TaskPublicId,
              Awaited<ReturnType<typeof resolveTaskEffectiveProject>>
            >();
            let pageCfMap:
              | Map<TaskPublicId, Record<CustomFieldId, CustomFieldValue>>
              | undefined;
            if (cfClauses.length > 0) {
              const hydrateTargets: Array<{
                id: TaskPublicId;
                effectiveProjectId: ProjectId;
              }> = [];
              for (const task of tasks) {
                const eff = await resolveTaskEffectiveProject(repos, task);
                effectiveByTask.set(task.id, eff);
                if (eff && allowedProjectMap.has(eff.project.id)) {
                  hydrateTargets.push({
                    id: task.id,
                    effectiveProjectId: eff.project.id,
                  });
                }
              }
              pageCfMap =
                hydrateTargets.length > 0
                  ? await hydrateTasksCustomFieldsInTx(repos, hydrateTargets)
                  : new Map();
            }
            for (const task of tasks) {
              if (visibleTextTasks >= limit) break;
              const matchField = classifyTextMatch(
                normalizeSearchText(task.title),
                normalizeSearchText(task.description),
                queryNorm,
              );
              const item = await resolveTaskItem(
                task,
                pageCfMap
                  ? { effective: effectiveByTask.get(task.id), cfMap: pageCfMap }
                  : undefined,
              );
              if (item) {
                if (!matchField) {
                  const hit = details.find(row => row.taskId === task.id &&
                    (!row.projectId || row.projectId === item.projectId) && normalizeSearchText(row.text).includes(queryNorm));
                  const source = item.projectId && allowedProjectMap.get(item.projectId);
                  if (!hit || !source || source.project.deletedAt || source.project.archivedAt) continue;
                  const read = await evaluateProjectAuthz(repos, actor, source.project, {
                    resourceType: "task", resourceId: task.id, resourceVersion: task.version,
                    action: "read", entryPoint: "api", legacyAllowed: canReadProject(source.role),
                  });
                  if (!read.allowed) continue;
                  item.detailMatch = { kind: hit.kind, id: hit.id };
                  item.snippet = buildNoteSearchSnippet(hit.text, trimmedQuery, 110);
                }
                const alreadySeen = seen.has(`task:${item.id}`);
                pushItem({ ...item, matchField: matchField ?? "body_match" });
                if (!alreadySeen) {
                  visibleTextTasks += 1;
                }
              }
            }
            if (tasks.length < pageSize) break;
            const last = tasks[tasks.length - 1]!;
            const lastTitleNorm = normalizeSearchText(last.title);
            const lastMatchRank = !queryNorm
              ? 0
              : lastTitleNorm === queryNorm
                ? 0
                : lastTitleNorm.startsWith(queryNorm)
                  ? 1
                  : lastTitleNorm.includes(queryNorm)
                    ? 2
                    : 3;
            cursor = {
              updatedAt: last.updatedAt,
              id: last.id,
              matchRank: lastMatchRank,
            };
          }
        }

        if (includeNotes) {
          const notePageSize = Math.min(Math.max(limit * 4, 50), 200);
          let noteCursor:
            | { updatedAt: string; id: NoteId; matchRank: number }
            | undefined;
          let visibleNotes = 0;
          while (visibleNotes < limit) {
            const notes = await repos.notes.searchVisible({
              workspaceId,
              allowedProjectIds: scopedProject ? [scopedProject.id] : searchableProjectIds,
              ...(workspaceRootOnly
                ? { projectId: null }
                : scopedProject
                  ? { projectId: scopedProject.id }
                  : {}),
              query: trimmedQuery,
              ...(hasScopeFilter && !trimmedQuery ? { allowEmptyQuery: true } : {}),
              limit: notePageSize,
              orderByMatchRank: Boolean(trimmedQuery),
              ...(noteCursor ? { before: noteCursor } : {}),
            });
            if (notes.length === 0) break;
            for (const note of notes) {
              if (visibleNotes >= limit) break;
              const matchField = queryNorm
                ? classifyTextMatch(
                    normalizeSearchText(note.title),
                    normalizeSearchText(note.searchText),
                    queryNorm,
                  )
                : "title_match";
              if (!matchField) continue;
              const item = await resolveNoteItem(note, matchField);
              if (item) {
                const alreadySeen = seen.has(`note:${item.id}`);
                pushItem(item);
                if (!alreadySeen) {
                  visibleNotes += 1;
                }
              }
            }
            if (notes.length < notePageSize) break;
            const lastNote = notes[notes.length - 1]!;
            noteCursor = {
              updatedAt: lastNote.updatedAt,
              id: lastNote.id,
              matchRank: queryNorm ? computeTitleMatchRank(lastNote.title, queryNorm) : 0,
            };
          }
        }

        selected.sort(compareWorkspaceSearchItems);
        const items = selected.slice(offset, offset + size);

        const issueKeys = new Map<TaskPublicId, TaskIssueKeyView>();
        const taskIds = items
          .filter((item) => item.entityType === "task")
          .map((item) => item.id as TaskPublicId);
        if (taskIds.length > 0) {
          const found = await repos.issueKeys.findByTaskIds(taskIds);
          for (const [taskId, key] of found) {
            issueKeys.set(taskId, key);
          }
        }
        for (const item of items) {
          if (item.entityType === "task") {
            const key = issueKeys.get(item.id as TaskPublicId);
            item.issueKey =
              key && item.projectId && devProjectIds.has(item.projectId)
                ? formatIssueKey(key.currentPrefix, key.issueNumber)
                : null;
          }
        }

        return { kind: "ok" as const, items, ...(selected.length >= limit && { nextOffset: offset + size }) };
      });

      if (readResult.kind === "not_found") {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (readResult.kind === "denied") {
        await trackedUow.run(async (repos) => {
          await appendOutbox(repos, {
            workspaceId,
            projectId: readResult.project?.id ?? null,
            eventType: "workspace.search.denied",
            action: "workspace.search",
            outcome: "denied",
            actor,
            targetType: "project",
            targetId: readResult.project?.id ?? input.projectId ?? workspaceId,
            reasonCode: "FORBIDDEN",
            payload: {
              workspaceId,
              projectId: readResult.project?.id ?? input.projectId ?? null,
              query: trimmedQuery,
            },
          });
        });
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      return {
        ok: true,
        data: {
          contractVersion: CONTRACT_VERSION,
          query: rawQuery,
          items: readResult.items,
          ...("nextOffset" in readResult && { nextOffset: readResult.nextOffset }),
        },
      };
    },

    async searchWorkspaceNotes(
      actor: AuditActorContext,
      workspaceIdRaw: string,
      input: {
        query?: string;
        projectId?: string | null;
        limit?: number;
      },
    ): Promise<WorkUseCaseResult<SearchNotesResponse>> {
      if (!actor.userId) {
        return fail(401, "UNAUTHORIZED", "error.unauthorized");
      }
      if (!isValidEntityId("wks", workspaceIdRaw)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = workspaceIdRaw as WorkspaceId;
      const rawQuery = typeof input.query === "string" ? input.query : "";
      const trimmedQuery = rawQuery.trim();
      const rawLimit =
        typeof input.limit === "number" && Number.isFinite(input.limit)
          ? Math.trunc(input.limit)
          : 50;
      const limit = Math.min(Math.max(rawLimit, 1), MAX_SEARCH_LIMIT);

      let projectFilter: ProjectId | null | undefined;
      if (input.projectId === null) {
        projectFilter = null;
      } else if (input.projectId !== undefined && input.projectId !== "") {
        if (
          typeof input.projectId !== "string" ||
          !isValidEntityId("prj", input.projectId)
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        projectFilter = input.projectId as ProjectId;
      }

      return runRead(async (repos) => {
        const readableProjects = await listReadableProjects(
          repos,
          actor,
          workspaceId,
        );
        if (!readableProjects) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const allowedProjectMap = new Map(
          readableProjects.map((entry) => [entry.project.id, entry]),
        );
        const allowedProjectIds = Array.from(allowedProjectMap.keys());
        if (
          projectFilter !== undefined &&
          projectFilter !== null &&
          !allowedProjectIds.includes(projectFilter)
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (!trimmedQuery) {
          return {
            ok: true,
            data: { contractVersion: CONTRACT_VERSION, notes: [], total: 0 },
          };
        }
        const queryNorm = normalizeSearchText(trimmedQuery);
        const pageSize = Math.min(Math.max(limit * 4, 50), 200);
        let noteCursor:
          | { updatedAt: string; id: NoteId; matchRank: number }
          | undefined;
        const visibleRows: NoteRecord[] = [];
        const seenNoteIds = new Set<NoteId>();
        while (visibleRows.length < limit) {
          const rows = await repos.notes.searchVisible({
            workspaceId,
            allowedProjectIds,
            ...(projectFilter !== undefined ? { projectId: projectFilter } : {}),
            query: trimmedQuery,
            limit: pageSize,
            orderByMatchRank: true,
            ...(noteCursor ? { before: noteCursor } : {}),
          });
          if (rows.length === 0) break;
          for (const row of rows) {
            if (visibleRows.length >= limit) break;
            if (seenNoteIds.has(row.id)) continue;
            if (
              await resolveNoteReadable(
                repos,
                actor,
                workspaceId,
                row,
                allowedProjectMap,
              )
            ) {
              seenNoteIds.add(row.id);
              visibleRows.push(row);
            }
          }
          if (rows.length < pageSize) break;
          const last = rows[rows.length - 1]!;
          noteCursor = {
            updatedAt: last.updatedAt,
            id: last.id,
            matchRank: computeTitleMatchRank(last.title, queryNorm),
          };
        }
        const ranked = visibleRows
          .map((row) => ({
            row,
            matchField:
              classifyTextMatch(
                normalizeSearchText(row.title),
                normalizeSearchText(row.searchText),
                queryNorm,
              ) ?? "body_match",
          }))
          .sort((a, b) => {
            const rankDiff =
              MATCH_RANK[a.matchField] - MATCH_RANK[b.matchField];
            if (rankDiff !== 0) return rankDiff;
            if (a.row.updatedAt !== b.row.updatedAt) {
              return a.row.updatedAt > b.row.updatedAt ? -1 : 1;
            }
            if (a.row.id !== b.row.id) {
              return a.row.id > b.row.id ? -1 : 1;
            }
            return 0;
          })
          .slice(0, limit);
        const notes = ranked.map(({ row }) => ({
          ...toNoteSummary(row),
          snippet: buildNoteSearchSnippet(
            row.searchText || row.title,
            trimmedQuery,
          ),
        }));
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            notes,
            total: notes.length,
          },
        };
      });
    },
  };
}
