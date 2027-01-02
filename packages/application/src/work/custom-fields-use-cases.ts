import { checkOrder } from "./display-version.js";
import {
  CONTRACT_VERSION,
  type CustomFieldDefinitionDto,
  type CustomFieldDefinitionListResponse,
  type CustomFieldDefinitionResponse,
  type TaskCustomFieldValuesResponse,
  type WorkspaceCustomFieldDto,
  type WorkspaceCustomFieldImpactResponse,
  type WorkspaceCustomFieldListResponse,
  type WorkspaceCustomFieldResponse,
  type WorkspaceCustomFieldUsageDto,
} from "@prood/contracts";
import {
  areCustomFieldValuesEqual,
  canManageProject,
  canReadProject,
  canWriteProjectTasks,
  isCustomFieldType,
  isValidEntityId,
  isValidIsoDate,
  MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH,
  MAX_CUSTOM_FIELDS_PER_PROJECT,
  parseCustomFieldFilterTokens,
  type AuditActorContext,
  type CustomFieldId,
  type CustomFieldOptionId,
  type CustomFieldValue,
  type ProjectId,
  type ResolvedCustomFieldFilter,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceCustomFieldId,
  type WorkspaceId,
  validateCustomFieldDescription,
  validateCustomFieldName,
  validateCustomFieldOptions,
  validateCustomFieldUnit,
  validateCustomFieldValue,
} from "@prood/domain";
import {
  extractRuleCustomFieldRefs,
  resolveWorkspaceReferenceDate,
} from "../automation.js";
import type {
  CustomFieldDefinitionRecord,
  ProjectRecord,
  TransactionRepositories,
  WorkspaceCustomFieldRecord,
} from "../persistence.js";
import type { Publication } from "./planning.js";
import { hydrateTasksCustomFieldsInTx, resolveActorProjectContext } from "../work-helpers.js";
import {
  fail,
  isPlainObject,
  RollbackWorkResultError,
  runWorkTx,
  type WorkRuntime,
  type WorkUseCaseResult,
} from "./shared.js";

const ALLOWED_CREATE_KEYS = new Set([
  "libraryFieldId",
  "name",
  "description",
  "fieldType",
  "unit",
  "required",
  "options",
]);

const ALLOWED_UPDATE_KEYS = new Set([
  "expectedVersion",
  "name",
  "description",
  "unit",
  "required",
  "options",
]);

const ALLOWED_WS_CREATE_KEYS = new Set([
  "name",
  "description",
  "fieldType",
  "unit",
  "required",
  "options",
]);

const ALLOWED_WS_UPDATE_KEYS = new Set([
  "expectedVersion",
  "name",
  "description",
  "unit",
  "required",
  "options",
]);

function toWorkspaceCustomFieldDto(
  record: WorkspaceCustomFieldRecord,
  linkedProjectCount: number,
): WorkspaceCustomFieldDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    name: record.name,
    description: record.description,
    fieldType: record.fieldType,
    unit: record.unit,
    required: record.required,
    options: record.options.map((opt) => ({
      id: opt.id,
      label: opt.label,
      color: opt.color,
      position: opt.position,
      archived: opt.archived,
    })),
    version: record.version,
    linkedProjectCount,
    deletedAt: record.deletedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function hasUnexpectedKeys(
  obj: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
): boolean {
  return Object.keys(obj).some((key) => !allowedKeys.has(key));
}

export function toCustomFieldDefinitionDto(
  record: CustomFieldDefinitionRecord,
): CustomFieldDefinitionDto {
  return {
    id: record.id,
    workspaceId: record.workspaceId,
    projectId: record.projectId,
    libraryFieldId: record.libraryFieldId ?? null,
    name: record.name,
    description: record.description,
    fieldType: record.fieldType,
    unit: record.unit ?? null,
    required: record.required,
    options: record.options.map((opt) => ({
      id: opt.id,
      label: opt.label,
      color: opt.color,
      position: opt.position,
      archived: opt.archived,
    })),
    position: record.position,
    version: record.version,
    deletedAt: record.deletedAt,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

export async function collectCarryOverCustomFieldsInTx(
  repos: TransactionRepositories,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly projectId: ProjectId;
    readonly sourceTaskId: TaskPublicId;
  },
): Promise<Record<string, CustomFieldValue>> {
  const [hydratedCustomFields, activeDefs] = await Promise.all([
    hydrateTasksCustomFieldsInTx(repos, [
      { id: input.sourceTaskId, effectiveProjectId: input.projectId },
    ]),
    repos.customFields.listDefinitionsByProject(input.projectId, {
      includeDeleted: false,
    }),
  ]);
  const sourceCustomFields = hydratedCustomFields.get(input.sourceTaskId) ?? {};
  const carriedCustomFields: Record<string, CustomFieldValue> = {};
  for (const def of activeDefs) {
    const val = sourceCustomFields[def.id];
    if (val === undefined || val === null) continue;
    if (def.fieldType === "single_select") {
      if (
        typeof val === "string" &&
        def.options.some((o) => o.id === val && !o.archived)
      ) {
        carriedCustomFields[def.id] = val;
      }
    } else if (def.fieldType === "multi_select") {
      if (Array.isArray(val)) {
        const activeIds = new Set<string>(
          def.options.filter((o) => !o.archived).map((o) => o.id),
        );
        const kept = val.filter((id) => activeIds.has(id));
        if (kept.length > 0) {
          carriedCustomFields[def.id] = kept;
        }
      }
    } else if (def.fieldType === "user") {
      if (typeof val === "string") {
        const userRecord = await repos.users.findById(val as UserId);
        if (userRecord && userRecord.disabledAt === null) {
          const member = await repos.memberships.findByWorkspaceAndUser(
            input.workspaceId,
            userRecord.id,
          );
          if (member) {
            carriedCustomFields[def.id] = val as UserId;
          }
        }
      }
    } else {
      carriedCustomFields[def.id] = val;
    }
  }
  return carriedCustomFields;
}

// Resolve the role before generic validation. Only an exact field + option
// pair from this project may address the workflow. Explicit null clears it.
export async function resolveStatusInput(
  repos: TransactionRepositories, projectId: ProjectId, statusId: StatusId | null | undefined,
  values: Record<string, unknown> | undefined,
) {
  if (!values || !Object.keys(values).length) return { statusId, values };
  const statuses = await repos.statuses.listByProject(projectId);
  const fieldId = statuses[0]?.fieldId;
  if (!fieldId || !Object.hasOwn(values, fieldId)) return { statusId, values };
  const option = values[fieldId];
  const mapped = option === null ? null : statuses.find(s =>
    s.fieldId === fieldId && s.optionId && s.optionId === option)?.id;
  if (mapped === undefined || (statusId !== undefined && statusId !== mapped)) return null;
  const rest = { ...values };
  delete rest[fieldId];
  return { statusId: mapped, values: rest, fieldId };
}

/**
 * Validates and persists custom field values for a task within an open transaction.
 * Rejects unknown/deleted/other-project fields and cross-workspace users.
 */
export async function applyTaskCustomFieldsInTx(
  repos: TransactionRepositories,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly projectId: ProjectId;
    readonly taskId: TaskPublicId;
    readonly updatedBy: UserId | null;
    readonly values: unknown;
    readonly enforceAllRequired: boolean;
    readonly nowIso: string;
  },
): Promise<{ ok: true } | { ok: false; failure: WorkUseCaseResult<never> }> {
  const { workspaceId, projectId, taskId, values, enforceAllRequired, nowIso } =
    input;

  let entries: Array<[string, unknown]> = [];
  if (values !== undefined) {
    if (!isPlainObject(values)) {
      return {
        ok: false,
        failure: fail(400, "VALIDATION_ERROR", "error.validation"),
      };
    }
    entries = Object.entries(values);
  }

  const activeDefs = await repos.customFields.listDefinitionsByProject(
    projectId,
    { lockMode: "forShare" },
  );
  const defById = new Map<CustomFieldId, CustomFieldDefinitionRecord>(
    activeDefs.map((d) => [d.id, d]),
  );

  const pendingMutations: Array<
    | {
        kind: "delete";
        fieldId: CustomFieldId;
      }
    | {
        kind: "upsert";
        fieldId: CustomFieldId;
        textValue: string | null;
        numberValue: number | null;
        dateValue: string | null;
        userValue: UserId | null;
        boolValue: boolean | null;
        optionId: CustomFieldOptionId | null;
        multiOptionIds: CustomFieldOptionId[] | null;
      }
  > = [];

  const nonEmptyFields = new Set<CustomFieldId>();

  for (const [rawKey, rawValue] of entries) {
    const def = isValidEntityId("cfd", rawKey) ? defById.get(rawKey as CustomFieldId) : undefined;
    if (!def) {
      // Return only the supplied key, without revealing where else it may exist.
      return {
        ok: false,
        failure: fail(400, "VALIDATION_ERROR", "error.validation", { details: { fields: [rawKey] } }),
      };
    }
    // Retired choices already stored on this task may be retained when a
    // different tag changes. They cannot be added to a new task or reselected.
    let options = def.options;
    if (!enforceAllRequired && def.fieldType === "multi_select" && Array.isArray(rawValue) &&
        def.options.some(option => option.archived && rawValue.includes(option.id))) {
      const previous = (await repos.customFields.listValuesByTaskIds([taskId]))
        .find(value => value.fieldId === def.id && value.projectId === projectId);
      const retained = new Set(previous?.multiOptionIds);
      options = def.options.map(option =>
        option.archived && retained.has(option.id) ? { ...option, archived: false } : option,
      );
    }
    const validated = validateCustomFieldValue({
      fieldType: def.fieldType,
      required: def.required,
      options,
      rawValue,
    });
    if (!validated.ok) {
      return {
        ok: false,
        failure: fail(400, "VALIDATION_ERROR", "error.validation"),
      };
    }
    if (validated.cleared) {
      pendingMutations.push({ kind: "delete", fieldId: def.id });
      continue;
    }

    if (def.fieldType === "user" && validated.userValue) {
      const membership = await repos.memberships.findByWorkspaceAndUser(
        workspaceId,
        validated.userValue,
      );
      const user = membership
        ? await repos.users.findById(validated.userValue)
        : null;
      if (!membership || !user || user.disabledAt != null) {
        return {
          ok: false,
          failure: fail(400, "VALIDATION_ERROR", "error.customFieldInvalidUser"),
        };
      }
    }

    nonEmptyFields.add(def.id);
    pendingMutations.push({
      kind: "upsert",
      fieldId: def.id,
      textValue: validated.textValue,
      numberValue: validated.numberValue,
      dateValue: validated.dateValue,
      userValue: validated.userValue,
      boolValue: validated.boolValue,
      optionId: validated.optionId,
      multiOptionIds: validated.multiOptionIds,
    });
  }

  if (enforceAllRequired) {
    for (const def of activeDefs) {
      if (def.required && !nonEmptyFields.has(def.id)) {
        return {
          ok: false,
          failure: fail(400, "VALIDATION_ERROR", "error.customFieldRequired"),
        };
      }
    }
  }

  for (const mutation of pendingMutations) {
    if (mutation.kind === "delete") {
      await repos.customFields.deleteTaskFieldValue(taskId, mutation.fieldId);
    } else {
      await repos.customFields.upsertTaskFieldValue({
        taskId,
        fieldId: mutation.fieldId,
        workspaceId,
        projectId,
        updatedBy: input.updatedBy,
        textValue: mutation.textValue,
        numberValue: mutation.numberValue,
        dateValue: mutation.dateValue,
        userValue: mutation.userValue,
        boolValue: mutation.boolValue,
        optionId: mutation.optionId,
        multiOptionIds: mutation.multiOptionIds,
        updatedAt: nowIso,
      });
    }
  }

  return { ok: true };
}

