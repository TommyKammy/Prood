import {
  MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH,
  type CustomFieldOptionDefinition,
  type CustomFieldType,
  type CustomFieldValue,
} from "./custom-fields.js";
import {
  isValidEntityId,
  type CustomFieldId,
  type CustomFieldOptionId,
  type SectionId,
  type StatusId,
  type WorkspaceCustomFieldId,
} from "./id.js";
import { isValidIsoDate } from "./iso-date.js";
import {
  dayNumberToIsoDate,
  diffIsoDays,
  isoDateToDayNumber,
} from "./schedule.js";
import {
  MAX_TEMPLATE_OFFSET_DAYS,
  type ProjectTemplateCustomFieldSpec,
  type ProjectTemplateDependencySpec,
  type ProjectTemplatePayload,
} from "./templates.js";
import {
  normalizeProjectTabs,
  sanitizeProjectViewLayout,
  type ProjectTabLayout,
  type ProjectViewLayout,
} from "./ui-preferences.js";

export const PROJECT_REUSE_EXCLUDED_ITEMS = [
  "personalLayouts",
  "assignees",
  "comments",
  "approvals",
  "workLogs",
  "notesAndAttachments",
  "httpCredentialsAndDelegations",
] as const;

export type ProjectReuseExcludedItem =
  (typeof PROJECT_REUSE_EXCLUDED_ITEMS)[number];

export interface ProjectReuseWarning {
  code: string;
  target?: string;
  message?: string;
}

export function computeProjectAnchorDate(
  tasks: ReadonlyArray<{ startOn: string | null; dueOn: string | null }>,
  fallbackIsoDate: string,
): string {
  let earliest: string | null = null;
  for (const task of tasks) {
    for (const candidate of [task.startOn, task.dueOn]) {
      if (candidate && isValidIsoDate(candidate)) {
        if (!earliest || candidate < earliest) {
          earliest = candidate;
        }
      }
    }
  }
  return earliest ?? fallbackIsoDate;
}

export function computeRelativeOffsetDays(
  isoDate: string | null | undefined,
  anchorDate: string,
): number | null {
  if (!isoDate || !isValidIsoDate(isoDate) || !isValidIsoDate(anchorDate)) {
    return null;
  }
  const diff = diffIsoDays(anchorDate, isoDate);
  if (!Number.isFinite(diff)) return null;
  return Math.max(
    -MAX_TEMPLATE_OFFSET_DAYS,
    Math.min(MAX_TEMPLATE_OFFSET_DAYS, diff),
  );
}

export function applyRelativeOffsetDays(
  baseDate: string,
  offsetDays: number | null | undefined,
): string | null {
  if (offsetDays === null || offsetDays === undefined) return null;
  if (!isValidIsoDate(baseDate) || !Number.isFinite(offsetDays)) return null;
  const clamped = Math.max(
    -MAX_TEMPLATE_OFFSET_DAYS,
    Math.min(MAX_TEMPLATE_OFFSET_DAYS, Math.round(offsetDays)),
  );
  return dayNumberToIsoDate(isoDateToDayNumber(baseDate) + clamped);
}

export function validateTemplateDependencyGraph(
  taskKeys: ReadonlySet<string>,
  edges: readonly ProjectTemplateDependencySpec[],
): {
  validEdges: ProjectTemplateDependencySpec[];
  skippedMissingRef: number;
  skippedCyclic: number;
} {
  const seen = new Set<string>();
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  const candidateEdges: ProjectTemplateDependencySpec[] = [];
  let skippedMissingRef = 0;

  for (const key of taskKeys) {
    adjacency.set(key, []);
    inDegree.set(key, 0);
  }

  for (const edge of edges) {
    if (!taskKeys.has(edge.blockerKey) || !taskKeys.has(edge.blockedKey)) {
      skippedMissingRef += 1;
      continue;
    }
    if (edge.blockerKey === edge.blockedKey) {
      skippedMissingRef += 1;
      continue;
    }
    const pairKey = `${edge.blockerKey}->${edge.blockedKey}`;
    if (seen.has(pairKey)) continue;
    seen.add(pairKey);
    candidateEdges.push(edge);
  }

  // Kahn's algorithm: add edges incrementally only when they keep the graph acyclic.
  const validEdges: ProjectTemplateDependencySpec[] = [];
  let skippedCyclic = 0;

  const canReach = (start: string, target: string): boolean => {
    const visited = new Set<string>([start]);
    const stack = [start];
    while (stack.length > 0) {
      const node = stack.pop()!;
      if (node === target) return true;
      for (const next of adjacency.get(node) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          stack.push(next);
        }
      }
    }
    return false;
  };

  for (const edge of candidateEdges) {
    if (canReach(edge.blockedKey, edge.blockerKey)) {
      skippedCyclic += 1;
      continue;
    }
    adjacency.get(edge.blockerKey)!.push(edge.blockedKey);
    inDegree.set(edge.blockedKey, (inDegree.get(edge.blockedKey) ?? 0) + 1);
    validEdges.push(edge);
  }

  return { validEdges, skippedMissingRef, skippedCyclic };
}

