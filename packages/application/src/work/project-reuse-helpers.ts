import {
  applyRelativeOffsetDays,
  computeProjectAnchorDate,
  computeRelativeOffsetDays,
  conditionNodeContainsUserId,
  decodeAndSanitizeAutomationRule,
  encodeAutomationRuleForTemplate,
  encodeViewTabLayoutForTemplate,
  planCustomFieldAdoption,
  PROJECT_REUSE_EXCLUDED_ITEMS,
  remapSharedTabLayout,
  remapViewTabFilters,
  remapViewTabLayout,
  sanitizeTemplateCustomFieldValue,
  validateTemplateDependencyGraph,
  type CustomFieldId,
  type CustomFieldOptionDefinition,
  type CustomFieldOptionId,
  type CustomFieldValue,
  type ProjectId,
  type ProjectReuseWarning,
  type ProjectTabLayout,
  type ProjectTemplateAutomationSpec,
  type ProjectTemplateCustomFieldSpec,
  type ProjectTemplateDependencySpec,
  type ProjectTemplateViewTabSpec,
  type SectionId,
  type StatusId,
  type TaskPublicId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import type {
  ProjectReuseCountsDto,
  ProjectReuseWarningDto,
} from "@prood/contracts";
import type {
  AuditActorContext,
} from "@prood/domain";
import type {
  CustomFieldDefinitionRecord,
  IdGenerator,
  TaskCustomFieldValueRecord,
  TaskRecord,
  TransactionRepositories,
} from "../index.js";
import { parseRule } from "../automation.js";
import type { WorkRuntime } from "./shared.js";

export function extractRawValueFromRecord(
  fieldType: CustomFieldDefinitionRecord["fieldType"],
  rec: TaskCustomFieldValueRecord,
): CustomFieldValue | undefined {
  switch (fieldType) {
    case "text":
      return rec.textValue ?? undefined;
    case "number":
      return rec.numberValue ?? undefined;
    case "date":
      return rec.dateValue ?? undefined;
    case "boolean":
      return rec.boolValue ?? undefined;
    case "single_select":
      return rec.optionId ?? undefined;
    case "multi_select":
      return rec.multiOptionIds && rec.multiOptionIds.length > 0
        ? [...rec.multiOptionIds]
        : undefined;
    case "user":
      return undefined; // Never copy specific user values in reuse flows
  }
}

export function isAutomationRuleSensitive(def: Record<string, unknown>): boolean {
  if (def.httpRequest && typeof def.httpRequest === "object") {
    if ((def.httpRequest as Record<string, unknown>).credentialRef !== undefined) {
      return true;
    }
  }
  if (def.when === "assignee.changed" && (typeof def.from === "string" || typeof def.to === "string")) {
    return true;
  }
  if (def.action && typeof def.action === "object") {
    const a = def.action as Record<string, unknown>;
    if (a.field === "assigneeId" && typeof a.value === "string") return true;
  }
  if (Array.isArray(def.extraActions)) {
    for (const raw of def.extraActions) {
      if (!raw || typeof raw !== "object") continue;
      const e = raw as Record<string, unknown>;
      if (e.type === "request_approval") return true;
      if (e.type === "set_assignee" && typeof e.assigneeId === "string") return true;
      if (e.type === "notify_user" && typeof e.recipient === "string" && e.recipient !== "assignee") {
        return true;
      }
    }
  }
  if (def.conditions && conditionNodeContainsUserId(def.conditions)) {
    return true;
  }
  return false;
}

export async function buildProjectReusePreviewInTx(
  repos: TransactionRepositories,
  actorUserId: UserId | null,
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  collectProjectTasksInTx?: (
    repos: TransactionRepositories,
    projectId: ProjectId,
  ) => Promise<TaskRecord[]>,
): Promise<{
  counts: ProjectReuseCountsDto;
  excludedItems: string[];
  warnings: ProjectReuseWarningDto[];
}> {
  const [statuses, sections, allTasks, tabs, customFields, rules] =
    await Promise.all([
      repos.statuses.listByProject(projectId),
      repos.sections.listByProject(projectId),
      collectProjectTasksInTx
        ? collectProjectTasksInTx(repos, projectId)
        : repos.tasks.listByProject(projectId),
      repos.projectViewTabs.listByProject(projectId),
      repos.customFields.listDefinitionsByProject(projectId),
      repos.automation.rules(projectId),
    ]);

  const activeTasks = allTasks.filter((t) => t.deletedAt === null);
  const activeTaskIds = new Set(activeTasks.map((t) => t.id));
  const topTasks = activeTasks.filter((t) => !t.parentTaskId || !activeTaskIds.has(t.parentTaskId));
  const subtasksCount = activeTasks.length - topTasks.length;

  let dependenciesCount = 0;
  let externalDependencyCount = 0;
  if (activeTasks.length > 0) {
    const deps = await repos.taskDependencies.listByTaskIds(
      workspaceId,
      Array.from(activeTaskIds),
    );
    for (const d of deps) {
      if (activeTaskIds.has(d.blockerTaskId) && activeTaskIds.has(d.blockedTaskId)) {
        dependenciesCount += 1;
      } else {
        externalDependencyCount += 1;
      }
    }
  }

  let hasSharedTabLayout = false;
  if (actorUserId) {
    const layouts = await repos.projectViewTabs.readLayouts(projectId, actorUserId);
    hasSharedTabLayout = layouts.shared !== null;
  }

  const activeFields = customFields.filter((f) => f.deletedAt === null);
  const libraryLinkedFieldsCount = activeFields.filter((f) => Boolean(f.libraryFieldId)).length;
  const sensitiveAutomationCount = rules.filter((r) =>
    isAutomationRuleSensitive(r.definition as unknown as Record<string, unknown>),
  ).length;

  const warnings: ProjectReuseWarningDto[] = [];
  if (externalDependencyCount > 0) {
    warnings.push({
      code: "external_dependencies_excluded",
      message: `${externalDependencyCount} cross-project dependency link(s) will be excluded.`,
    });
  }
  if (rules.length > 0) {
    warnings.push({
      code: "automations_require_reapproval",
      message: `${rules.length} automation rule(s) will be copied paused and must be reviewed and enabled before running.`,
    });
  }
  if (sensitiveAutomationCount > 0) {
    warnings.push({
      code: "sensitive_automation_refs_stripped",
      message: `${sensitiveAutomationCount} automation rule(s) contain user, approval, or HTTP credential references that will be stripped.`,
    });
  }

  return {
    counts: {
      statusesCount: statuses.length,
      sectionsCount: sections.length,
      tasksCount: topTasks.length,
      subtasksCount,
      dependenciesCount,
      viewTabsCount: tabs.length,
      hasSharedTabLayout,
      customFieldsCount: activeFields.length,
      libraryLinkedFieldsCount,
      automationRulesCount: rules.length,
      sensitiveAutomationCount,
    },
    excludedItems: [...PROJECT_REUSE_EXCLUDED_ITEMS],
    warnings,
  };
}

export interface CapturedProjectReuseExtras {
  statusKeyById: Map<string, string>;
  sectionKeyById: Map<string, string>;
  fieldKeyById: Map<string, string>;
  optionKeyById: Map<string, string>;
  customFields: ProjectTemplateCustomFieldSpec[];
  viewTabs: ProjectTemplateViewTabSpec[];
  sharedTabLayout: ProjectTabLayout | null;
  dependencies: ProjectTemplateDependencySpec[];
  automations: ProjectTemplateAutomationSpec[];
  anchorDate: string;
  taskValuesByTaskId: Map<string, Record<string, CustomFieldValue>>;
  warnings: ProjectReuseWarning[];
}

export async function captureProjectReuseExtrasInTx(
  repos: TransactionRepositories,
  actorUserId: UserId | null,
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  statuses: ReadonlyArray<{ id: StatusId; name: string; fieldId?: CustomFieldId }>,
  sections: ReadonlyArray<{ id: SectionId; name: string }>,
  activeTasks: ReadonlyArray<TaskRecord>,
  taskKeyById: ReadonlyMap<string, string>,
  fallbackBaseDate: string,
  opts: {
    includeCustomFields: boolean;
    includeViewTabs: boolean;
    includeDependencies: boolean;
    includeAutomations: boolean;
    useUniqueSectionKeys?: boolean;
    useUniqueStatusKeys?: boolean;
    canonicalStatusKeyById?: ReadonlyMap<string, string>;
    canonicalSectionKeyById?: ReadonlyMap<string, string>;
  },
): Promise<CapturedProjectReuseExtras> {
  const warnings: ProjectReuseWarning[] = [];
  const statusKeyById = new Map<string, string>();
  for (const s of statuses) {
    statusKeyById.set(
      s.id,
      opts.useUniqueStatusKeys ? `st:${s.id}` : `st:${s.name.toLowerCase()}`,
    );
  }
  if (opts.canonicalStatusKeyById) {
    for (const [id, key] of opts.canonicalStatusKeyById) {
      statusKeyById.set(id, key);
    }
  }

  const sectionKeyById = new Map<string, string>();
  for (const s of sections) {
    sectionKeyById.set(
      s.id,
      opts.useUniqueSectionKeys ? `sec:${s.id}` : `sec:${s.name.toLowerCase()}`,
    );
  }
  if (opts.canonicalSectionKeyById) {
    for (const [id, key] of opts.canonicalSectionKeyById) {
      sectionKeyById.set(id, key);
    }
  }

  const fieldKeyById = new Map<string, string>();
  const optionKeyById = new Map<string, string>();
  const customFields: ProjectTemplateCustomFieldSpec[] = [];
  const taskValuesByTaskId = new Map<string, Record<string, CustomFieldValue>>();

  if (opts.includeCustomFields) {
    const defs = (await repos.customFields.listDefinitionsByProject(projectId)).filter(
      (f) => f.deletedAt === null,
    );
    const defById = new Map(defs.map((d) => [d.id, d]));
    for (let i = 0; i < defs.length; i += 1) {
      const def = defs[i]!;
      const fKey = `cf:${def.id}`;
      fieldKeyById.set(def.id, fKey);
      const optSpecs: ProjectTemplateCustomFieldSpec["options"] = [];
      for (let j = 0; j < def.options.length; j += 1) {
        const opt = def.options[j]!;
        const oKey = `cfo:${opt.id}`;
        optionKeyById.set(opt.id, oKey);
        optSpecs.push({
          key: oKey,
          label: opt.label,
          color: opt.color,
          archived: opt.archived,
          position: opt.position,
          ...(def.libraryFieldId ? { libraryOptionId: opt.id } : {}),
        });
      }
      customFields.push({
        key: fKey,
        name: def.name,
        description: def.description,
        fieldType: def.fieldType,
        unit: def.unit ?? null,
        required: def.required,
        libraryFieldId: def.libraryFieldId ?? null,
        options: optSpecs,
      });
    }

    if (activeTasks.length > 0 && defs.length > 0) {
      const values = await repos.customFields.listValuesByTaskIds(
        activeTasks.map((t) => t.id),
      );
      for (const v of values) {
        const def = defById.get(v.fieldId);
        const fKey = fieldKeyById.get(v.fieldId);
        if (!def || !fKey) continue;
        const rawVal = extractRawValueFromRecord(def.fieldType, v);
        if (rawVal === undefined) continue;
        let encodedVal: CustomFieldValue | undefined = rawVal;
        if (def.fieldType === "single_select" && typeof rawVal === "string") {
          encodedVal = optionKeyById.get(rawVal);
        } else if (def.fieldType === "multi_select" && Array.isArray(rawVal)) {
          const mapped = rawVal
            .map((id) => optionKeyById.get(id))
            .filter((id): id is CustomFieldOptionId => Boolean(id));
          encodedVal = mapped.length > 0 ? mapped : undefined;
        }
        if (encodedVal === undefined) continue;
        const bucket = taskValuesByTaskId.get(v.taskId) ?? {};
        bucket[fKey] = encodedVal;
        taskValuesByTaskId.set(v.taskId, bucket);
      }
    }
  }

  const viewTabs: ProjectTemplateViewTabSpec[] = [];
  let sharedTabLayout: ProjectTabLayout | null = null;
  if (opts.includeViewTabs) {
    const tabKeyById = new Map<string, string>();
    const rawTabs = await repos.projectViewTabs.listByProject(projectId);
    for (let i = 0; i < rawTabs.length; i += 1) {
      const tab = rawTabs[i]!;
      const tKey = `tab_${i + 1}`;
      tabKeyById.set(tab.id, tKey);
      const rawFilters = (tab.filters ?? {}) as Record<string, unknown>;
      const encodedFilters = remapViewTabFilters(rawFilters, {
        statusMap: statusKeyById as unknown as ReadonlyMap<string, StatusId>,
        sectionMap: sectionKeyById as unknown as ReadonlyMap<string, SectionId>,
        fieldMap: fieldKeyById as unknown as ReadonlyMap<string, CustomFieldId>,
        optionMap: optionKeyById as unknown as ReadonlyMap<string, CustomFieldOptionId>,
      });
      // Status definitions travel separately from ordinary custom fields.
      // Carry the role symbolically so a clone never retains the source ID.
      const statusBoard = tab.viewKind === "board" && tab.layout.groupBy === "custom_field" &&
        !!tab.layout.groupByFieldId && tab.layout.groupByFieldId === statuses[0]?.fieldId;
      const statusRows = tab.viewKind === "board" && tab.layout.subGroupBy === "custom_field" &&
        !!tab.layout.subGroupByFieldId && tab.layout.subGroupByFieldId === statuses[0]?.fieldId;
      const encodedLayout = encodeViewTabLayoutForTemplate({
        ...tab.layout,
        ...(statusBoard && { groupBy: "status", groupByFieldId: null }),
        ...(statusRows && { subGroupBy: "status", subGroupByFieldId: null }),
      }, fieldKeyById);
      if (tab.viewKind === "board" && tab.layout.groupBy === "custom_field" &&
          !statusBoard && !encodedLayout.groupByFieldId) {
        encodedLayout.groupBy = "custom_field";
      }
      viewTabs.push({
        key: tKey,
        name: tab.name,
        viewKind: tab.viewKind,
        icon: tab.icon,
        position: tab.position,
        isDefault: tab.isDefault,
        filters: encodedFilters,
        layout: encodedLayout,
      });
    }

    if (actorUserId) {
      const layouts = await repos.projectViewTabs.readLayouts(projectId, actorUserId);
      if (layouts.shared) {
        sharedTabLayout = {
          order: layouts.shared.order.map((k) => tabKeyById.get(k) ?? k),
          hidden: layouts.shared.hidden.map((k) => tabKeyById.get(k) ?? k),
          defaultKey: layouts.shared.defaultKey
            ? (tabKeyById.get(layouts.shared.defaultKey) ?? layouts.shared.defaultKey)
            : null,
        };
      }
    }
  }

  const dependencies: ProjectTemplateDependencySpec[] = [];
  if (opts.includeDependencies && activeTasks.length > 0) {
    const rawDeps = await repos.taskDependencies.listByTaskIds(
      workspaceId,
      activeTasks.map((t) => t.id),
    );
    const seen = new Set<string>();
    for (const d of rawDeps) {
      const blockerKey = taskKeyById.get(d.blockerTaskId);
      const blockedKey = taskKeyById.get(d.blockedTaskId);
      if (!blockerKey || !blockedKey || blockerKey === blockedKey) {
        warnings.push({
          code: "external_dependency_skipped",
          message: "Skipped dependency pointing outside this project.",
        });
        continue;
      }
      const pair = `${blockerKey}->${blockedKey}`;
      if (seen.has(pair)) continue;
      seen.add(pair);
      dependencies.push({ blockerKey, blockedKey });
    }
  }

  const automations: ProjectTemplateAutomationSpec[] = [];
  if (opts.includeAutomations) {
    const rules = await repos.automation.rules(projectId);
    for (const r of rules) {
      const encoded = encodeAutomationRuleForTemplate(
        r.definition as unknown as Record<string, unknown>,
        {
          statusKeyById,
          sectionKeyById,
          fieldKeyById,
          optionKeyById,
        },
      );
      if (!encoded.ok) {
        warnings.push({
          code: "automation_skipped_unresolved_ref",
          target: r.rule,
          message: `Skipped rule "${r.rule}" (${encoded.reason}).`,
        });
        continue;
      }
      automations.push({
        ruleKey: r.rule,
        definition: encoded.definition,
        requiresReapproval: true,
        strippedSensitiveRefs: encoded.strippedSensitiveRefs,
      });
    }
  }

  const anchorDate = computeProjectAnchorDate(activeTasks, fallbackBaseDate);

  return {
    statusKeyById,
    sectionKeyById,
    fieldKeyById,
    optionKeyById,
    customFields,
    viewTabs,
    sharedTabLayout,
    dependencies,
    automations,
    anchorDate,
    taskValuesByTaskId,
    warnings,
  };
}

export async function instantiateCustomFieldsInTx(
  repos: TransactionRepositories,
  idGenerator: IdGenerator,
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  specs: readonly ProjectTemplateCustomFieldSpec[],
  nowIso: string,
): Promise<{
  fieldIdByKey: Map<string, CustomFieldId>;
  optionIdByKey: Map<string, CustomFieldOptionId>;
  fieldTypeByKey: Map<string, CustomFieldDefinitionRecord["fieldType"]>;
  createdCount: number;
  linkedLibraryCount: number;
  warnings: ProjectReuseWarning[];
}> {
  const fieldIdByKey = new Map<string, CustomFieldId>();
  const optionIdByKey = new Map<string, CustomFieldOptionId>();
  const fieldTypeByKey = new Map<string, CustomFieldDefinitionRecord["fieldType"]>();
  const warnings: ProjectReuseWarning[] = [];
  if (specs.length === 0) {
    return {
      fieldIdByKey,
      optionIdByKey,
      fieldTypeByKey,
      createdCount: 0,
      linkedLibraryCount: 0,
      warnings,
    };
  }

  const activeLibrary = await repos.customFields.listWorkspaceLibrary(workspaceId);
  const libById = new Map(activeLibrary.map((f) => [f.id, f]));
  const plan = planCustomFieldAdoption(specs, activeLibrary);
  let createdCount = 0;
  let linkedLibraryCount = 0;

  for (let i = 0; i < plan.length; i += 1) {
    const item = plan[i]!;
    if (item.warning) warnings.push(item.warning);

    let lib = item.adoptLibraryFieldId
      ? libById.get(item.adoptLibraryFieldId)
      : undefined;

    let options: CustomFieldOptionDefinition[];
    if (lib) {
      const matchedMap = new Map<string, CustomFieldOptionId>();
      let allMatched = true;
      for (const optSpec of item.spec.options) {
        const matchedById = optSpec.libraryOptionId
          ? lib.options.find((lo) => lo.id === optSpec.libraryOptionId)
          : undefined;
        const matched =
          matchedById ??
          lib.options.find(
            (lo) => lo.label.toLowerCase() === optSpec.label.toLowerCase(),
          );
        if (matched) {
          matchedMap.set(optSpec.key, matched.id);
        } else {
          allMatched = false;
          break;
        }
      }
      if (allMatched) {
        options = lib.options.map((o) => ({ ...o }));
        for (const [k, id] of matchedMap) optionIdByKey.set(k, id);
      } else {
        warnings.push({
          code: "custom_field_library_option_mismatch",
          target: item.spec.name,
          message: `Created local field for "${item.resolvedName}" because one or more template options no longer exist in the workspace library.`,
        });
        lib = undefined;
        options = item.spec.options.map((optSpec) => {
          const newOptId = idGenerator.next("cfo");
          optionIdByKey.set(optSpec.key, newOptId);
          return {
            id: newOptId,
            label: optSpec.label,
            color: optSpec.color,
            archived: optSpec.archived,
            position: optSpec.position,
          };
        });
      }
    } else {
      options = item.spec.options.map((optSpec) => {
        const newOptId = idGenerator.next("cfo");
        optionIdByKey.set(optSpec.key, newOptId);
        return {
          id: newOptId,
          label: optSpec.label,
          color: optSpec.color,
          archived: optSpec.archived,
          position: optSpec.position,
        };
      });
    }

    const newFieldId = idGenerator.next("cfd");
    const created = await repos.customFields.createDefinition({
      id: newFieldId,
      workspaceId,
      projectId,
      libraryFieldId: lib ? lib.id : null,
      name: item.resolvedName,
      description: lib ? lib.description : item.spec.description,
      fieldType: item.spec.fieldType,
      unit: lib ? lib.unit : item.spec.unit,
      required: item.spec.required,
      options,
      position: i,
      version: 1,
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    if (created === "duplicate_name") {
      warnings.push({
        code: "custom_field_name_collision",
        target: item.spec.name,
        message: `Skipped duplicate field "${item.resolvedName}".`,
      });
      continue;
    }
    fieldIdByKey.set(item.spec.key, created.id);
    fieldTypeByKey.set(item.spec.key, created.fieldType);
    createdCount += 1;
    if (lib) linkedLibraryCount += 1;
  }

  return {
    fieldIdByKey,
    optionIdByKey,
    fieldTypeByKey,
    createdCount,
    linkedLibraryCount,
    warnings,
  };
}

export async function writeTaskCustomFieldValuesInTx(
  repos: TransactionRepositories,
  actorUserId: UserId | null,
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  taskId: TaskPublicId,
  encodedValues: Record<string, CustomFieldValue> | undefined,
  fieldIdByKey: ReadonlyMap<string, CustomFieldId>,
  optionIdByKey: ReadonlyMap<string, CustomFieldOptionId>,
  fieldTypeByKey: ReadonlyMap<string, CustomFieldDefinitionRecord["fieldType"]>,
  nowIso: string,
): Promise<void> {
  if (!encodedValues) return;
  for (const [fKey, rawVal] of Object.entries(encodedValues)) {
    const fieldId = fieldIdByKey.get(fKey);
    const fieldType = fieldTypeByKey.get(fKey);
    if (!fieldId || !fieldType) continue;
    const sanitized = sanitizeTemplateCustomFieldValue(
      fieldType,
      rawVal,
      optionIdByKey,
    );
    if (sanitized === undefined) continue;
    await repos.customFields.upsertTaskFieldValue({
      updatedBy: actorUserId,
      taskId,
      fieldId,
      workspaceId,
      projectId,
      textValue: fieldType === "text" && typeof sanitized === "string" ? sanitized : null,
      numberValue: fieldType === "number" && typeof sanitized === "number" ? sanitized : null,
      dateValue: fieldType === "date" && typeof sanitized === "string" ? sanitized : null,
      userValue: null,
      boolValue: fieldType === "boolean" && typeof sanitized === "boolean" ? sanitized : null,
      optionId: fieldType === "single_select" && typeof sanitized === "string" ? (sanitized as CustomFieldOptionId) : null,
      multiOptionIds: fieldType === "multi_select" && Array.isArray(sanitized) ? (sanitized as CustomFieldOptionId[]) : null,
      updatedAt: nowIso,
    });
  }
}

export async function instantiateDependenciesInTx(
  repos: TransactionRepositories,
  idGenerator: IdGenerator,
  actorUserId: UserId | null,
  workspaceId: WorkspaceId,
  taskIdByKey: ReadonlyMap<string, TaskPublicId>,
  dependencies: readonly ProjectTemplateDependencySpec[],
  nowIso: string,
): Promise<{
  createdCount: number;
  skippedCount: number;
  warnings: ProjectReuseWarning[];
}> {
  if (dependencies.length === 0) {
    return { createdCount: 0, skippedCount: 0, warnings: [] };
  }
  await repos.taskDependencies.lockWorkspaceGraph?.(workspaceId);
  const { validEdges, skippedMissingRef, skippedCyclic } =
    validateTemplateDependencyGraph(new Set(taskIdByKey.keys()), dependencies);
  const warnings: ProjectReuseWarning[] = [];
  if (skippedMissingRef > 0) {
    warnings.push({
      code: "dependency_missing_ref",
      message: `Skipped ${skippedMissingRef} dependency link(s) with missing task references.`,
    });
  }
  if (skippedCyclic > 0) {
    warnings.push({
      code: "dependency_cycle_skipped",
      message: `Skipped ${skippedCyclic} dependency link(s) that would introduce a cycle.`,
    });
  }
  let createdCount = 0;
  for (const edge of validEdges) {
    const blockerTaskId = taskIdByKey.get(edge.blockerKey);
    const blockedTaskId = taskIdByKey.get(edge.blockedKey);
    if (!blockerTaskId || !blockedTaskId) continue;
    await repos.taskDependencies.create({
      id: idGenerator.next("dep"),
      workspaceId,
      blockerTaskId,
      blockedTaskId,
      createdBy: actorUserId,
      createdAt: nowIso,
    });
    createdCount += 1;
  }
  return {
    createdCount,
    skippedCount: skippedMissingRef + skippedCyclic,
    warnings,
  };
}

export async function instantiateViewTabsAndSharedLayoutInTx(
  repos: TransactionRepositories,
  idGenerator: IdGenerator,
  actorUserId: UserId | null,
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  viewTabs: readonly ProjectTemplateViewTabSpec[],
  sharedTabLayout: ProjectTabLayout | null | undefined,
  maps: {
    statusIdByKey: ReadonlyMap<string, StatusId>;
    sectionIdByKey: ReadonlyMap<string, SectionId>;
    fieldIdByKey: ReadonlyMap<string, CustomFieldId>;
    optionIdByKey: ReadonlyMap<string, CustomFieldOptionId>;
  },
  nowIso: string,
): Promise<{
  createdCount: number;
  copiedSharedTabLayout: boolean;
}> {
  const viewTabIdByKey = new Map<string, string>();
  const createdTabs: Array<{ id: string; isDefault: boolean }> = [];
  let createdCount = 0;
  const statusFieldId = viewTabs.some(t => t.viewKind === "board" &&
    (t.layout.groupBy === "status" || t.layout.subGroupBy === "status"))
    ? (await repos.statuses.listByProject(projectId))[0]?.fieldId : undefined;
  for (const tabSpec of viewTabs) {
    const newTabId = idGenerator.next("vtb");
    const filters = remapViewTabFilters(tabSpec.filters, {
      statusMap: maps.statusIdByKey,
      sectionMap: maps.sectionIdByKey,
      fieldMap: maps.fieldIdByKey,
      optionMap: maps.optionIdByKey,
    });
    const layout = remapViewTabLayout(tabSpec.layout, {
      fieldMap: maps.fieldIdByKey,
    });
    if (tabSpec.viewKind === "board") {
      if (tabSpec.layout.subGroupBy === "status" && statusFieldId) {
        layout.subGroupBy = "custom_field";
        layout.subGroupByFieldId = statusFieldId;
      }
      if (tabSpec.layout.groupBy === "status" && statusFieldId) {
        layout.groupBy = "custom_field";
        layout.groupByFieldId = statusFieldId;
      } else if (tabSpec.layout.groupBy === "custom_field" && !layout.groupByFieldId) {
        // Keep missing bindings explicit. The board will ask for another field.
        layout.groupBy = "custom_field";
        layout.groupByFieldId = null;
      }
    }
    const created = await repos.projectViewTabs.create({
      id: newTabId,
      workspaceId,
      projectId,
      name: tabSpec.name,
      viewKind: tabSpec.viewKind,
      filters,
      icon: tabSpec.icon,
      layout,
      position: tabSpec.position,
      isDefault: tabSpec.isDefault,
      createdBy: actorUserId,
      createdAt: nowIso,
    });
    viewTabIdByKey.set(tabSpec.key, created.id);
    createdTabs.push({ id: created.id, isDefault: created.isDefault });
    createdCount += 1;
  }

  let copiedSharedTabLayout = false;
  if (sharedTabLayout) {
    const remapped = remapSharedTabLayout(
      sharedTabLayout,
      createdTabs,
      viewTabIdByKey,
    );
    if (remapped) {
      await repos.projectViewTabs.saveLayout(projectId, null, remapped);
      copiedSharedTabLayout = true;
    }
  }

  return { createdCount, copiedSharedTabLayout };
}

export async function instantiatePausedAutomationsInTx(
  repos: TransactionRepositories,
  appendOutbox: WorkRuntime["appendOutbox"],
  actor: AuditActorContext,
  workspaceId: WorkspaceId,
  projectId: ProjectId,
  automations: readonly ProjectTemplateAutomationSpec[],
  maps: {
    statusIdByKey: ReadonlyMap<string, StatusId>;
    sectionIdByKey: ReadonlyMap<string, SectionId>;
    fieldIdByKey: ReadonlyMap<string, CustomFieldId>;
    optionIdByKey: ReadonlyMap<string, CustomFieldOptionId>;
  },
  nowIso: string,
): Promise<{
  createdCount: number;
  pausedRuleIds: string[];
  warnings: ProjectReuseWarning[];
}> {
  const pausedRuleIds: string[] = [];
  const warnings: ProjectReuseWarning[] = [];
  if (automations.length === 0 || !actor.userId) {
    return { createdCount: 0, pausedRuleIds, warnings };
  }
  for (const autoSpec of automations) {
    const decoded = decodeAndSanitizeAutomationRule(autoSpec.definition, maps);
    if (!decoded.ok) {
      warnings.push({
        code: "automation_skipped_unresolved_ref",
        target: autoSpec.ruleKey,
        message: `Skipped rule "${autoSpec.ruleKey}" (${decoded.reason}).`,
      });
      continue;
    }
    const parsedRule = parseRule(decoded.definition);
    if (!parsedRule) {
      warnings.push({
        code: "automation_skipped_invalid_definition",
        target: autoSpec.ruleKey,
        message: `Skipped rule "${autoSpec.ruleKey}" (invalid automation rule definition).`,
      });
      continue;
    }
    const saved = await repos.automation.save(
      {
        workspaceId,
        project: projectId,
        rule: autoSpec.ruleKey,
        revision: 1,
        delegation: 0,
        actor: actor.userId,
        enabled: false,
        definition: parsedRule,
        draflowWorkflowId: null,
        draflowRevision: null,
        draflowReviewDigest: null,
        httpGrantCheckedAt: null,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      0,
    );
    if (!saved) continue;
    pausedRuleIds.push(autoSpec.ruleKey);
    await appendOutbox(repos, {
      workspaceId,
      projectId,
      eventType: "automation.rule.cloned_paused",
      action: "automation.clone",
      outcome: "succeeded",
      actor,
      targetType: "rule",
      targetId: autoSpec.ruleKey,
      reasonCode: null,
      payload: {
        rule: autoSpec.ruleKey,
        enabled: false,
        requiresReapproval: true,
        strippedSensitiveRefs: Array.from(
          new Set([...autoSpec.strippedSensitiveRefs, ...decoded.strippedSensitiveRefs]),
        ),
      },
    });
  }
  if (pausedRuleIds.length > 0) {
    warnings.push({
      code: "automations_copied_paused",
      message: `${pausedRuleIds.length} automation rule(s) copied in paused state pending review.`,
    });
  }
  return {
    createdCount: pausedRuleIds.length,
    pausedRuleIds,
    warnings,
  };
}

export { applyRelativeOffsetDays, computeProjectAnchorDate, computeRelativeOffsetDays };