/**
 * Parses and validates repeatable `cf=<fieldId>:<value>` task filter tokens
 * against active project field definitions.
 */
export async function resolveCustomFieldFiltersInTx(
  repos: TransactionRepositories,
  input: {
    readonly workspaceId: WorkspaceId;
    readonly scopedProjectId?: ProjectId;
    readonly allowedProjectIds?: readonly ProjectId[];
    readonly rawCf: string | readonly string[] | undefined;
  },
): Promise<
  | { ok: true; resolved: ResolvedCustomFieldFilter[] }
  | { ok: false; failure: WorkUseCaseResult<never> }
> {
  const parsed = parseCustomFieldFilterTokens(input.rawCf);
  if (!parsed.ok) {
    return {
      ok: false,
      failure: fail(400, "VALIDATION_ERROR", "error.validation"),
    };
  }
  if (parsed.tokens.length === 0) {
    return { ok: true, resolved: [] };
  }

  const allowedSet = input.allowedProjectIds
    ? new Set<ProjectId>(input.allowedProjectIds)
    : null;
  const resolved: ResolvedCustomFieldFilter[] = [];

  for (const token of parsed.tokens) {
    const def = await repos.customFields.findDefinitionById(token.fieldId, { includeStatus: true });
    if (!def || def.deletedAt !== null || def.workspaceId !== input.workspaceId) {
      return {
        ok: false,
        failure: fail(400, "VALIDATION_ERROR", "error.validation"),
      };
    }
    if (
      input.scopedProjectId !== undefined &&
      def.projectId !== input.scopedProjectId
    ) {
      return {
        ok: false,
        failure: fail(400, "VALIDATION_ERROR", "error.validation"),
      };
    }
    if (allowedSet !== null && !allowedSet.has(def.projectId)) {
      return {
        ok: false,
        failure: fail(400, "VALIDATION_ERROR", "error.validation"),
      };
    }

    if (token.rawValue === "__empty__") {
      resolved.push({
        fieldId: def.id,
        fieldType: def.fieldType,
        isEmpty: true,
      });
      continue;
    }

    switch (def.fieldType) {
      case "text": {
        if (token.rawValue.length > MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH) {
          return {
            ok: false,
            failure: fail(400, "VALIDATION_ERROR", "error.validation"),
          };
        }
        resolved.push({
          fieldId: def.id,
          fieldType: "text",
          textValue: token.rawValue,
        });
        break;
      }
      case "number": {
        const normalized = token.rawValue.trim();
        if (normalized.length === 0) {
          return {
            ok: false,
            failure: fail(400, "VALIDATION_ERROR", "error.validation"),
          };
        }
        const parsedNumber = Number(normalized);
        if (!Number.isFinite(parsedNumber)) {
          return {
            ok: false,
            failure: fail(400, "VALIDATION_ERROR", "error.validation"),
          };
        }
        resolved.push({
          fieldId: def.id,
          fieldType: "number",
          numberValue: Object.is(parsedNumber, -0) ? 0 : parsedNumber,
        });
        break;
      }
      case "date": {
        const normalized = token.rawValue.trim();
        if (normalized.length === 0 || !isValidIsoDate(normalized)) {
          return {
            ok: false,
            failure: fail(400, "VALIDATION_ERROR", "error.validation"),
          };
        }
        resolved.push({
          fieldId: def.id,
          fieldType: "date",
          dateValue: normalized,
        });
        break;
      }
      case "user": {
        const normalized = token.rawValue.trim();
        if (normalized.length === 0 || !isValidEntityId("usr", normalized)) {
          return {
            ok: false,
            failure: fail(400, "VALIDATION_ERROR", "error.validation"),
          };
        }
        resolved.push({
          fieldId: def.id,
          fieldType: "user",
          userValue: normalized as UserId,
        });
        break;
      }
      case "boolean": {
        const normalized = token.rawValue.trim();
        if (normalized !== "true" && normalized !== "false") {
          return {
            ok: false,
            failure: fail(400, "VALIDATION_ERROR", "error.validation"),
          };
        }
        resolved.push({
          fieldId: def.id,
          fieldType: "boolean",
          boolValue: normalized === "true",
        });
        break;
      }
      case "single_select":
      case "multi_select": {
        const normalized = token.rawValue.trim();
        if (
          normalized.length === 0 ||
          !isValidEntityId("cfo", normalized) ||
          !def.options.some((opt) => opt.id === normalized)
        ) {
          return {
            ok: false,
            failure: fail(400, "VALIDATION_ERROR", "error.validation"),
          };
        }
        resolved.push({
          fieldId: def.id,
          fieldType: def.fieldType,
          optionId: normalized as CustomFieldOptionId,
        });
        break;
      }
    }
  }

  return { ok: true, resolved };
}