export function remapViewTabFilters(
  filters: Record<string, unknown>,
  maps: {
    statusMap: ReadonlyMap<string, StatusId>;
    sectionMap: ReadonlyMap<string, SectionId>;
    fieldMap?: ReadonlyMap<string, CustomFieldId>;
    optionMap?: ReadonlyMap<string, CustomFieldOptionId>;
  },
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(filters)) {
    if (key === "statusId" || key === "status") {
      if (typeof value === "string") {
        if (value === "none") {
          next[key] = value;
        } else {
          const mapped = maps.statusMap.get(value);
          if (mapped) next[key] = mapped;
        }
      } else if (Array.isArray(value)) {
        const mappedList = value
          .map((item) => {
            if (typeof item !== "string") return undefined;
            if (item === "none") return item;
            return maps.statusMap.get(item);
          })
          .filter((item): item is StatusId | "none" => Boolean(item));
        if (mappedList.length > 0) next[key] = mappedList;
      }
      continue;
    }
    if (key === "sectionId" || key === "section") {
      if (typeof value === "string") {
        if (value === "__none__" || value === "none") {
          next[key] = value;
        } else {
          const mapped = maps.sectionMap.get(value);
          if (mapped) next[key] = mapped;
        }
      } else if (Array.isArray(value)) {
        const mappedList = value
          .map((item) => {
            if (typeof item !== "string") return undefined;
            if (item === "__none__" || item === "none") return item;
            return maps.sectionMap.get(item);
          })
          .filter((item): item is SectionId => Boolean(item));
        if (mappedList.length > 0) next[key] = mappedList;
      }
      continue;
    }
    if (key === "assigneeId" || key === "assignee" || key === "createdBy") {
      // Never copy specific user assignments/IDs across cloned projects/templates,
      // but preserve symbolic sentinels such as "me" and "unassigned".
      if (Array.isArray(value)) {
        const kept = value.filter(
          (entry): entry is string =>
            entry === "me" || entry === "unassigned",
        );
        if (kept.length > 0) next[key] = kept;
      } else if (value === "me" || value === "unassigned") {
        next[key] = value;
      }
      continue;
    }
    if (key === "cf") {
      // Legacy Stage 5B flat custom-field filters reference project-scoped field/option IDs;
      // drop them on clone/template reuse to avoid leaking stale references across projects.
      continue;
    }
    if (key === "cfFilters" && Array.isArray(value) && maps.fieldMap) {
      const remappedClauses: Record<string, unknown>[] = [];
      for (const rawClause of value) {
        if (!rawClause || typeof rawClause !== "object" || Array.isArray(rawClause)) continue;
        const clause = rawClause as Record<string, unknown>;
        if (typeof clause.fieldId === "string") {
          const mappedFieldId = maps.fieldMap.get(clause.fieldId);
          if (!mappedFieldId) continue;
          const out: Record<string, unknown> = { ...clause, fieldId: mappedFieldId };
          if (maps.optionMap && typeof clause.value === "string" && maps.optionMap.has(clause.value)) {
            out.value = maps.optionMap.get(clause.value);
          }
          if (maps.optionMap && Array.isArray(clause.values)) {
            out.values = clause.values
              .map((v) => (typeof v === "string" ? (maps.optionMap!.get(v) ?? v) : v))
              .filter((v) => typeof v === "string");
          }
          remappedClauses.push(out);
        } else if (typeof clause.libraryFieldId === "string") {
          remappedClauses.push({ ...clause });
        }
      }
      if (remappedClauses.length > 0) next[key] = remappedClauses;
      continue;
    }
    if (key === "customFieldFilters" && Array.isArray(value) && maps.fieldMap) {
      const remappedTokens: string[] = [];
      for (const token of value) {
        if (typeof token !== "string") continue;
        const colonIdx = token.indexOf(":");
        if (colonIdx <= 0) continue;
        const oldFieldId = token.slice(0, colonIdx);
        const mappedFieldId = maps.fieldMap.get(oldFieldId);
        if (!mappedFieldId) continue;
        const rest = token.slice(colonIdx + 1);
        const mappedRest = maps.optionMap?.get(rest) ?? rest;
        remappedTokens.push(`${mappedFieldId}:${mappedRest}`);
      }
      if (remappedTokens.length > 0) next[key] = remappedTokens;
      continue;
    }
    next[key] = value;
  }
  return next;
}

export function encodeViewTabLayoutForTemplate(
  layout: ProjectViewLayout,
  fieldKeyById: ReadonlyMap<string, string>,
): ProjectViewLayout {
  const next: ProjectViewLayout = { ...layout };
  if (Array.isArray(layout.customColumns)) {
    const mappedCols = layout.customColumns
      .map((col) => {
        const mappedKey = fieldKeyById.get(col.id);
        return mappedKey
          ? {
              ...col,
              id: mappedKey as CustomFieldId,
            }
          : null;
      })
      .filter((col): col is NonNullable<typeof col> => col !== null);
    if (mappedCols.length > 0) next.customColumns = mappedCols;
    else delete next.customColumns;
  }
  if (Array.isArray(layout.boardCardFields)) {
    const mappedFields = layout.boardCardFields
      .map((id) => fieldKeyById.get(id))
      .filter((key): key is string => Boolean(key)) as CustomFieldId[];
    if (mappedFields.length > 0) next.boardCardFields = mappedFields;
    else delete next.boardCardFields;
  }
  if (layout.subGroupByFieldId) {
    next.subGroupByFieldId = (fieldKeyById.get(layout.subGroupByFieldId) as CustomFieldId | undefined) ?? null;
  }
  if (layout.groupByFieldId) {
    const mappedGroup = fieldKeyById.get(layout.groupByFieldId);
    if (mappedGroup) {
      next.groupByFieldId = mappedGroup as CustomFieldId;
    } else {
      next.groupByFieldId = null;
      if (next.groupBy === "custom_field") {
        next.groupBy = "section";
      }
    }
  } else if (next.groupBy === "custom_field") {
    next.groupBy = "section";
  }
  return next;
}

export function remapViewTabLayout(
  layout: ProjectViewLayout,
  maps: {
    fieldMap: ReadonlyMap<string, CustomFieldId>;
  },
): ProjectViewLayout {
  const next: ProjectViewLayout = { ...layout };
  if (Array.isArray(layout.customColumns)) {
    const mappedCols = layout.customColumns
      .map((col) => {
        const mappedId = maps.fieldMap.get(col.id);
        return mappedId ? { ...col, id: mappedId } : null;
      })
      .filter((col): col is NonNullable<typeof col> => col !== null);
    if (mappedCols.length > 0) next.customColumns = mappedCols;
    else delete next.customColumns;
  }
  if (Array.isArray(layout.boardCardFields)) {
    const mappedFields = layout.boardCardFields
      .map((id) => maps.fieldMap.get(id))
      .filter((id): id is CustomFieldId => Boolean(id));
    if (mappedFields.length > 0) next.boardCardFields = mappedFields;
    else delete next.boardCardFields;
  }
  if (layout.subGroupByFieldId) {
    next.subGroupByFieldId = maps.fieldMap.get(layout.subGroupByFieldId) ?? null;
  }
  if (layout.groupByFieldId) {
    const mappedGroup = maps.fieldMap.get(layout.groupByFieldId);
    if (mappedGroup) {
      next.groupByFieldId = mappedGroup;
    } else {
      next.groupByFieldId = null;
      if (next.groupBy === "custom_field") {
        next.groupBy = "section";
      }
    }
  } else if (next.groupBy === "custom_field") {
    next.groupBy = "section";
  }
  return sanitizeProjectViewLayout(next) ?? {};
}

export function remapSharedTabLayout(
  layout: ProjectTabLayout | null | undefined,
  createdTabs: ReadonlyArray<{ id: string; isDefault: boolean }>,
  viewTabMap: ReadonlyMap<string, string>,
): ProjectTabLayout | null {
  if (!layout) return null;
  const mapKey = (key: string): string => viewTabMap.get(key) ?? key;
  const mapped: ProjectTabLayout = {
    order: layout.order.map(mapKey),
    hidden: layout.hidden.map(mapKey),
    defaultKey: layout.defaultKey ? mapKey(layout.defaultKey) : null,
  };
  return normalizeProjectTabs(createdTabs, mapped);
}

export interface CustomFieldAdoptionPlanItem {
  spec: ProjectTemplateCustomFieldSpec;
  adoptLibraryFieldId: WorkspaceCustomFieldId | null;
  resolvedName: string;
  warning?: ProjectReuseWarning;
}