// Never infer that a field is empty from the viewer-scoped count. The guard is
// recomputed under the project and field locks before a removal can commit.
async function removalImpact(repos: TransactionRepositories, project: ProjectRecord,
  field: CustomFieldDefinitionRecord, actor: AuditActorContext, now: Date) {
  const tasks = await repos.customFields.listFieldUsage(project.id, field.id);
  const tabs = await repos.projectViewTabs.listByProject(project.id);
  const [config] = await repos.portfolios.planning([project.id], "form");
  const publication = config?.content as Publication | undefined;
  const blockers: NonNullable<CustomFieldDefinitionListResponse["removal"]>["blockers"] = [];
  if (field.required) blockers.push("required");
  if (publication?.form && publication.routing?.fieldId === field.id) blockers.push("form");
  const affected = tabs.filter(tab => tab.filters.cf?.some(token => token.startsWith(field.id + ":")));
  const filterViews = affected.map(({ id, name, version }) => ({ id, name, version }))
    .sort((a, b) => a.id.localeCompare(b.id));
  if (affected.length) blockers.push("filter");
  const automationRules = (await repos.automation.rules(project.id))
    .filter(
      (r) =>
        r.enabled &&
        extractRuleCustomFieldRefs(r.definition).fieldIds.includes(field.id),
    )
    .map((r) => ({ rule: r.rule, revision: r.revision }))
    .sort((a, b) => a.rule.localeCompare(b.rule));
  if (automationRules.length > 0) blockers.push("automation");
  const sharedColumn = tabs.some(tab => tab.layout.customColumns?.some(col => col.id === field.id));
  const level = sharedColumn ? "shared" : tasks.length === 0 ? "unused"
    : tasks.length === 1 && actor.userId && tasks[0]?.updatedBy === actor.userId ? "personal" : "shared";
  // The toast lasts 12s. Allow for network latency, but never undo a later
  // change, a dependency or a field created by someone else.
  const age = now.getTime() - Date.parse(field.createdAt);
  const canUndoRequired = field.required && field.version === 1 && age >= 0 && age <= 30_000 &&
    level === "unused" && blockers.length === 1 && !!actor.userId &&
    await repos.customFields.wasCreatedBy(field.id, actor.userId, field.createdAt);
  const snapshot = [project.id, field.id, field.version, actor.userId, sharedColumn, blockers, filterViews,
    automationRules, tasks.sort((a, b) => a.id.localeCompare(b.id))];
  const hash = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(snapshot)));
  const guard = Array.from(new Uint8Array(hash), b => b.toString(16).padStart(2, "0")).join("");
  return {
    tasks,
    affected,
    removal: {
      level,
      sharedColumn,
      blockers,
      guard,
      filterViews,
      canUndoRequired,
      ...(automationRules.length > 0 ? { automationRules } : {}),
    },
  } as const;
}

/**
 * Builds Stage 5B custom-field definition and task-value use cases.
 */