export function planCustomFieldAdoption(
  specs: readonly ProjectTemplateCustomFieldSpec[],
  activeLibraryFields: ReadonlyArray<{
    id: WorkspaceCustomFieldId;
    name: string;
    fieldType: CustomFieldType;
    unit: string | null;
    deletedAt: string | null;
    options: readonly CustomFieldOptionDefinition[];
  }>,
  existingProjectFieldNames: ReadonlySet<string> = new Set(),
): CustomFieldAdoptionPlanItem[] {
  const libById = new Map(
    activeLibraryFields.filter((f) => f.deletedAt === null).map((f) => [f.id, f]),
  );
  const usedNames = new Set<string>(
    Array.from(existingProjectFieldNames, (n) => n.trim().toLowerCase()),
  );
  const plan: CustomFieldAdoptionPlanItem[] = [];

  for (const spec of specs) {
    let adoptLibraryFieldId: WorkspaceCustomFieldId | null = null;
    let resolvedName = spec.name;
    let warning: ProjectReuseWarning | undefined;

    if (spec.libraryFieldId) {
      const lib = libById.get(spec.libraryFieldId);
      if (lib && lib.fieldType === spec.fieldType) {
        adoptLibraryFieldId = lib.id;
        resolvedName = lib.name;
      } else if (!lib) {
        warning = {
          code: "library_field_missing",
          target: spec.name,
          message: "Workspace library field no longer exists; created as project-local field.",
        };
      } else {
        warning = {
          code: "library_field_type_mismatch",
          target: spec.name,
          message: "Workspace library field type changed; created as project-local field.",
        };
      }
    }

    const lower = resolvedName.trim().toLowerCase();
    if (usedNames.has(lower)) {
      let suffix = 2;
      let candidate = `${resolvedName} (${suffix})`;
      while (usedNames.has(candidate.toLowerCase())) {
        suffix += 1;
        candidate = `${resolvedName} (${suffix})`;
      }
      resolvedName = candidate;
      warning = warning ?? {
        code: "custom_field_name_collision",
        target: spec.name,
        message: `Renamed to "${resolvedName}" to avoid a duplicate field name.`,
      };
    }
    usedNames.add(resolvedName.trim().toLowerCase());

    plan.push({
      spec,
      adoptLibraryFieldId,
      resolvedName,
      ...(warning ? { warning } : {}),
    });
  }

  return plan;
}

function valueContainsUserId(value: unknown): boolean {
  if (typeof value === "string") {
    return isValidEntityId("usr", value);
  }
  if (Array.isArray(value)) {
    return value.some((entry) => typeof entry === "string" && isValidEntityId("usr", entry));
  }
  return false;
}

export function conditionNodeContainsUserId(node: unknown): boolean {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return false;
  }
  const rec = node as Record<string, unknown>;
  if (Array.isArray(rec.conditions)) {
    return rec.conditions.some((child) => conditionNodeContainsUserId(child));
  }
  if (rec.kind === "clause") {
    return (
      valueContainsUserId(rec.value) ||
      valueContainsUserId(rec.values) ||
      valueContainsUserId(rec.userId) ||
      valueContainsUserId(rec.userIds)
    );
  }
  return false;
}

function remapConditionNode(
  node: unknown,
  mode: "encode" | "decode",
  maps: {
    fieldMap: ReadonlyMap<string, string>;
    optionMap: ReadonlyMap<string, string>;
  },
): { ok: true; value: unknown } | { ok: false; target: string } {
  if (!node || typeof node !== "object" || Array.isArray(node)) {
    return { ok: false, target: "condition" };
  }
  const rec = node as Record<string, unknown>;
  if (Array.isArray(rec.conditions)) {
    const mappedConditions: unknown[] = [];
    for (const child of rec.conditions) {
      const childRes = remapConditionNode(child, mode, maps);
      if (!childRes.ok) return childRes;
      mappedConditions.push(childRes.value);
    }
    return { ok: true, value: { ...rec, conditions: mappedConditions } };
  }
  if (rec.kind === "clause" && typeof rec.fieldId === "string") {
    if (conditionNodeContainsUserId(rec)) {
      return { ok: false, target: "user_condition" };
    }
    const mappedFieldId = maps.fieldMap.get(rec.fieldId);
    if (!mappedFieldId) {
      return { ok: false, target: rec.fieldId };
    }
    const nextClause: Record<string, unknown> = { ...rec, fieldId: mappedFieldId };
    if (Array.isArray(rec.optionIds)) {
      const mappedOpts: string[] = [];
      for (const optId of rec.optionIds) {
        if (typeof optId !== "string") continue;
        const m = maps.optionMap.get(optId);
        if (m) mappedOpts.push(m);
      }
      nextClause.optionIds = mappedOpts;
    }
    if (typeof rec.value === "string" && maps.optionMap.has(rec.value)) {
      nextClause.value = maps.optionMap.get(rec.value);
    }
    return { ok: true, value: nextClause };
  }
  return { ok: true, value: { ...rec } };
}

export function encodeAutomationRuleForTemplate(
  definition: Record<string, unknown>,
  maps: {
    statusKeyById: ReadonlyMap<string, string>;
    sectionKeyById: ReadonlyMap<string, string>;
    fieldKeyById: ReadonlyMap<string, string>;
    optionKeyById: ReadonlyMap<string, string>;
  },
): {
  ok: true;
  definition: Record<string, unknown>;
  strippedSensitiveRefs: string[];
} | { ok: false; reason: string } {
  const stripped = new Set<string>();
  const def: Record<string, unknown> = { ...definition };

  if (def.when === "status.changed") {
    if (typeof def.from === "string") {
      const k = maps.statusKeyById.get(def.from);
      if (k) def.from = k;
      else return { ok: false, reason: "unresolved_trigger_status" };
    }
    if (typeof def.to === "string") {
      const k = maps.statusKeyById.get(def.to);
      if (k) def.to = k;
      else return { ok: false, reason: "unresolved_trigger_status" };
    }
  } else if (def.when === "assignee.changed") {
    if (typeof def.from === "string") {
      def.from = null;
      stripped.add("assignee");
    }
    if (typeof def.to === "string") {
      def.to = null;
      stripped.add("assignee");
    }
    if (def.from === null && def.to === null) {
      return { ok: false, reason: "unsatisfiable_assignee_transition" };
    }
  } else if (def.when === "custom_field.changed" && typeof def.triggerFieldId === "string") {
    const k = maps.fieldKeyById.get(def.triggerFieldId);
    if (!k) return { ok: false, reason: "unresolved_trigger_field" };
    def.triggerFieldId = k;
  }

  if (def.conditions) {
    const condRes = remapConditionNode(def.conditions, "encode", {
      fieldMap: maps.fieldKeyById,
      optionMap: maps.optionKeyById,
    });
    if (!condRes.ok) {
      return {
        ok: false,
        reason:
          condRes.target === "user_condition"
            ? "contains_user_condition"
            : `unresolved_condition_field:${condRes.target}`,
      };
    }
    def.conditions = condRes.value;
  }

  if (def.httpRequest && typeof def.httpRequest === "object" && !Array.isArray(def.httpRequest)) {
    const http = { ...(def.httpRequest as Record<string, unknown>) };
    if (http.credentialRef !== undefined) {
      delete http.credentialRef;
      stripped.add("httpRequest.credentialRef");
    }
    def.httpRequest = http;
  }

  if (def.action && typeof def.action === "object" && !Array.isArray(def.action)) {
    const action = { ...(def.action as Record<string, unknown>) };
    if (action.field === "statusId" && typeof action.value === "string") {
      const k = maps.statusKeyById.get(action.value);
      if (!k) return { ok: false, reason: "unresolved_action_status" };
      action.value = k;
    } else if (action.field === "assigneeId" && typeof action.value === "string") {
      action.value = null;
      stripped.add("action.assigneeId");
    } else if (action.field === "customField" && typeof action.fieldId === "string") {
      const k = maps.fieldKeyById.get(action.fieldId);
      if (!k) return { ok: false, reason: "unresolved_action_field" };
      action.fieldId = k;
      if (typeof action.value === "string" && maps.optionKeyById.has(action.value)) {
        action.value = maps.optionKeyById.get(action.value);
      } else if (Array.isArray(action.value)) {
        action.value = action.value
          .map((v) => (typeof v === "string" ? (maps.optionKeyById.get(v) ?? v) : v));
      } else if (typeof action.value === "string" && action.value.startsWith("usr_")) {
        action.value = null;
        stripped.add("action.userFieldValue");
      }
    }
    def.action = action;
  }

  if (Array.isArray(def.extraActions)) {
    const sanitizedExtras: unknown[] = [];
    for (const rawExtra of def.extraActions) {
      if (!rawExtra || typeof rawExtra !== "object" || Array.isArray(rawExtra)) continue;
      const extra = { ...(rawExtra as Record<string, unknown>) };
      if (extra.type === "request_approval") {
        stripped.add("request_approval");
        continue;
      }
      if (extra.type === "set_status" && typeof extra.statusId === "string") {
        const k = maps.statusKeyById.get(extra.statusId);
        if (!k) { stripped.add("set_status_unresolved"); continue; }
        extra.statusId = k;
      } else if (extra.type === "set_assignee") {
        if (typeof extra.assigneeId === "string") {
          extra.assigneeId = null;
          stripped.add("set_assignee.assigneeId");
        }
      } else if (extra.type === "move_section" && typeof extra.sectionId === "string") {
        const k = maps.sectionKeyById.get(extra.sectionId);
        if (!k) { stripped.add("move_section_unresolved"); continue; }
        extra.sectionId = k;
      } else if (extra.type === "create_subtask") {
        if (typeof extra.assigneeId === "string") {
          extra.assigneeId = null;
          stripped.add("create_subtask.assigneeId");
        }
        if (typeof extra.statusId === "string") {
          const k = maps.statusKeyById.get(extra.statusId);
          extra.statusId = k ?? null;
        }
      } else if (extra.type === "notify_user") {
        if (typeof extra.recipient === "string" && extra.recipient !== "assignee") {
          extra.recipient = "assignee";
          stripped.add("notify_user.recipient");
        }
      } else if (extra.type === "set_custom_field" && typeof extra.fieldId === "string") {
        const k = maps.fieldKeyById.get(extra.fieldId);
        if (!k) { stripped.add("set_custom_field_unresolved"); continue; }
        extra.fieldId = k;
        if (typeof extra.value === "string" && maps.optionKeyById.has(extra.value)) {
          extra.value = maps.optionKeyById.get(extra.value);
        } else if (Array.isArray(extra.value)) {
          extra.value = extra.value.map((v) =>
            typeof v === "string" ? (maps.optionKeyById.get(v) ?? v) : v,
          );
        } else if (typeof extra.value === "string" && extra.value.startsWith("usr_")) {
          extra.value = null;
          stripped.add("set_custom_field.userFieldValue");
        }
      }
      sanitizedExtras.push(extra);
    }
    def.extraActions = sanitizedExtras;
  }

  return {
    ok: true,
    definition: def,
    strippedSensitiveRefs: Array.from(stripped),
  };
}