export function createCustomFieldUseCases(runtime: WorkRuntime,
  updateTask: ReturnType<typeof import("./tasks-use-cases.js").createTaskUseCases>["updateTask"],
) {
  const {
    deps,
    trackedUow,
    appendOutbox,
    resolveReadableProjectRefInTx,
    resolveTaskRefInTx,
    evaluateProjectAuthz,
  } = runtime;

  function runRead<T>(
    fn: (repos: TransactionRepositories) => Promise<T>,
  ): Promise<T> {
    return deps.uow.runReadOnly ? deps.uow.runReadOnly(fn) : deps.uow.run(fn);
  }

  async function mayClearFilters(repos: TransactionRepositories, project: ProjectRecord, actor: AuditActorContext,
    allowed: boolean, tabs: Awaited<ReturnType<typeof removalImpact>>["affected"]) {
    for (const tab of tabs) {
      const permission = await evaluateProjectAuthz(repos, actor, project, {
        resourceType: "view_tab", resourceId: tab.id, resourceVersion: project.version,
        action: "write", legacyAllowed: allowed,
      });
      if (!permission.allowed) return false;
    }
    return tabs.length > 0;
  }

  return {
    async listCustomFields(params: {
      actor: AuditActorContext;
      workspaceId?: WorkspaceId;
      projectId: string;
      includeDeleted?: boolean;
      usageFor?: string;
      includeStatus?: boolean;
    }): Promise<WorkUseCaseResult<CustomFieldDefinitionListResponse>> {
      return runRead(async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<CustomFieldDefinitionListResponse>(
          repos,
          params.actor,
          params.projectId,
          { workspaceId: params.workspaceId },
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const defs = await repos.customFields.listDefinitionsByProject(
          resolved.project.id,
          { includeDeleted: params.includeDeleted, includeStatus: !params.usageFor && params.includeStatus },
        );
        let usage: CustomFieldDefinitionListResponse["usage"];
        let removal: CustomFieldDefinitionListResponse["removal"];
        if (params.usageFor !== undefined) {
          const { project, role } = resolved;
          const context = await resolveActorProjectContext(repos, params.actor.userId, project);
          if (!context) return fail(404, "NOT_FOUND", "error.notFound");
          const { preloadedContext } = context;
          const admin = await evaluateProjectAuthz(repos, params.actor, project, {
            preloadedContext,
            resourceType: "project", resourceId: project.id, resourceVersion: project.version,
            action: "admin", legacyAllowed: canManageProject(role),
          });
          if (!admin.allowed) return fail(403, "FORBIDDEN", "error.forbidden");
          const field = defs.find(def => def.id === params.usageFor && !def.deletedAt);
          if (!field) return fail(404, "NOT_FOUND", "error.notFound");
          const impact = await removalImpact(repos, project, field, params.actor, deps.clock.now());
          const { tasks } = impact;
          removal = { ...impact.removal, canClearFilters: await mayClearFilters(
            repos, project, params.actor, canWriteProjectTasks(role), impact.affected,
          ) };
          let visibleTasks = 0;
          for (const task of tasks) {
            const access = await evaluateProjectAuthz(repos, params.actor, project, {
              resourceType: "task", resourceId: task.id, resourceVersion: task.version,
              action: "read", legacyAllowed: canReadProject(role), preloadedContext,
            });
            if (access.allowed) visibleTasks++;
          }
          if (visibleTasks !== tasks.length) removal = { ...removal, level: "shared" };
          usage = { fieldId: field.id, visibleTasks };
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId: resolved.project.id,
            ...(usage ? { usage, removal } : {}),
            fields: defs.map(toCustomFieldDefinitionDto),
          },
        };
      });
    },

    async createCustomField(params: {
      actor: AuditActorContext;
      workspaceId?: WorkspaceId;
      projectId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<CustomFieldDefinitionResponse>> {
      if (
        !isPlainObject(params.input) ||
        hasUnexpectedKeys(params.input, ALLOWED_CREATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawLibraryId = params.input.libraryFieldId;
      const libraryFieldId =
        rawLibraryId === undefined || rawLibraryId === null
          ? null
          : typeof rawLibraryId === "string" && isValidEntityId("wcf", rawLibraryId)
            ? (rawLibraryId as WorkspaceCustomFieldId)
            : "invalid";
      if (libraryFieldId === "invalid") {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      let name: string | null = null;
      let description: string | null = "";
      let fieldType: CustomFieldDefinitionRecord["fieldType"] = "text";
      let unit: string | null = null;
      let required = false;
      let options: CustomFieldDefinitionRecord["options"] = [];

      if (libraryFieldId === null) {
        name = validateCustomFieldName(params.input.name);
        description = validateCustomFieldDescription(params.input.description);
        if (name === null || description === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (!isCustomFieldType(params.input.fieldType)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        fieldType = params.input.fieldType;
        const unitRes = validateCustomFieldUnit(fieldType, params.input.unit);
        if (!unitRes.ok) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        unit = unitRes.unit;
        if (
          params.input.required !== undefined &&
          typeof params.input.required !== "boolean"
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        required = params.input.required ?? false;
        if (fieldType === "single_select" || fieldType === "multi_select") {
          const optResult = validateCustomFieldOptions(params.input.options, () =>
            deps.idGenerator.next("cfo"),
          );
          if (
            !optResult.ok ||
            optResult.options.some((o) => o.archived) ||
            (required && !optResult.options.some((o) => !o.archived))
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          options = optResult.options;
        } else if (params.input.options !== undefined) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      } else {
        if (
          params.input.required !== undefined &&
          typeof params.input.required !== "boolean"
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }

      return runWorkTx(trackedUow, async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<CustomFieldDefinitionResponse>(
          repos,
          params.actor,
          params.projectId,
          { workspaceId: params.workspaceId },
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const { project, role } = resolved;
        const adminAuthz = await evaluateProjectAuthz(
          repos,
          params.actor,
          project,
          {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "admin",
            legacyAllowed: canManageProject(role),
          },
        );
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.custom_field.create",
            action: "project.custom_field.create",
            outcome: "denied",
            actor: params.actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        let resolvedName = name ?? "";
        let resolvedDesc = description ?? "";
        let resolvedType = fieldType;
        let resolvedUnit = unit;
        let resolvedRequired = required;
        let resolvedOptions = options;
        if (libraryFieldId !== null) {
          const libField =
            await repos.customFields.findWorkspaceLibraryById(libraryFieldId, {
              forUpdate: true,
            });
          if (!libField || libField.workspaceId !== project.workspaceId) {
            return fail(404, "NOT_FOUND", "error.notFound");
          }
          const existingDefs =
            await repos.customFields.listDefinitionsByProject(project.id);
          if (existingDefs.some((d) => d.libraryFieldId === libField.id)) {
            return fail(409, "CONFLICT", "error.customFieldAlreadyLinked");
          }
          resolvedName = libField.name;
          resolvedDesc = libField.description;
          resolvedType = libField.fieldType;
          resolvedUnit = libField.unit;
          resolvedRequired =
            typeof params.input === "object" &&
            params.input !== null &&
            "required" in params.input &&
            typeof (params.input as { required?: unknown }).required === "boolean"
              ? (params.input as { required: boolean }).required
              : libField.required;
          resolvedOptions = libField.options.map((o) => ({ ...o }));
          if (
            resolvedRequired &&
            (resolvedType === "single_select" || resolvedType === "multi_select") &&
            !resolvedOptions.some((o) => !o.archived)
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }

        const activeCount =
          await repos.customFields.countActiveDefinitionsByProject(project.id);
        if (activeCount >= MAX_CUSTOM_FIELDS_PER_PROJECT) {
          return fail(400, "VALIDATION_ERROR", "error.customFieldLimitExceeded");
        }

        const maxPos = await repos.customFields.maxPositionByProject(project.id);
        const nowIso = deps.clock.now().toISOString();
        const created = await repos.customFields.createDefinition({
          id: deps.idGenerator.next("cfd"),
          workspaceId: project.workspaceId,
          projectId: project.id,
          libraryFieldId,
          name: resolvedName,
          description: resolvedDesc,
          fieldType: resolvedType,
          unit: resolvedUnit,
          required: resolvedRequired,
          options: resolvedOptions,
          position: maxPos + 1,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        if (created === "duplicate_name") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.customFieldDuplicateName"),
          );
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.custom_field.created",
          action: "project.custom_field.create",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "project",
          targetId: created.id,
          reasonCode: null,
          payload: {
            projectId: project.id,
            fieldId: created.id,
            fieldType: created.fieldType,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            field: toCustomFieldDefinitionDto(created),
          },
        };
      });
    },

    async updateCustomField(params: {
      actor: AuditActorContext;
      workspaceId?: WorkspaceId;
      projectId: string;
      fieldId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<CustomFieldDefinitionResponse>> {
      if (
        !isValidEntityId("cfd", params.fieldId) ||
        !isPlainObject(params.input) ||
        hasUnexpectedKeys(params.input, ALLOWED_UPDATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawExpected = params.input.expectedVersion;
      if (
        typeof rawExpected !== "number" ||
        !Number.isInteger(rawExpected) ||
        rawExpected < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      let namePatch: string | undefined;
      if (params.input.name !== undefined) {
        const validated = validateCustomFieldName(params.input.name);
        if (validated === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        namePatch = validated;
      }

      let descPatch: string | undefined;
      if (params.input.description !== undefined) {
        const validated = validateCustomFieldDescription(
          params.input.description,
        );
        if (validated === null) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        descPatch = validated;
      }

      let requiredPatch: boolean | undefined;
      if (params.input.required !== undefined) {
        if (typeof params.input.required !== "boolean") {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        requiredPatch = params.input.required;
      }

      const rawOptions = params.input.options;

      return runWorkTx(trackedUow, async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<CustomFieldDefinitionResponse>(
          repos,
          params.actor,
          params.projectId,
          { workspaceId: params.workspaceId },
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const { project, role } = resolved;
        const adminAuthz = await evaluateProjectAuthz(
          repos,
          params.actor,
          project,
          {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "admin",
            legacyAllowed: canManageProject(role),
          },
        );
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.custom_field.update",
            action: "project.custom_field.update",
            outcome: "denied",
            actor: params.actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const existing = await repos.customFields.findDefinitionById(
          params.fieldId as CustomFieldId,
          { forUpdate: true },
        );
        if (!existing || existing.projectId !== project.id) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const rawUnitInput = (params.input as Record<string, unknown>).unit;
        if (
          existing.libraryFieldId &&
          (namePatch !== undefined ||
            descPatch !== undefined ||
            rawUnitInput !== undefined ||
            rawOptions !== undefined)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.customFieldManagedByLibrary");
        }
        let unitPatch: string | null | undefined;
        if (rawUnitInput !== undefined) {
          const unitRes = validateCustomFieldUnit(existing.fieldType, rawUnitInput);
          if (!unitRes.ok) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          unitPatch = unitRes.unit;
        }

        let optionsPatch: CustomFieldDefinitionRecord["options"] | undefined;
        let removedOptionIds: CustomFieldOptionId[] = [];
        if (rawOptions !== undefined) {
          if (
            existing.fieldType !== "single_select" &&
            existing.fieldType !== "multi_select"
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          if (!Array.isArray(rawOptions)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          const existingOptionIds = new Set(existing.options.map((o) => o.id));
          for (const rawOpt of rawOptions) {
            if (
              rawOpt &&
              typeof rawOpt === "object" &&
              !Array.isArray(rawOpt) &&
              (rawOpt as { id?: unknown }).id !== undefined
            ) {
              const suppliedId = (rawOpt as { id: unknown }).id;
              if (
                typeof suppliedId !== "string" ||
                !existingOptionIds.has(suppliedId as CustomFieldOptionId)
              ) {
                return fail(400, "VALIDATION_ERROR", "error.validation");
              }
            }
          }
          const optResult = validateCustomFieldOptions(
            rawOptions,
            () => deps.idGenerator.next("cfo"),
            existing.options,
          );
          if (!optResult.ok) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          optionsPatch = optResult.options;
          const nextOptionIds = new Set(optionsPatch.map((o) => o.id));
          removedOptionIds = existing.options
            .map((o) => o.id)
            .filter((id) => !nextOptionIds.has(id));
        }

        const effectiveRequired = requiredPatch ?? existing.required;
        const effectiveOptions = optionsPatch ?? existing.options;
        if (
          effectiveRequired &&
          (existing.fieldType === "single_select" ||
            existing.fieldType === "multi_select") &&
          !effectiveOptions.some((o) => !o.archived)
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }

        if (removedOptionIds.length > 0) {
          const removedSet = new Set(removedOptionIds);
          const blockingRules = (await repos.automation.rules(project.id))
            .filter(
              (r) =>
                r.enabled &&
                extractRuleCustomFieldRefs(r.definition).optionRefs.some(
                  (ref) => ref.fieldId === existing.id && removedSet.has(ref.optionId),
                ),
            )
            .map((r) => ({ rule: r.rule, revision: r.revision }))
            .sort((a, b) => a.rule.localeCompare(b.rule));
          if (blockingRules.length > 0) {
            return fail(409, "CONFLICT", "error.customFieldOptionUsedByAutomation", {
              details: { automationRules: blockingRules },
            });
          }
        }

        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.customFields.updateDefinition(existing.id, {
          expectedVersion: rawExpected,
          ...(namePatch !== undefined ? { name: namePatch } : {}),
          ...(descPatch !== undefined ? { description: descPatch } : {}),
          ...(unitPatch !== undefined ? { unit: unitPatch } : {}),
          ...(requiredPatch !== undefined ? { required: requiredPatch } : {}),
          ...(optionsPatch !== undefined ? { options: optionsPatch } : {}),
          updatedAt: nowIso,
        });
        if (updated.kind === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (updated.kind === "version_conflict") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: existing.version,
            }),
          );
        }
        if (updated.kind === "duplicate_name") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.customFieldDuplicateName"),
          );
        }

        if (removedOptionIds.length > 0) {
          await repos.customFields.deleteOptionValuesForRemovedOptions(
            existing.id,
            removedOptionIds,
            nowIso,
          );
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.custom_field.updated",
          action: "project.custom_field.update",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "project",
          targetId: existing.id,
          reasonCode: null,
          payload: { projectId: project.id, fieldId: existing.id },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            field: toCustomFieldDefinitionDto(updated.definition),
          },
        };
      });
    },

    async deleteCustomField(params: {
      actor: AuditActorContext;
      workspaceId?: WorkspaceId;
      projectId: string;
      fieldId: string;
      expectedVersion?: number;
      removalGuard?: string;
      undoCreation?: boolean;
      clearViewFilters?: boolean;
    }): Promise<WorkUseCaseResult<CustomFieldDefinitionResponse>> {
      if (!isValidEntityId("cfd", params.fieldId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      return runWorkTx(trackedUow, async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<CustomFieldDefinitionResponse>(
          repos,
          params.actor,
          params.projectId,
          { workspaceId: params.workspaceId },
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const { project, role } = resolved;
        const adminAuthz = await evaluateProjectAuthz(
          repos,
          params.actor,
          project,
          {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "admin",
            legacyAllowed: canManageProject(role),
          },
        );
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.custom_field.delete",
            action: "project.custom_field.delete",
            outcome: "denied",
            actor: params.actor,
            targetType: "project",
            targetId: params.fieldId,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id, fieldId: params.fieldId },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const locked = await repos.projects.findByIdForUpdate(project.id);
        if (!locked || locked.deletedAt) return fail(404, "NOT_FOUND", "error.notFound");
        if (locked.archivedAt) return fail(403, "FORBIDDEN", "error.forbidden");
        const existing = await repos.customFields.findDefinitionById(
          params.fieldId as CustomFieldId,
          { forUpdate: true },
        );
        if (!existing || existing.projectId !== project.id) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const targetVersion = params.expectedVersion;
        if (targetVersion === undefined || !Number.isSafeInteger(targetVersion) || targetVersion < 1) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (existing.version !== targetVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", { currentVersion: existing.version });
        }
        const now = deps.clock.now();
        const { removal, affected } = await removalImpact(repos, locked, existing, params.actor, now);
        const reviewed = params.removalGuard === removal.guard && params.expectedVersion === existing.version;
        const blocked = removal.blockers.some(reason => {
          if (reason === "required") return !(reviewed && params.undoCreation && removal.canUndoRequired);
          if (reason === "filter") return !(reviewed && params.clearViewFilters);
          return true;
        });
        if (blocked || (params.removalGuard !== undefined
          ? params.removalGuard !== removal.guard : removal.level !== "unused")) {
          return fail(409, "CONFLICT", "cf.usageChanged");
        }
        if (affected.length && !await mayClearFilters(repos, locked, params.actor, canWriteProjectTasks(role), affected)) {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const nowIso = now.toISOString();
        const deleted = await repos.customFields.softDeleteDefinition(
          existing.id,
          targetVersion,
          nowIso,
        );
        if (deleted.kind === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (deleted.kind !== "updated") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: existing.version,
            }),
          );
        }

        // Remove only the reviewed tokens. A failed update rolls back the
        // whole operation, including the field and earlier view events.
        for (const tab of affected) {
          const { cf = [], ...other } = tab.filters;
          const remaining = cf.filter(token => !token.startsWith(existing.id + ":"));
          const updated = await repos.projectViewTabs.updateWithVersion({
            id: tab.id, expectedVersion: tab.version, updatedAt: nowIso,
            filters: remaining.length ? { ...other, cf: remaining } : other,
          });
          if (!updated.ok) throw new RollbackWorkResultError(fail(409, "CONFLICT", "cf.usageChanged"));
          await appendOutbox(repos, {
            workspaceId: project.workspaceId, projectId: project.id,
            eventType: "project.view_tab.updated", action: "project.view_tab.update",
            outcome: "succeeded", actor: params.actor, targetType: "project_view_tab",
            targetId: tab.id, reasonCode: null,
            payload: { projectId: project.id, tabId: tab.id, name: tab.name, viewKind: tab.viewKind,
              icon: tab.icon, position: tab.position, isDefault: tab.isDefault, tabVersion: updated.record.version },
          });
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.custom_field.deleted",
          action: "project.custom_field.delete",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "project",
          targetId: existing.id,
          reasonCode: null,
          payload: { projectId: project.id, fieldId: existing.id },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            field: toCustomFieldDefinitionDto(deleted.definition),
          },
        };
      });
    },

    async restoreCustomField(params: {
      actor: AuditActorContext;
      workspaceId?: WorkspaceId;
      projectId: string;
      fieldId: string;
      expectedVersion?: number;
    }): Promise<WorkUseCaseResult<CustomFieldDefinitionResponse>> {
      if (!isValidEntityId("cfd", params.fieldId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }

      return runWorkTx(trackedUow, async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<CustomFieldDefinitionResponse>(
          repos,
          params.actor,
          params.projectId,
          { workspaceId: params.workspaceId },
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const { project, role } = resolved;
        const adminAuthz = await evaluateProjectAuthz(
          repos,
          params.actor,
          project,
          {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "admin",
            legacyAllowed: canManageProject(role),
          },
        );
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.custom_field.restore",
            action: "project.custom_field.restore",
            outcome: "denied",
            actor: params.actor,
            targetType: "project",
            targetId: params.fieldId,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id, fieldId: params.fieldId },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        if (lockedProject.archivedAt || lockedProject.deletedAt) return fail(403, "FORBIDDEN", "error.forbidden");
        const existing = await repos.customFields.findDefinitionById(
          params.fieldId as CustomFieldId,
          { forUpdate: true, includeDeleted: true },
        );
        if (
          !existing ||
          existing.projectId !== project.id ||
          existing.deletedAt === null
        ) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const targetVersion = params.expectedVersion;
        if (targetVersion === undefined || !Number.isSafeInteger(targetVersion) || targetVersion < 1) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (existing.version !== targetVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", { currentVersion: existing.version });
        }
        const activeCount =
          await repos.customFields.countActiveDefinitionsByProject(project.id);
        if (activeCount >= MAX_CUSTOM_FIELDS_PER_PROJECT) {
          return fail(400, "VALIDATION_ERROR", "error.customFieldLimitExceeded");
        }

        const maxPos = await repos.customFields.maxPositionByProject(project.id);
        const nowIso = deps.clock.now().toISOString();
        let librarySync:
          | {
              readonly name: string;
              readonly description: string;
              readonly unit: string | null;
              readonly options: CustomFieldDefinitionRecord["options"];
            }
          | { readonly unlink: true }
          | undefined;
        let removedOptionIds: CustomFieldOptionId[] = [];
        if (existing.libraryFieldId) {
          const lib = await repos.customFields.findWorkspaceLibraryById(
            existing.libraryFieldId,
            { forUpdate: true },
          );
          if (!lib || lib.deletedAt !== null) {
            librarySync = { unlink: true };
          } else {
            if (
              existing.required &&
              (existing.fieldType === "single_select" ||
                existing.fieldType === "multi_select") &&
              !lib.options.some((o) => !o.archived)
            ) {
              return fail(400, "VALIDATION_ERROR", "error.validation");
            }
            const nextOptionIds = new Set(lib.options.map((o) => o.id));
            removedOptionIds = existing.options
              .filter((o) => !nextOptionIds.has(o.id))
              .map((o) => o.id);
            librarySync = {
              name: lib.name,
              description: lib.description,
              unit: lib.unit,
              options: lib.options,
            };
          }
        }
        const restored = await repos.customFields.restoreDefinition(
          existing.id,
          targetVersion,
          maxPos + 1,
          nowIso,
          librarySync,
        );
        if (restored.kind === "not_found") {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        if (restored.kind === "version_conflict") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", {
              currentVersion: existing.version,
            }),
          );
        }
        if (restored.kind === "duplicate_name") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.customFieldDuplicateName"),
          );
        }

        if (removedOptionIds.length > 0) {
          await repos.customFields.deleteOptionValuesForRemovedOptions(
            existing.id,
            removedOptionIds,
            nowIso,
          );
        }

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.custom_field.restored",
          action: "project.custom_field.restore",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "project",
          targetId: existing.id,
          reasonCode: null,
          payload: { projectId: project.id, fieldId: existing.id },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            field: toCustomFieldDefinitionDto(restored.definition),
          },
        };
      });
    },

    async reorderCustomFields(params: {
      actor: AuditActorContext;
      workspaceId?: WorkspaceId;
      projectId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<CustomFieldDefinitionListResponse>> {
      if (
        !isPlainObject(params.input) ||
        !Array.isArray(params.input.fieldIds)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawFieldIds = params.input.fieldIds;
      const expectedOrder = params.input.expectedOrder;
      for (const entry of rawFieldIds) {
        if (typeof entry !== "string" || !isValidEntityId("cfd", entry)) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
      }
      const orderedIds = rawFieldIds as CustomFieldId[];

      return runWorkTx(trackedUow, async (repos) => {
        const resolved = await resolveReadableProjectRefInTx<CustomFieldDefinitionListResponse>(
          repos,
          params.actor,
          params.projectId,
          { workspaceId: params.workspaceId },
        );
        if (!resolved.found) {
          return resolved.failure;
        }
        const { project, role } = resolved;
        const adminAuthz = await evaluateProjectAuthz(
          repos,
          params.actor,
          project,
          {
            resourceType: "project",
            resourceId: project.id,
            resourceVersion: project.version,
            action: "admin",
            legacyAllowed: canManageProject(role),
          },
        );
        if (!adminAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: project.workspaceId,
            projectId: project.id,
            eventType: "project.custom_field.reorder",
            action: "project.custom_field.reorder",
            outcome: "denied",
            actor: params.actor,
            targetType: "project",
            targetId: project.id,
            reasonCode: adminAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { projectId: project.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        const lockedProject = await repos.projects.findByIdForUpdate(project.id);
        if (!lockedProject) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }

        const activeDefs = await repos.customFields.listDefinitionsByProject(
          project.id,
        );
        const comparison = checkOrder(expectedOrder, activeDefs.map(d => d.id));
        if (comparison === "invalid") return fail(400, "VALIDATION_ERROR", "error.validation");
        if (comparison === "conflict") return fail(409, "VERSION_CONFLICT", "error.versionConflict");
        const activeIds = new Set(activeDefs.map((d) => d.id));
        const seen = new Set<CustomFieldId>();
        if (orderedIds.length !== activeDefs.length) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        for (const id of orderedIds) {
          if (!activeIds.has(id) || seen.has(id)) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          seen.add(id);
        }

        const nowIso = deps.clock.now().toISOString();
        const reordered = await repos.customFields.reorderDefinitions(
          project.id,
          orderedIds,
          nowIso,
        );

        await appendOutbox(repos, {
          workspaceId: project.workspaceId,
          projectId: project.id,
          eventType: "project.custom_field.reordered",
          action: "project.custom_field.reorder",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "project",
          targetId: project.id,
          reasonCode: null,
          payload: { projectId: project.id, fieldIds: orderedIds },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            projectId: project.id,
            fields: reordered.map(toCustomFieldDefinitionDto),
          },
        };
      });
    },

    async setTaskCustomFieldValues(params: {
      actor: AuditActorContext;
      workspaceId?: WorkspaceId;
      taskId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<TaskCustomFieldValuesResponse>> {
      if (!isPlainObject(params.input) || !isPlainObject(params.input.values)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawExpectedVersion = params.input.expectedTaskVersion;
      if (
        rawExpectedVersion !== undefined &&
        (typeof rawExpectedVersion !== "number" ||
          !Number.isSafeInteger(rawExpectedVersion) ||
          rawExpectedVersion < 1)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawValues = params.input.values;
      // This endpoint takes field values only. The task endpoint accepts both representations.
      if (Object.hasOwn(params.input, "statusId")) return fail(400, "VALIDATION_ERROR", "error.validation");

      const result = await runWorkTx<TaskCustomFieldValuesResponse | { workflowTask: TaskPublicId; version: number }>(
        trackedUow, async (repos) => {
        const taskResolved =
          await resolveTaskRefInTx<TaskCustomFieldValuesResponse>(
            repos,
            params.actor,
            params.taskId,
            { workspaceId: params.workspaceId, lockForWrite: true },
          );
        if (!taskResolved.found) {
          return taskResolved.failure;
        }
        const { task, effectiveProject, role } = taskResolved.ctx;
        const readAuthz = await evaluateProjectAuthz(
          repos,
          params.actor,
          effectiveProject,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "read",
            legacyAllowed: canReadProject(role),
          },
        );
        if (!readAuthz.allowed) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const writeAuthz = await evaluateProjectAuthz(
          repos,
          params.actor,
          effectiveProject,
          {
            resourceType: "task",
            resourceId: task.id,
            resourceVersion: task.version,
            action: "write",
            legacyAllowed: canWriteProjectTasks(role),
          },
        );
        if (!writeAuthz.allowed) {
          await appendOutbox(repos, {
            workspaceId: task.workspaceId,
            projectId: effectiveProject.id,
            eventType: "task.custom_fields.update",
            action: "task.custom_fields.update",
            outcome: "denied",
            actor: params.actor,
            targetType: "task",
            targetId: task.id,
            reasonCode: writeAuthz.deniedByDualEnforcement
              ? "ACCESSKIT_DUAL_DENY"
              : "FORBIDDEN",
            payload: { taskId: task.id, projectId: effectiveProject.id },
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }

        if (rawExpectedVersion === undefined) return fail(400, "VALIDATION_ERROR", "error.validation");
        if (task.version !== rawExpectedVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", {
            currentVersion: task.version,
          });
        }

        const nowIso = deps.clock.now().toISOString();
        const resolved = await resolveStatusInput(repos, effectiveProject.id, undefined, rawValues);
        if (!resolved) return fail(400, "VALIDATION_ERROR", "error.validation");
        // No writes here. The normal status update must reacquire project then
        // task locks, enforce OCC and emit one status event for rules/followers.
        if (resolved.fieldId) return { ok: true, data: { workflowTask: task.id, version: task.version } };
        const beforeHydrated = await hydrateTasksCustomFieldsInTx(repos, [
          { id: task.id, effectiveProjectId: effectiveProject.id },
        ]);
        const beforeCustomFields: Record<string, CustomFieldValue> =
          beforeHydrated.get(task.id) ?? {};

        const applied = await applyTaskCustomFieldsInTx(repos, {
          workspaceId: task.workspaceId,
          projectId: effectiveProject.id,
          taskId: task.id,
          updatedBy: params.actor.userId,
          values: resolved.values,
          enforceAllRequired: false,
          nowIso,
        });
        if (!applied.ok) {
          throw new RollbackWorkResultError(applied.failure);
        }

        const updatedTask = await repos.tasks.update(task.id, {
          updatedAt: nowIso,
        });
        const hydrated = await hydrateTasksCustomFieldsInTx(repos, [
          { id: task.id, effectiveProjectId: effectiveProject.id },
        ]);
        const finalValues: Record<string, CustomFieldValue> =
          hydrated.get(task.id) ?? {};
        const changedFieldIds = Object.keys(rawValues).filter(
          (fieldId) =>
            !areCustomFieldValuesEqual(
              beforeCustomFields[fieldId] ?? null,
              finalValues[fieldId] ?? null,
            ),
        );
        const referenceDate = await resolveWorkspaceReferenceDate(
          repos,
          task.workspaceId,
          nowIso,
        );

        await appendOutbox(repos, {
          workspaceId: task.workspaceId,
          projectId: effectiveProject.id,
          eventType: "task.custom_fields.updated",
          action: "task.custom_fields.update",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "task",
          targetId: task.id,
          reasonCode: null,
          payload: {
            taskId: task.id,
            projectId: effectiveProject.id,
            taskVersion: updatedTask?.version ?? task.version,
            statusId: updatedTask ? updatedTask.statusId : task.statusId,
            assigneeId: updatedTask?.assigneeId ?? task.assigneeId,
            fieldIds: Object.keys(rawValues),
            changedFieldIds,
            beforeCustomFields,
            afterCustomFields: finalValues,
            referenceDate,
          },
        });

        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            taskId: task.id,
            taskVersion: updatedTask?.version ?? task.version,
            customFields: finalValues,
          },
        };
      });
      if (!result.ok) return result;
      if (!("workflowTask" in result.data)) return { ok: true, data: result.data };
      const updated = await updateTask(params.actor, result.data.workflowTask, {
        expectedVersion: result.data.version, customFields: rawValues as Record<string, CustomFieldValue | null>,
      }, { workspaceId: params.workspaceId });
      if (!updated.ok) return updated;
      const { task } = updated.data;
      return { ok: true, data: { contractVersion: CONTRACT_VERSION, taskId: task.id,
        taskVersion: task.version, customFields: task.customFields ?? {} } };
    },

    async listWorkspaceCustomFields(params: {
      actor: AuditActorContext;
      workspaceId: string;
    }): Promise<WorkUseCaseResult<WorkspaceCustomFieldListResponse>> {
      if (!params.actor.userId || !isValidEntityId("wks", params.workspaceId)) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = params.workspaceId as WorkspaceId;
      return trackedUow.runReadOnly(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          params.actor.userId!,
        );
        if (!membership) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const libFields = await repos.customFields.listWorkspaceLibrary(workspaceId);
        const dtos: WorkspaceCustomFieldDto[] = [];
        const allProjects = await repos.projects.listByWorkspace(workspaceId, {
          includeArchived: true,
        });
        const readableProjectIds = new Set<ProjectId>();
        for (const p of allProjects) {
          const ctxRole = await resolveActorProjectContext(
            repos,
            params.actor.userId!,
            p,
          );
          if (ctxRole && canReadProject(ctxRole.role)) {
            readableProjectIds.add(p.id);
          }
        }
        for (const lib of libFields) {
          const links = await repos.customFields.listProjectLinksByLibraryFieldId(lib.id);
          const visibleLinks = links.filter((l) => readableProjectIds.has(l.projectId));
          dtos.push(toWorkspaceCustomFieldDto(lib, visibleLinks.length));
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            workspaceId,
            fields: dtos,
          },
        };
      });
    },

    async getWorkspaceCustomFieldImpact(params: {
      actor: AuditActorContext;
      workspaceId: string;
      libraryFieldId: string;
    }): Promise<WorkUseCaseResult<WorkspaceCustomFieldImpactResponse>> {
      if (
        !params.actor.userId ||
        !isValidEntityId("wks", params.workspaceId) ||
        !isValidEntityId("wcf", params.libraryFieldId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = params.workspaceId as WorkspaceId;
      const libraryFieldId = params.libraryFieldId as WorkspaceCustomFieldId;
      return trackedUow.runReadOnly(async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          params.actor.userId!,
        );
        if (!membership || membership.role !== "admin") {
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const lib = await repos.customFields.findWorkspaceLibraryById(libraryFieldId);
        if (!lib || lib.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const links = await repos.customFields.listProjectLinksByLibraryFieldId(lib.id);
        const linkedProjects: WorkspaceCustomFieldUsageDto[] = [];
        let totalValueCount = 0;
        let automationRuleCount = 0;
        for (const link of links) {
          const project = await repos.projects.findById(link.projectId);
          if (!project) continue;
          const ctxRole = await resolveActorProjectContext(
            repos,
            params.actor.userId!,
            project,
          );
          if (!ctxRole || !canReadProject(ctxRole.role)) continue;
          const valueCount = await repos.customFields.countValuesByFieldId(link.id);
          totalValueCount += valueCount;
          const rules = await repos.automation.rules(project.id);
          automationRuleCount += rules.filter(
            (r) =>
              r.enabled &&
              extractRuleCustomFieldRefs(r.definition).fieldIds.includes(link.id),
          ).length;
          linkedProjects.push({
            projectId: project.id,
            projectName: project.name,
            fieldId: link.id,
            valueCount,
          });
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            field: toWorkspaceCustomFieldDto(lib, linkedProjects.length),
            linkedProjects,
            totalLinkedProjects: links.length,
            totalValueCount,
            automationRuleCount,
          },
        };
      });
    },

    async createWorkspaceCustomField(params: {
      actor: AuditActorContext;
      workspaceId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<WorkspaceCustomFieldResponse>> {
      if (
        !params.actor.userId ||
        !isValidEntityId("wks", params.workspaceId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(params.input) ||
        hasUnexpectedKeys(params.input, ALLOWED_WS_CREATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const name = validateCustomFieldName(params.input.name);
      const description = validateCustomFieldDescription(params.input.description);
      if (name === null || description === null || !isCustomFieldType(params.input.fieldType)) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const fieldType = params.input.fieldType;
      const unitRes = validateCustomFieldUnit(fieldType, params.input.unit);
      if (!unitRes.ok) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      if (
        params.input.required !== undefined &&
        typeof params.input.required !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const required = params.input.required ?? false;
      let options: CustomFieldDefinitionRecord["options"] = [];
      if (fieldType === "single_select" || fieldType === "multi_select") {
        const optResult = validateCustomFieldOptions(params.input.options, () =>
          deps.idGenerator.next("cfo"),
        );
        if (
          !optResult.ok ||
          optResult.options.some((o) => o.archived) ||
          (required && !optResult.options.some((o) => !o.archived))
        ) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        options = optResult.options;
      } else if (params.input.options !== undefined) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }

      const workspaceId = params.workspaceId as WorkspaceId;
      return runWorkTx(trackedUow, async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          params.actor.userId!,
        );
        if (!membership || membership.role !== "admin") {
          if (membership) await appendOutbox(repos, {
            workspaceId, projectId: null, actor: params.actor,
            eventType: "workspace.custom_field.create.denied", action: "workspace.custom_field.create", outcome: "denied",
            targetType: "workspace", targetId: workspaceId, reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const nowIso = deps.clock.now().toISOString();
        const created = await repos.customFields.createWorkspaceLibrary({
          id: deps.idGenerator.next("wcf"),
          workspaceId,
          name,
          description,
          fieldType,
          unit: unitRes.unit,
          required,
          options,
          version: 1,
          createdAt: nowIso,
          updatedAt: nowIso,
        });
        if (created === "duplicate_name") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.customFieldDuplicateName"),
          );
        }
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.custom_field.created",
          action: "workspace.custom_field.create",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "workspace",
          targetId: created.id,
          reasonCode: null,
          payload: {
            libraryFieldId: created.id,
            fieldType: created.fieldType,
            unit: created.unit,
          },
        });
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            field: toWorkspaceCustomFieldDto(created, 0),
          },
        };
      });
    },

    async updateWorkspaceCustomField(params: {
      actor: AuditActorContext;
      workspaceId: string;
      libraryFieldId: string;
      input: unknown;
    }): Promise<WorkUseCaseResult<WorkspaceCustomFieldResponse>> {
      if (
        !params.actor.userId ||
        !isValidEntityId("wks", params.workspaceId) ||
        !isValidEntityId("wcf", params.libraryFieldId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      if (
        !isPlainObject(params.input) ||
        hasUnexpectedKeys(params.input, ALLOWED_WS_UPDATE_KEYS)
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const rawExpected = params.input.expectedVersion;
      if (
        typeof rawExpected !== "number" ||
        !Number.isInteger(rawExpected) ||
        rawExpected < 1
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const namePatch =
        params.input.name !== undefined
          ? validateCustomFieldName(params.input.name)
          : undefined;
      if (namePatch === null) return fail(400, "VALIDATION_ERROR", "error.validation");
      const descPatch =
        params.input.description !== undefined
          ? validateCustomFieldDescription(params.input.description)
          : undefined;
      if (descPatch === null) return fail(400, "VALIDATION_ERROR", "error.validation");
      if (
        params.input.required !== undefined &&
        typeof params.input.required !== "boolean"
      ) {
        return fail(400, "VALIDATION_ERROR", "error.validation");
      }
      const requiredPatch = params.input.required as boolean | undefined;

      const rawInputObj = params.input as Record<string, unknown>;
      const workspaceId = params.workspaceId as WorkspaceId;
      const libraryFieldId = params.libraryFieldId as WorkspaceCustomFieldId;
      return runWorkTx(trackedUow, async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          params.actor.userId!,
        );
        if (!membership || membership.role !== "admin") {
          if (membership) await appendOutbox(repos, {
            workspaceId, projectId: null, actor: params.actor,
            eventType: "workspace.custom_field.update.denied", action: "workspace.custom_field.update", outcome: "denied",
            targetType: "workspace", targetId: workspaceId, reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const existing = await repos.customFields.findWorkspaceLibraryById(libraryFieldId, {
          forUpdate: true,
        });
        if (!existing || existing.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        let unitPatch: string | null | undefined;
        if (rawInputObj.unit !== undefined) {
          const unitRes = validateCustomFieldUnit(existing.fieldType, rawInputObj.unit);
          if (!unitRes.ok) return fail(400, "VALIDATION_ERROR", "error.validation");
          unitPatch = unitRes.unit;
        }
        let optionsPatch: CustomFieldDefinitionRecord["options"] | undefined;
        let removedOptionIds: CustomFieldOptionId[] = [];
        if (rawInputObj.options !== undefined) {
          if (
            existing.fieldType !== "single_select" &&
            existing.fieldType !== "multi_select"
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
          const optResult = validateCustomFieldOptions(
            rawInputObj.options,
            () => deps.idGenerator.next("cfo"),
            existing.options,
          );
          if (!optResult.ok) return fail(400, "VALIDATION_ERROR", "error.validation");
          optionsPatch = optResult.options;
          const nextIds = new Set(optionsPatch.map((o) => o.id));
          removedOptionIds = existing.options
            .map((o) => o.id)
            .filter((id) => !nextIds.has(id));
        }

        const links = await repos.customFields.listProjectLinksByLibraryFieldId(
          existing.id,
          { forUpdate: true },
        );
        if (
          existing.fieldType === "single_select" ||
          existing.fieldType === "multi_select"
        ) {
          const effectiveOptions = optionsPatch ?? existing.options;
          const effectiveRequired = requiredPatch ?? existing.required;
          const anyProjectRequired = links.some(
            (l) => l.deletedAt === null && l.required,
          );
          if (
            (effectiveRequired || anyProjectRequired) &&
            !effectiveOptions.some((o) => !o.archived)
          ) {
            return fail(400, "VALIDATION_ERROR", "error.validation");
          }
        }
        if (removedOptionIds.length > 0) {
          const removedSet = new Set(removedOptionIds);
          for (const link of links) {
            const rules = await repos.automation.rules(link.projectId);
            const blocked = rules.some(
              (r) =>
                r.enabled &&
                extractRuleCustomFieldRefs(r.definition).optionRefs.some(
                  (ref) => ref.fieldId === link.id && removedSet.has(ref.optionId),
                ),
            );
            if (blocked) {
              return fail(409, "CONFLICT", "error.customFieldOptionUsedByAutomation");
            }
          }
        }

        const nowIso = deps.clock.now().toISOString();
        const updated = await repos.customFields.updateWorkspaceLibrary(existing.id, {
          expectedVersion: rawExpected,
          ...(namePatch !== undefined ? { name: namePatch } : {}),
          ...(descPatch !== undefined ? { description: descPatch } : {}),
          ...(unitPatch !== undefined ? { unit: unitPatch } : {}),
          ...(requiredPatch !== undefined ? { required: requiredPatch } : {}),
          ...(optionsPatch !== undefined ? { options: optionsPatch } : {}),
          updatedAt: nowIso,
        });
        if (updated.kind === "not_found") return fail(404, "NOT_FOUND", "error.notFound");
        if (updated.kind === "version_conflict") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", { currentVersion: existing.version }),
          );
        }
        if (updated.kind === "duplicate_name") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.customFieldDuplicateName"),
          );
        }

        const synced = await repos.customFields.syncProjectDefinitionsFromLibrary(
          existing.id,
          {
            name: updated.field.name,
            description: updated.field.description,
            unit: updated.field.unit,
            options: updated.field.options,
          },
          nowIso,
        );
        if (synced === "duplicate_name") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.customFieldDuplicateName"),
          );
        }
        if (removedOptionIds.length > 0) {
          for (const link of links) {
            await repos.customFields.deleteOptionValuesForRemovedOptions(
              link.id,
              removedOptionIds,
              nowIso,
            );
          }
        }
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.custom_field.updated",
          action: "workspace.custom_field.update",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "workspace",
          targetId: existing.id,
          reasonCode: null,
          payload: { libraryFieldId: existing.id, syncedProjectCount: links.length },
        });
        for (const link of links) {
          if (link.deletedAt !== null) continue;
          await appendOutbox(repos, {
            workspaceId,
            projectId: link.projectId,
            eventType: "project.custom_field.updated",
            action: "project.custom_field.update",
            outcome: "succeeded",
            actor: params.actor,
            targetType: "project",
            targetId: link.id,
            reasonCode: null,
            payload: {
              projectId: link.projectId,
              fieldId: link.id,
              libraryFieldId: existing.id,
            },
          });
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            field: toWorkspaceCustomFieldDto(updated.field, links.length),
          },
        };
      });
    },

    async deleteWorkspaceCustomField(params: {
      actor: AuditActorContext;
      workspaceId: string;
      libraryFieldId: string;
      expectedVersion?: number;
      unlinkProjects?: boolean;
    }): Promise<WorkUseCaseResult<WorkspaceCustomFieldResponse>> {
      if (
        !params.actor.userId ||
        !isValidEntityId("wks", params.workspaceId) ||
        !isValidEntityId("wcf", params.libraryFieldId)
      ) {
        return fail(404, "NOT_FOUND", "error.notFound");
      }
      const workspaceId = params.workspaceId as WorkspaceId;
      const libraryFieldId = params.libraryFieldId as WorkspaceCustomFieldId;
      return runWorkTx(trackedUow, async (repos) => {
        const membership = await repos.memberships.findByWorkspaceAndUser(
          workspaceId,
          params.actor.userId!,
        );
        if (!membership || membership.role !== "admin") {
          if (membership) await appendOutbox(repos, {
            workspaceId, projectId: null, actor: params.actor,
            eventType: "workspace.custom_field.delete.denied", action: "workspace.custom_field.delete", outcome: "denied",
            targetType: "workspace", targetId: workspaceId, reasonCode: "FORBIDDEN", payload: {},
          });
          return fail(403, "FORBIDDEN", "error.forbidden");
        }
        const existing = await repos.customFields.findWorkspaceLibraryById(libraryFieldId, {
          forUpdate: true,
        });
        if (!existing || existing.workspaceId !== workspaceId) {
          return fail(404, "NOT_FOUND", "error.notFound");
        }
        const targetVersion = params.expectedVersion;
        if (targetVersion === undefined || !Number.isSafeInteger(targetVersion) || targetVersion < 1) {
          return fail(400, "VALIDATION_ERROR", "error.validation");
        }
        if (existing.version !== targetVersion) {
          return fail(409, "VERSION_CONFLICT", "error.versionConflict", { currentVersion: existing.version });
        }
        const links = await repos.customFields.listProjectLinksByLibraryFieldId(
          existing.id,
          { forUpdate: true },
        );
        if (links.length > 0 && !params.unlinkProjects) {
          return fail(409, "CONFLICT", "error.customFieldLibraryInUse", {
            details: { linkedProjectCount: links.length },
          });
        }
        const nowIso = deps.clock.now().toISOString();
        if (links.length > 0) {
          await repos.customFields.unlinkProjectDefinitionsByLibraryFieldId(
            existing.id,
            nowIso,
          );
        }
        const deleted = await repos.customFields.softDeleteWorkspaceLibrary(
          existing.id,
          targetVersion,
          nowIso,
        );
        if (deleted.kind === "not_found") {
          throw new RollbackWorkResultError(fail(404, "NOT_FOUND", "error.notFound"));
        }
        if (deleted.kind === "version_conflict") {
          throw new RollbackWorkResultError(
            fail(409, "VERSION_CONFLICT", "error.versionConflict", { currentVersion: existing.version }),
          );
        }
        if (deleted.kind !== "updated") {
          throw new RollbackWorkResultError(
            fail(409, "CONFLICT", "error.conflict", { currentVersion: existing.version }),
          );
        }
        await appendOutbox(repos, {
          workspaceId,
          projectId: null,
          eventType: "workspace.custom_field.deleted",
          action: "workspace.custom_field.delete",
          outcome: "succeeded",
          actor: params.actor,
          targetType: "workspace",
          targetId: existing.id,
          reasonCode: null,
          payload: { libraryFieldId: existing.id, unlinkedCount: links.length },
        });
        for (const link of links) {
          await appendOutbox(repos, {
            workspaceId,
            projectId: link.projectId,
            eventType: "project.custom_field.updated",
            action: "project.custom_field.update",
            outcome: "succeeded",
            actor: params.actor,
            targetType: "project",
            targetId: link.id,
            reasonCode: null,
            payload: {
              projectId: link.projectId,
              fieldId: link.id,
              libraryFieldId: existing.id,
            },
          });
        }
        return {
          ok: true,
          data: {
            contractVersion: CONTRACT_VERSION,
            field: toWorkspaceCustomFieldDto(deleted.field, 0),
          },
        };
      });
    },
  };
}