export function decodeAndSanitizeAutomationRule(
  encodedDef: Record<string, unknown>,
  maps: {
    statusIdByKey: ReadonlyMap<string, string>;
    sectionIdByKey: ReadonlyMap<string, string>;
    fieldIdByKey: ReadonlyMap<string, string>;
    optionIdByKey: ReadonlyMap<string, string>;
  },
): {
  ok: true;
  definition: Record<string, unknown>;
  strippedSensitiveRefs: string[];
} | { ok: false; reason: string } {
  const stripped = new Set<string>();
  const def: Record<string, unknown> = { ...encodedDef };

  if (def.when === "status.changed") {
    if (typeof def.from === "string") {
      const id = maps.statusIdByKey.get(def.from);
      if (id) def.from = id;
      else return { ok: false, reason: "unresolved_trigger_status" };
    }
    if (typeof def.to === "string") {
      const id = maps.statusIdByKey.get(def.to);
      if (id) def.to = id;
      else return { ok: false, reason: "unresolved_trigger_status" };
    }
  } else if (def.when === "assignee.changed") {
    if (def.from === null && def.to === null) {
      return { ok: false, reason: "unsatisfiable_assignee_transition" };
    }
  } else if (def.when === "custom_field.changed" && typeof def.triggerFieldId === "string") {
    const id = maps.fieldIdByKey.get(def.triggerFieldId);
    if (!id) return { ok: false, reason: "unresolved_trigger_field" };
    def.triggerFieldId = id;
  }

  if (def.conditions) {
    const condRes = remapConditionNode(def.conditions, "decode", {
      fieldMap: maps.fieldIdByKey,
      optionMap: maps.optionIdByKey,
    });
    if (!condRes.ok) {
      return {
        ok: false,
        reason:
          condRes.target === "user_condition"
            ? "contains_user_condition"
            : `unresolved_condition_field:${condRes.target}`,
      };
    }
    def.conditions = condRes.value;
  }

  if (def.httpRequest && typeof def.httpRequest === "object" && !Array.isArray(def.httpRequest)) {
    const http = { ...(def.httpRequest as Record<string, unknown>) };
    if (http.credentialRef !== undefined) {
      delete http.credentialRef;
      stripped.add("httpRequest.credentialRef");
    }
    def.httpRequest = http;
  }

  if (def.action && typeof def.action === "object" && !Array.isArray(def.action)) {
    const action = { ...(def.action as Record<string, unknown>) };
    if (action.field === "statusId" && typeof action.value === "string") {
      const id = maps.statusIdByKey.get(action.value);
      if (!id) return { ok: false, reason: "unresolved_action_status" };
      action.value = id;
    } else if (action.field === "assigneeId" && typeof action.value === "string") {
      action.value = null;
      stripped.add("action.assigneeId");
    } else if (action.field === "customField" && typeof action.fieldId === "string") {
      const id = maps.fieldIdByKey.get(action.fieldId);
      if (!id) return { ok: false, reason: "unresolved_action_field" };
      action.fieldId = id;
      if (typeof action.value === "string" && maps.optionIdByKey.has(action.value)) {
        action.value = maps.optionIdByKey.get(action.value);
      } else if (Array.isArray(action.value)) {
        action.value = action.value.map((v) =>
          typeof v === "string" ? (maps.optionIdByKey.get(v) ?? v) : v,
        );
      } else if (typeof action.value === "string" && action.value.startsWith("usr_")) {
        action.value = null;
        stripped.add("action.userFieldValue");
      }
    }
    def.action = action;
  }

  if (Array.isArray(def.extraActions)) {
    const cleanExtras: unknown[] = [];
    for (const rawExtra of def.extraActions) {
      if (!rawExtra || typeof rawExtra !== "object" || Array.isArray(rawExtra)) continue;
      const extra = { ...(rawExtra as Record<string, unknown>) };
      if (extra.type === "request_approval") {
        stripped.add("request_approval");
        continue;
      }
      if (extra.type === "set_status" && typeof extra.statusId === "string") {
        const id = maps.statusIdByKey.get(extra.statusId);
        if (!id) { stripped.add("set_status_unresolved"); continue; }
        extra.statusId = id;
      } else if (extra.type === "set_assignee" && typeof extra.assigneeId === "string") {
        extra.assigneeId = null;
        stripped.add("set_assignee.assigneeId");
      } else if (extra.type === "move_section" && typeof extra.sectionId === "string") {
        const id = maps.sectionIdByKey.get(extra.sectionId);
        if (!id) { stripped.add("move_section_unresolved"); continue; }
        extra.sectionId = id;
      } else if (extra.type === "create_subtask") {
        if (typeof extra.assigneeId === "string") {
          extra.assigneeId = null;
          stripped.add("create_subtask.assigneeId");
        }
        if (typeof extra.statusId === "string") {
          extra.statusId = maps.statusIdByKey.get(extra.statusId) ?? null;
        }
      } else if (extra.type === "notify_user") {
        if (typeof extra.recipient === "string" && extra.recipient !== "assignee") {
          extra.recipient = "assignee";
          stripped.add("notify_user.recipient");
        }
      } else if (extra.type === "set_custom_field" && typeof extra.fieldId === "string") {
        const id = maps.fieldIdByKey.get(extra.fieldId);
        if (!id) { stripped.add("set_custom_field_unresolved"); continue; }
        extra.fieldId = id;
        if (typeof extra.value === "string" && maps.optionIdByKey.has(extra.value)) {
          extra.value = maps.optionIdByKey.get(extra.value);
        } else if (Array.isArray(extra.value)) {
          extra.value = extra.value.map((v) =>
            typeof v === "string" ? (maps.optionIdByKey.get(v) ?? v) : v,
          );
        } else if (typeof extra.value === "string" && extra.value.startsWith("usr_")) {
          extra.value = null;
          stripped.add("set_custom_field.userFieldValue");
        }
      }
      cleanExtras.push(extra);
    }
    def.extraActions = cleanExtras;
  }

  return {
    ok: true,
    definition: def,
    strippedSensitiveRefs: Array.from(stripped),
  };
}

export interface ProjectTemplateVersionDiff {
  sectionsAdded: number;
  sectionsRemoved: number;
  tasksAdded: number;
  tasksRemoved: number;
  dependenciesAdded: number;
  dependenciesRemoved: number;
  viewTabsChanged: boolean;
  customFieldsAdded: number;
  customFieldsRemoved: number;
  customFieldsChanged: number;
  automationsAdded: number;
  automationsRemoved: number;
  visibilityChanged: boolean;
}

function countTaskTitles(payload: ProjectTemplatePayload): Map<string, number> {
  const counts = new Map<string, number>();
  for (const t of payload.tasks) {
    const key = t.templateTaskKey ?? `${t.sectionName ?? ""}::${t.title}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
    for (const s of t.subtasks) {
      const skey = s.templateTaskKey ?? `${key}::sub::${s.title}`;
      counts.set(skey, (counts.get(skey) ?? 0) + 1);
    }
  }
  return counts;
}

export function diffProjectTemplateVersions(
  prev: { payload: ProjectTemplatePayload; visibility?: string },
  next: { payload: ProjectTemplatePayload; visibility?: string },
): ProjectTemplateVersionDiff {
  const prevSec = new Set(prev.payload.sections.map((s) => s.name.toLowerCase()));
  const nextSec = new Set(next.payload.sections.map((s) => s.name.toLowerCase()));
  let sectionsAdded = 0;
  let sectionsRemoved = 0;
  for (const s of nextSec) if (!prevSec.has(s)) sectionsAdded += 1;
  for (const s of prevSec) if (!nextSec.has(s)) sectionsRemoved += 1;

  const prevTasks = countTaskTitles(prev.payload);
  const nextTasks = countTaskTitles(next.payload);
  let tasksAdded = 0;
  let tasksRemoved = 0;
  for (const [k, v] of nextTasks) tasksAdded += Math.max(0, v - (prevTasks.get(k) ?? 0));
  for (const [k, v] of prevTasks) tasksRemoved += Math.max(0, v - (nextTasks.get(k) ?? 0));

  const prevDeps = new Set((prev.payload.dependencies ?? []).map((d) => `${d.blockerKey}->${d.blockedKey}`));
  const nextDeps = new Set((next.payload.dependencies ?? []).map((d) => `${d.blockerKey}->${d.blockedKey}`));
  let dependenciesAdded = 0;
  let dependenciesRemoved = 0;
  for (const d of nextDeps) if (!prevDeps.has(d)) dependenciesAdded += 1;
  for (const d of prevDeps) if (!nextDeps.has(d)) dependenciesRemoved += 1;

  const prevCf = new Map((prev.payload.customFields ?? []).map((f) => [f.key, f]));
  const nextCf = new Map((next.payload.customFields ?? []).map((f) => [f.key, f]));
  let customFieldsAdded = 0;
  let customFieldsRemoved = 0;
  let customFieldsChanged = 0;
  for (const [k, f] of nextCf) {
    const p = prevCf.get(k);
    if (!p) customFieldsAdded += 1;
    else if (JSON.stringify(p) !== JSON.stringify(f)) customFieldsChanged += 1;
  }
  for (const k of prevCf.keys()) if (!nextCf.has(k)) customFieldsRemoved += 1;

  const prevAuto = new Set((prev.payload.automations ?? []).map((a) => a.ruleKey));
  const nextAuto = new Set((next.payload.automations ?? []).map((a) => a.ruleKey));
  let automationsAdded = 0;
  let automationsRemoved = 0;
  for (const a of nextAuto) if (!prevAuto.has(a)) automationsAdded += 1;
  for (const a of prevAuto) if (!nextAuto.has(a)) automationsRemoved += 1;

  const viewTabsChanged =
    JSON.stringify(prev.payload.viewTabs ?? []) !== JSON.stringify(next.payload.viewTabs ?? []) ||
    JSON.stringify(prev.payload.sharedTabLayout ?? null) !== JSON.stringify(next.payload.sharedTabLayout ?? null);

  return {
    sectionsAdded,
    sectionsRemoved,
    tasksAdded,
    tasksRemoved,
    dependenciesAdded,
    dependenciesRemoved,
    viewTabsChanged,
    customFieldsAdded,
    customFieldsRemoved,
    customFieldsChanged,
    automationsAdded,
    automationsRemoved,
    visibilityChanged: (prev.visibility ?? "workspace") !== (next.visibility ?? "workspace"),
  };
}

export function sanitizeTemplateCustomFieldValue(
  fieldType: CustomFieldType,
  value: CustomFieldValue,
  optionMap: ReadonlyMap<string, CustomFieldOptionId>,
): CustomFieldValue | undefined {
  switch (fieldType) {
    case "user":
      return undefined;
    case "text":
      return typeof value === "string" && value.length <= MAX_CUSTOM_FIELD_TEXT_VALUE_LENGTH
        ? value
        : undefined;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
      return Object.is(value, -0) ? 0 : value;
    case "date":
      return typeof value === "string" && isValidIsoDate(value) ? value : undefined;
    case "boolean":
      return typeof value === "boolean" ? value : undefined;
    case "single_select":
      return typeof value === "string" ? optionMap.get(value) : undefined;
    case "multi_select": {
      if (!Array.isArray(value)) return undefined;
      const mapped = value
        .map((v) => optionMap.get(v))
        .filter((v): v is CustomFieldOptionId => Boolean(v));
      return mapped.length > 0 ? mapped : undefined;
    }
  }
}
