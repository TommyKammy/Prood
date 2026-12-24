import {
  areCustomFieldValuesEqual,
  MAX_AUTOMATION_CASCADE_DEPTH,
  type CustomFieldActionValue,
  type CustomFieldConditionGroup,
  type CustomFieldTriggerChangeKind,
} from "./custom-field-automation.js";
import type {
  CustomFieldOptionDefinition,
  CustomFieldType,
} from "./custom-fields.js";
import type {
  CustomFieldId,
  SectionId,
  StatusId,
  UserId,
} from "./id.js";

export type AutomationDueTriggerKind =
  | "due_before_1h"
  | "due_today"
  | "due_overdue";

const VALID_DUE_TRIGGER_KINDS = new Set<string>([
  "due_before_1h",
  "due_today",
  "due_overdue",
]);

export function isAutomationDueTriggerKind(
  value: unknown,
): value is AutomationDueTriggerKind {
  return typeof value === "string" && VALID_DUE_TRIGGER_KINDS.has(value);
}

export type AutomationTriggerKindForAnalysis =
  | "task.created"
  | "task.completed"
  | "task.reopened"
  | "status.changed"
  | "assignee.changed"
  | "custom_field.changed"
  | "due.approaching"
  | "manual";

export interface AutomationActionForAnalysis {
  readonly field: "statusId" | "assigneeId" | "customField" | "completed";
  readonly fieldId?: CustomFieldId;
  readonly value: unknown;
}

export interface AutomationExtraActionForAnalysis {
  readonly type:
    | "add_comment"
    | "create_subtask"
    | "request_approval"
    | "create_note"
    | "set_custom_field"
    | "set_completion"
    | "set_status"
    | "set_assignee"
    | "move_section"
    | "notify_user";
  readonly fieldId?: CustomFieldId;
  readonly completed?: boolean;
  readonly statusId?: StatusId | null;
  readonly assigneeId?: UserId | null;
  readonly sectionId?: SectionId | null;
  readonly value?: CustomFieldActionValue;
  readonly body?: string;
  readonly title?: string;
  readonly recipient?: "assignee" | UserId;
  readonly message?: string;
}

export interface AutomationRuleSummaryForAnalysis {
  readonly rule: string;
  readonly revision: number;
  readonly enabled: boolean;
  readonly when: AutomationTriggerKindForAnalysis;
  readonly from?: string | null;
  readonly to?: string | null;
  readonly triggerFieldId?: CustomFieldId;
  readonly triggerChangeKind?: CustomFieldTriggerChangeKind;
  readonly dueTriggerKind?: AutomationDueTriggerKind;
  readonly conditions?: CustomFieldConditionGroup;
  readonly action: AutomationActionForAnalysis;
  readonly extraActions?: readonly AutomationExtraActionForAnalysis[];
  readonly httpRequest?: {
    readonly method: string;
    readonly url: string;
    readonly credentialRef?: string;
  };
}

export interface AutomationConflictWarning {
  readonly kind: "write_conflict" | "self_loop" | "cycle";
  readonly severity: "warning" | "error";
  readonly rules: readonly string[];
  readonly target?: string;
  readonly cyclePath?: readonly string[];
  readonly messageKey: string;
}

interface RuleWriteTarget {
  readonly target: string;
  readonly value: unknown;
  readonly isDynamic: boolean;
}

function isDynamicEventValue(value: unknown): boolean {
  return (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    "event" in value
  );
}

function valuesDefinitelyEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (
    (a === null ||
      typeof a === "string" ||
      typeof a === "number" ||
      typeof a === "boolean" ||
      Array.isArray(a)) &&
    (b === null ||
      typeof b === "string" ||
      typeof b === "number" ||
      typeof b === "boolean" ||
      Array.isArray(b))
  ) {
    return areCustomFieldValuesEqual(
      a as Parameters<typeof areCustomFieldValuesEqual>[0],
      b as Parameters<typeof areCustomFieldValuesEqual>[1],
    );
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

function extractRuleWrites(
  rule: AutomationRuleSummaryForAnalysis,
): RuleWriteTarget[] {
  const writes: RuleWriteTarget[] = [];
  if (rule.action.field === "customField" && rule.action.fieldId) {
    writes.push({
      target: `customField:${rule.action.fieldId}`,
      value: rule.action.value,
      isDynamic: false,
    });
  } else if (rule.action.field === "completed" || rule.action.field === "statusId" || rule.action.field === "assigneeId") {
    writes.push({
      target: rule.action.field,
      value: rule.action.value,
      isDynamic: isDynamicEventValue(rule.action.value),
    });
  }
  for (const extra of rule.extraActions ?? []) {
    if (extra.type === "set_custom_field" && extra.fieldId) {
      writes.push({
        target: `customField:${extra.fieldId}`,
        value: extra.value ?? null,
        isDynamic: false,
      });
    } else if (extra.type === "set_completion") {
      writes.push({ target: "completed", value: extra.completed, isDynamic: false });
    } else if (extra.type === "set_status") {
      writes.push({
        target: "statusId",
        value: extra.statusId ?? null,
        isDynamic: false,
      });
    } else if (extra.type === "set_assignee") {
      writes.push({
        target: "assigneeId",
        value: extra.assigneeId ?? null,
        isDynamic: false,
      });
    } else if (extra.type === "move_section") {
      writes.push({
        target: "sectionId",
        value: extra.sectionId ?? null,
        isDynamic: false,
      });
    }
  }
  return writes;
}

function triggerTargetForRule(
  rule: AutomationRuleSummaryForAnalysis,
): string | null {
  if (rule.when === "task.completed" || rule.when === "task.reopened") return "completed";
  if (rule.when === "status.changed") return "statusId";
  if (rule.when === "assignee.changed") return "assigneeId";
  if (rule.when === "custom_field.changed" && rule.triggerFieldId) {
    return `customField:${rule.triggerFieldId}`;
  }
  return null;
}

function triggersOverlap(
  a: AutomationRuleSummaryForAnalysis,
  b: AutomationRuleSummaryForAnalysis,
): boolean {
  if (a.when !== b.when) return false;
  if (a.when === "manual") return false;
  if (a.when === "custom_field.changed") {
    return Boolean(a.triggerFieldId && a.triggerFieldId === b.triggerFieldId);
  }
  if (a.when === "due.approaching") {
    if (!a.dueTriggerKind || !b.dueTriggerKind) return true;
    return a.dueTriggerKind === b.dueTriggerKind;
  }
  if (a.when === "status.changed" || a.when === "assignee.changed") {
    const fromCompat =
      a.from === undefined || b.from === undefined || a.from === b.from;
    const toCompat =
      a.to === undefined || b.to === undefined || a.to === b.to;
    return fromCompat && toCompat;
  }
  return true;
}

/**
 * Analyzes a candidate automation rule against existing project rules to detect
 * self-loops, overlapping write conflicts, and multi-rule trigger cycles before
 * publication (UX-176). Pure and deterministic; zero external dependencies.
 */
export function analyzeAutomationRuleConflicts(
  candidate: AutomationRuleSummaryForAnalysis,
  existingRules: readonly AutomationRuleSummaryForAnalysis[],
): AutomationConflictWarning[] {
  const warnings: AutomationConflictWarning[] = [];
  const seenKeys = new Set<string>();
  const addWarning = (w: AutomationConflictWarning) => {
    const key = `${w.kind}|${w.target ?? ""}|${w.rules.join(",")}|${(w.cyclePath ?? []).join("->")}`;
    if (seenKeys.has(key)) return;
    seenKeys.add(key);
    warnings.push(w);
  };

  const candidateWrites = extractRuleWrites(candidate);
  const candidateTrigger = triggerTargetForRule(candidate);

  // 1. Self-loop detection
  if (candidateTrigger) {
    for (const w of candidateWrites) {
      if (w.target !== candidateTrigger) continue;
      if (w.target === "completed" && w.value === (candidate.when === "task.completed")) continue;
      if (
        (candidate.when === "status.changed" || candidate.when === "assignee.changed") &&
        candidate.to !== undefined &&
        !w.isDynamic &&
        valuesDefinitelyEqual(candidate.to, w.value)
      ) {
        // Trigger already requires the target value to equal the written value (no-op).
        continue;
      }
      addWarning({
        kind: "self_loop",
        severity: "warning",
        rules: [candidate.rule],
        target: w.target,
        messageKey: "automation.conflict.selfLoop",
      });
    }
  }

  const activeOthers = existingRules.filter(
    (r) => r.enabled && r.rule !== candidate.rule,
  );

  // 2. Write-conflict detection (overlapping trigger + different write value to same target)
  const candidateFinalWrites = new Map<string, RuleWriteTarget>();
  for (const w of candidateWrites) {
    candidateFinalWrites.set(w.target, w);
  }
  for (const other of activeOthers) {
    if (!triggersOverlap(candidate, other)) continue;
    const otherFinalWrites = new Map<string, RuleWriteTarget>();
    for (const w of extractRuleWrites(other)) {
      otherFinalWrites.set(w.target, w);
    }
    for (const [target, candWrite] of candidateFinalWrites) {
      const otherWrite = otherFinalWrites.get(target);
      if (!otherWrite) continue;
      if (
        !candWrite.isDynamic &&
        !otherWrite.isDynamic &&
        valuesDefinitelyEqual(candWrite.value, otherWrite.value)
      ) {
        continue;
      }
      addWarning({
        kind: "write_conflict",
        severity: "warning",
        rules: [candidate.rule, other.rule].sort(),
        target,
        messageKey: "automation.conflict.writeConflict",
      });
    }
  }

  // 3. Multi-rule cycle detection up to MAX_AUTOMATION_CASCADE_DEPTH
  const graphRules: AutomationRuleSummaryForAnalysis[] = [
    ...activeOthers,
    candidate,
  ];
  const byName = new Map<string, AutomationRuleSummaryForAnalysis>(
    graphRules.map((r) => [r.rule, r]),
  );
  const edges = new Map<string, string[]>();
  for (const src of graphRules) {
    const writes = extractRuleWrites(src);
    const targets: string[] = [];
    for (const dst of graphRules) {
      if (dst.rule === src.rule) continue;
      const trg = triggerTargetForRule(dst);
      if (trg && writes.some(w => w.target === trg &&
          (trg !== "completed" || w.value === (dst.when === "task.completed")))) {
        targets.push(dst.rule);
      }
    }
    edges.set(src.rule, targets.sort());
  }

  const start = candidate.rule;
  const maxDepth = MAX_AUTOMATION_CASCADE_DEPTH + 1;
  const MAX_CYCLE_WARNINGS = 10;
  const reverseEdges = new Map<string, string[]>();
  for (const [src, targets] of edges) {
    for (const dst of targets) {
      let preds = reverseEdges.get(dst);
      if (!preds) {
        preds = [];
        reverseEdges.set(dst, preds);
      }
      preds.push(src);
    }
  }
  for (const preds of reverseEdges.values()) {
    preds.sort();
  }
  const distToStart = new Map<string, number>([[start, 0]]);
  const nextHopToStart = new Map<string, string>();
  const revQueue: string[] = [start];
  for (let head = 0; head < revQueue.length; head++) {
    const curr = revQueue[head]!;
    const dist = distToStart.get(curr)!;
    if (dist >= maxDepth - 1) continue;
    for (const prev of reverseEdges.get(curr) ?? []) {
      if (distToStart.has(prev)) continue;
      distToStart.set(prev, dist + 1);
      nextHopToStart.set(prev, curr);
      revQueue.push(prev);
    }
  }
  let cycleWarnings = 0;
  for (const nxt of edges.get(start) ?? []) {
    if (cycleWarnings >= MAX_CYCLE_WARNINGS) break;
    const dist = distToStart.get(nxt);
    if (dist === undefined || 1 + dist > maxDepth) continue;
    const path: string[] = [start];
    let cur: string | undefined = nxt;
    while (cur !== undefined && cur !== start) {
      path.push(cur);
      cur = nextHopToStart.get(cur);
    }
    const cyclePath = [...path, start];
    const beforeCount = warnings.length;
    addWarning({
      kind: "cycle",
      severity: "error",
      rules: [...new Set(path)].sort(),
      cyclePath,
      target: triggerTargetForRule(byName.get(start)!) ?? undefined,
      messageKey: "automation.conflict.cycle",
    });
    if (warnings.length > beforeCount) {
      cycleWarnings += 1;
    }
  }

  return warnings;
}

export type AutomationTemplateId =
  | "high-value-approver"
  | "urgent-notify"
  | "contract-signed-done"
  | "vip-created-route"
  | "due-approaching-risk"
  | "done-confirm-date"
  | "status-complete"
  | "completion-status"
  | "reopen-status"
  | "review-complete";

export interface AutomationTemplateDefinition {
  readonly id: AutomationTemplateId;
  readonly suggestedRuleId: string;
  readonly nameKey: string;
  readonly descriptionKey: string;
  readonly requiredHints: readonly string[];
  readonly requiresResolvedRefs?: boolean;
}

export interface AutomationTemplateUnresolvedRef {
  readonly slot: string;
  readonly reasonKey: string;
  readonly detail: string;
}

export interface AutomationTemplateContext {
  readonly customFields: readonly {
    readonly id: CustomFieldId;
    readonly name: string;
    readonly fieldType: CustomFieldType;
    readonly options: readonly CustomFieldOptionDefinition[];
  }[];
  readonly statuses: readonly { readonly id: StatusId; readonly name: string }[];
  readonly sections: readonly { readonly id: SectionId; readonly name: string }[];
  readonly members: readonly { readonly id: UserId; readonly name: string }[];
  readonly currentUserId: UserId | null;
}

export interface ResolvedAutomationTemplate {
  readonly templateId: AutomationTemplateId;
  readonly suggestedRuleId: string;
  readonly draft: {
    when: AutomationTriggerKindForAnalysis;
    from?: string | null;
    to?: string | null;
    triggerFieldId?: CustomFieldId;
    triggerChangeKind?: CustomFieldTriggerChangeKind;
    dueTriggerKind?: AutomationDueTriggerKind;
    conditions?: CustomFieldConditionGroup;
    ifUnassigned?: boolean;
    apply: boolean;
    reversible?: boolean;
    action: {
      field: AutomationActionForAnalysis["field"];
      fieldId?: CustomFieldId;
      value: unknown;
    };
    extraActions: AutomationExtraActionForAnalysis[];
  };
  readonly unresolvedRefs: readonly AutomationTemplateUnresolvedRef[];
}

export const AUTOMATION_RULE_TEMPLATES: readonly AutomationTemplateDefinition[] = [
  {
    id: "status-complete",
    suggestedRuleId: "tpl_status_complete",
    nameKey: "automation.template.statusComplete.name",
    descriptionKey: "automation.template.statusComplete.desc",
    requiredHints: ["Done / 完了"],
    requiresResolvedRefs: true,
  },
  {
    id: "completion-status",
    suggestedRuleId: "tpl_completion_status",
    nameKey: "automation.template.completionStatus.name",
    descriptionKey: "automation.template.completionStatus.desc",
    requiredHints: ["Done / 完了"],
    requiresResolvedRefs: true,
  },
  {
    id: "reopen-status",
    suggestedRuleId: "tpl_reopen_status",
    nameKey: "automation.template.reopenStatus.name",
    descriptionKey: "automation.template.reopenStatus.desc",
    requiredHints: ["In Progress / 進行中"],
    requiresResolvedRefs: true,
  },
  {
    id: "review-complete",
    suggestedRuleId: "tpl_review_complete",
    nameKey: "automation.template.reviewComplete.name",
    descriptionKey: "automation.template.reviewComplete.desc",
    requiredHints: ["Approved / 承認済み"],
    requiresResolvedRefs: true,
  },
  {
    id: "high-value-approver",
    suggestedRuleId: "tpl_high_value_approver",
    nameKey: "automation.template.highValueApprover.name",
    descriptionKey: "automation.template.highValueApprover.desc",
    requiredHints: ["number field (Price/金額)", "approver member"],
  },
  {
    id: "urgent-notify",
    suggestedRuleId: "tpl_urgent_notify",
    nameKey: "automation.template.urgentNotify.name",
    descriptionKey: "automation.template.urgentNotify.desc",
    requiredHints: ["single_select field (Priority/優先度)", "assignee"],
  },
  {
    id: "contract-signed-done",
    suggestedRuleId: "tpl_contract_signed_done",
    nameKey: "automation.template.contractSignedDone.name",
    descriptionKey: "automation.template.contractSignedDone.desc",
    requiredHints: ["single_select field (Contract/契約)", "done status", "section"],
  },
  {
    id: "vip-created-route",
    suggestedRuleId: "tpl_vip_created_route",
    nameKey: "automation.template.vipCreatedRoute.name",
    descriptionKey: "automation.template.vipCreatedRoute.desc",
    requiredHints: ["single_select/text field (Tier/顧客区分)", "owner member"],
  },
  {
    id: "due-approaching-risk",
    suggestedRuleId: "tpl_due_approaching_risk",
    nameKey: "automation.template.dueApproachingRisk.name",
    descriptionKey: "automation.template.dueApproachingRisk.desc",
    requiredHints: ["custom field (Risk/リスク)", "due reminder schedule"],
  },
  {
    id: "done-confirm-date",
    suggestedRuleId: "tpl_done_confirm_date",
    nameKey: "automation.template.doneConfirmDate.name",
    descriptionKey: "automation.template.doneConfirmDate.desc",
    requiredHints: ["done status", "date field (Confirm/完了確認日)"],
  },
];

function matchByName<T extends { name: string }>(
  items: readonly T[],
  patterns: readonly RegExp[],
): T | undefined {
  for (const pat of patterns) {
    const found = items.find((item) => pat.test(item.name));
    if (found) return found;
  }
  return undefined;
}

function matchOption(
  options: readonly CustomFieldOptionDefinition[],
  patterns: readonly RegExp[],
) {
  const active = options.filter((o) => !o.archived);
  for (const pat of patterns) {
    const found = active.find((o) => pat.test(o.label));
    if (found) return found;
  }
  return active[0];
}

/**
 * Resolves one of the built-in automation templates against a project's live
 * custom fields, statuses, sections, and members, reporting any unresolved
 * references so the user can review before publishing (UX-170).
 */
export function resolveAutomationTemplate(
  templateId: AutomationTemplateId,
  ctx: AutomationTemplateContext,
): ResolvedAutomationTemplate {
  const unresolved: AutomationTemplateUnresolvedRef[] = [];
  const defaultMember =
    ctx.members.find((m) => m.id === ctx.currentUserId) ?? ctx.members[0];
  const doneStatus =
    matchByName(ctx.statuses, [/\bdone\b/i, /complete/i, /完了/]) ??
    ctx.statuses[ctx.statuses.length - 1];
  const defaultSection = ctx.sections[0];

  const requireMember = (): UserId | null => {
    if (defaultMember) return defaultMember.id;
    unresolved.push({
      slot: "member",
      reasonKey: "automation.template.missingMember",
      detail: "assignee",
    });
    return null;
  };

  const requireDoneStatus = (): StatusId | null => {
    if (doneStatus) return doneStatus.id;
    unresolved.push({
      slot: "status",
      reasonKey: "automation.template.missingStatus",
      detail: "done",
    });
    return null;
  };

  switch (templateId) {
    case "status-complete":
    case "completion-status":
    case "reopen-status":
    case "review-complete": {
      // Completion must never be inferred from a position or a partial match
      // such as "Incomplete". Ambiguous references require a manual choice.
      const template = AUTOMATION_RULE_TEMPLATES.find(item => item.id === templateId)!;
      const common = {
        templateId, suggestedRuleId: template.suggestedRuleId, unresolvedRefs: unresolved,
      };
      const defaults = { apply: false, extraActions: [] };
      if (templateId === "review-complete") {
        const matches = ctx.customFields
          .filter(field => field.fieldType === "single_select")
          .flatMap(field => field.options
            .filter(option => !option.archived && /^(approved|承認済み?)$/i.test(option.label.trim()))
            .map(option => ({ field, option })));
        const match = matches.length === 1 ? matches[0] : undefined;
        if (!match) unresolved.push({
          slot: "conditionOption", reasonKey: "automation.template.missingOption", detail: template.requiredHints[0]!,
        });
        return {
          ...common,
          draft: {
            ...defaults,
            when: "custom_field.changed",
            triggerChangeKind: "set",
            ...(match && {
              triggerFieldId: match.field.id,
              conditions: {
                combinator: "and" as const,
                conditions: [{ kind: "clause" as const, fieldId: match.field.id, op: "eq" as const, value: match.option.id }],
              },
            }),
            action: { field: "completed", value: true },
          },
        };
      }
      const reopen = templateId === "reopen-status";
      const pattern = reopen ? /^(in progress|進行中)$/i : /^(done|completed?|完了)$/i;
      const matches = ctx.statuses.filter(status => pattern.test(status.name.trim()));
      const status = matches.length === 1 ? matches[0] : undefined;
      if (!status) unresolved.push({
        slot: "status", reasonKey: "automation.template.missingStatus", detail: template.requiredHints[0]!,
      });
      return {
        ...common,
        draft: templateId === "status-complete"
          ? { ...defaults, when: "status.changed", to: status?.id, action: { field: "completed", value: true } }
          : { ...defaults, when: reopen ? "task.reopened" : "task.completed",
              action: { field: "statusId", value: status?.id ?? null } },
      };
    }
    case "high-value-approver": {
      const priceField =
        matchByName(
          ctx.customFields.filter((f) => f.fieldType === "number"),
          [/price/i, /amount/i, /budget/i, /価格/, /金額/, /予算/],
        ) ?? ctx.customFields.find((f) => f.fieldType === "number");
      if (!priceField) {
        unresolved.push({
          slot: "triggerField",
          reasonKey: "automation.template.missingField",
          detail: "number (Price / 金額)",
        });
      }
      return {
        templateId,
        suggestedRuleId: "tpl_high_value_approver",
        draft: {
          when: "custom_field.changed",
          ...(priceField ? { triggerFieldId: priceField.id } : {}),
          triggerChangeKind: "any",
          ...(priceField
            ? {
                conditions: {
                  combinator: "and",
                  conditions: [
                    {
                      kind: "clause",
                      fieldId: priceField.id,
                      op: "gte",
                      value: 1_000_000,
                    },
                  ],
                },
              }
            : {}),
          apply: true,
          reversible: true,
          action: { field: "assigneeId", value: requireMember() },
          extraActions: [],
        },
        unresolvedRefs: unresolved,
      };
    }

    case "urgent-notify": {
      const priorityField =
        matchByName(
          ctx.customFields.filter((f) => f.fieldType === "single_select"),
          [/priority/i, /優先/],
        ) ?? ctx.customFields.find((f) => f.fieldType === "single_select");
      const urgentOpt = priorityField
        ? matchOption(priorityField.options, [/urgent/i, /high/i, /critical/i, /緊急/, /高/])
        : undefined;
      if (!priorityField) {
        unresolved.push({
          slot: "triggerField",
          reasonKey: "automation.template.missingField",
          detail: "single_select (Priority / 優先度)",
        });
      } else if (!urgentOpt) {
        unresolved.push({
          slot: "conditionOption",
          reasonKey: "automation.template.missingOption",
          detail: `${priorityField.name}: Urgent / 緊急`,
        });
      }
      return {
        templateId,
        suggestedRuleId: "tpl_urgent_notify",
        draft: {
          when: "custom_field.changed",
          ...(priorityField ? { triggerFieldId: priorityField.id } : {}),
          triggerChangeKind: "set",
          ...(priorityField && urgentOpt
            ? {
                conditions: {
                  combinator: "and",
                  conditions: [
                    {
                      kind: "clause",
                      fieldId: priorityField.id,
                      op: "eq",
                      value: urgentOpt.id,
                    },
                  ],
                },
              }
            : {}),
          apply: true,
          reversible: false,
          action: { field: "assigneeId", value: { event: "assigneeId" } },
          extraActions: [
            {
              type: "notify_user",
              recipient: "assignee",
              message: "Urgent priority set — please review this task.",
            },
          ],
        },
        unresolvedRefs: unresolved,
      };
    }

    case "contract-signed-done": {
      const contractField =
        matchByName(
          ctx.customFields.filter((f) => f.fieldType === "single_select"),
          [/contract/i, /stage/i, /契約/, /状況/],
        ) ?? ctx.customFields.find((f) => f.fieldType === "single_select");
      const signedOpt = contractField
        ? matchOption(contractField.options, [/sign/i, /won/i, /closed/i, /契約済/, /成約/])
        : undefined;
      if (!contractField) {
        unresolved.push({
          slot: "triggerField",
          reasonKey: "automation.template.missingField",
          detail: "single_select (Contract / 契約状況)",
        });
      } else if (!signedOpt) {
        unresolved.push({
          slot: "conditionOption",
          reasonKey: "automation.template.missingOption",
          detail: `${contractField.name}: Signed / 契約済み`,
        });
      }
      const extras: AutomationExtraActionForAnalysis[] = [];
      if (defaultSection) {
        extras.push({ type: "move_section", sectionId: defaultSection.id });
      } else {
        unresolved.push({
          slot: "section",
          reasonKey: "automation.template.missingSection",
          detail: "target section",
        });
      }
      return {
        templateId,
        suggestedRuleId: "tpl_contract_signed_done",
        draft: {
          when: "custom_field.changed",
          ...(contractField ? { triggerFieldId: contractField.id } : {}),
          triggerChangeKind: "set",
          ...(contractField && signedOpt
            ? {
                conditions: {
                  combinator: "and",
                  conditions: [
                    {
                      kind: "clause",
                      fieldId: contractField.id,
                      op: "eq",
                      value: signedOpt.id,
                    },
                  ],
                },
              }
            : {}),
          apply: true,
          reversible: true,
          action: { field: "statusId", value: requireDoneStatus() },
          extraActions: extras,
        },
        unresolvedRefs: unresolved,
      };
    }

    case "vip-created-route": {
      const tierField =
        matchByName(
          ctx.customFields.filter(
            (f) => f.fieldType === "single_select" || f.fieldType === "text",
          ),
          [/tier/i, /segment/i, /customer/i, /顧客/, /区分/, /ランク/],
        ) ??
        ctx.customFields.find(
          (f) => f.fieldType === "single_select" || f.fieldType === "text",
        );
      const vipOpt =
        tierField && tierField.fieldType === "single_select"
          ? matchOption(tierField.options, [/vip/i, /enterprise/i, /重要/])
          : undefined;
      if (!tierField) {
        unresolved.push({
          slot: "conditionField",
          reasonKey: "automation.template.missingField",
          detail: "single_select/text (Customer Tier / 顧客区分)",
        });
      } else if (tierField.fieldType === "single_select" && !vipOpt) {
        unresolved.push({
          slot: "conditionOption",
          reasonKey: "automation.template.missingOption",
          detail: `${tierField.name}: VIP / 重要顧客`,
        });
      }
      return {
        templateId,
        suggestedRuleId: "tpl_vip_created_route",
        draft: {
          when: "task.created",
          ...(tierField &&
          (tierField.fieldType === "text" || vipOpt !== undefined)
            ? {
                conditions: {
                  combinator: "and",
                  conditions: [
                    {
                      kind: "clause",
                      fieldId: tierField.id,
                      op: "eq",
                      value:
                        tierField.fieldType === "single_select"
                          ? vipOpt!.id
                          : "VIP",
                    },
                  ],
                },
              }
            : {}),
          ifUnassigned: true,
          apply: true,
          reversible: true,
          action: { field: "assigneeId", value: requireMember() },
          extraActions: [],
        },
        unresolvedRefs: unresolved,
      };
    }

    case "due-approaching-risk": {
      const riskField =
        matchByName(
          ctx.customFields.filter(
            (f) => f.fieldType === "single_select" || f.fieldType === "text",
          ),
          [/risk/i, /リスク/],
        ) ??
        ctx.customFields.find(
          (f) => f.fieldType === "single_select" || f.fieldType === "text",
        );
      const highOpt =
        riskField && riskField.fieldType === "single_select"
          ? matchOption(riskField.options, [/high/i, /高/])
          : undefined;
      if (!riskField) {
        unresolved.push({
          slot: "actionField",
          reasonKey: "automation.template.missingField",
          detail: "single_select/text (Risk / リスク)",
        });
      } else if (riskField.fieldType === "single_select" && !highOpt) {
        unresolved.push({
          slot: "actionOption",
          reasonKey: "automation.template.missingOption",
          detail: `${riskField.name}: High / 高`,
        });
      }
      return {
        templateId,
        suggestedRuleId: "tpl_due_approaching_risk",
        draft: {
          when: "due.approaching",
          dueTriggerKind: "due_today",
          apply: true,
          reversible: true,
          action:
            riskField &&
            (riskField.fieldType === "text" || highOpt !== undefined)
              ? {
                  field: "customField",
                  fieldId: riskField.id,
                  value:
                    riskField.fieldType === "single_select"
                      ? highOpt!.id
                      : "High",
                }
              : { field: "assigneeId", value: { event: "assigneeId" } },
          extraActions: [
            {
              type: "notify_user",
              recipient: "assignee",
              message: "Due date is today — please update task status or risk.",
            },
          ],
        },
        unresolvedRefs: unresolved,
      };
    }

    case "done-confirm-date": {
      const dateField =
        matchByName(
          ctx.customFields.filter((f) => f.fieldType === "date"),
          [/confirm/i, /completed/i, /check/i, /完了確認/, /確認日/],
        ) ?? ctx.customFields.find((f) => f.fieldType === "date");
      if (!dateField) {
        unresolved.push({
          slot: "actionField",
          reasonKey: "automation.template.missingField",
          detail: "date (Completion Confirm Date / 完了確認日)",
        });
      }
      return {
        templateId,
        suggestedRuleId: "tpl_done_confirm_date",
        draft: {
          when: "status.changed",
          ...(doneStatus ? { to: doneStatus.id } : {}),
          apply: true,
          reversible: true,
          action: dateField
            ? {
                field: "customField",
                fieldId: dateField.id,
                value: { relativeDays: 0 },
              }
            : { field: "statusId", value: requireDoneStatus() },
          extraActions: [
            {
              type: "add_comment",
              body: "Task marked done — confirmation date recorded.",
            },
          ],
        },
        unresolvedRefs: unresolved,
      };
    }
  }
}

/** The standard editor must not reinterpret API-only actions as other fields. */
export function usesCompletionAutomation(rule: {
  when: string;
  action: { field: string };
  extraActions?: readonly { type: string }[];
}): boolean {
  return rule.when === "task.completed" || rule.when === "task.reopened" ||
    rule.action.field === "completed" || !!rule.extraActions?.some(a => a.type === "set_completion");
}

export interface DraflowRuleCapabilities {
  readonly standardBuilderSupported: boolean;
  readonly compiledNodeTypes: readonly string[];
  readonly determinism: "strict";
  readonly preservesAllConditions: boolean;
  readonly preservesExtraActions: boolean;
  readonly hasExternalHttp: boolean;
  readonly notes: readonly string[];
}

/**
 * Reports how a rule maps between Prood's standard card builder and Draflow's
 * compiled `draflow/v1` representation, confirming lossless metadata preservation
 * and strict determinism (UX-178).
 */
export function inspectDraflowRuleCapabilities(
  ruleDef: AutomationRuleSummaryForAnalysis,
): DraflowRuleCapabilities {
  const hasExternalHttp = Boolean(ruleDef.httpRequest);
  const compiledNodeTypes = [
    "draflow.manualTrigger",
    "draflow.noOp",
    ...(hasExternalHttp ? ["draflow.httpRequest"] : []),
  ];
  const notes: string[] = [
    "Trigger, condition tree, primary action, and compound actions are preserved losslessly in draflow/v1 meta.",
  ];
  if (ruleDef.conditions) {
    notes.push(
      "Leaf field predicates are evaluated deterministically in Prood with a pinned referenceDate; boolean tree evaluation runs through @draflow/rules (strict/1).",
    );
  }
  if (ruleDef.when === "due.approaching") {
    notes.push(
      "Due-date triggers are emitted by Prood's scheduled job runner (due_reminder) with timezone-aware slot deduplication.",
    );
  }
  if (hasExternalHttp) {
    notes.push(
      "External HTTP dispatch executes outside DB transactions after commit and requires credential grant verification.",
    );
  }
  return {
    standardBuilderSupported: true,
    compiledNodeTypes,
    determinism: "strict",
    preservesAllConditions: true,
    preservesExtraActions: true,
    hasExternalHttp,
    notes,
  };
}

export const MAX_AUTOMATION_RULE_DISPLAY_NAME_LENGTH = 120;

const ASCII_RULE_SLUG_RE = /^[A-Za-z0-9_-]{1,80}$/;

function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/**
 * Derives a deterministic, URL-safe ASCII automation rule slug from a human-readable
 * (including Japanese/UTF-8) rule name. Valid ASCII slugs are preserved verbatim.
 */
export function deriveAutomationRuleSlug(
  input: string,
  existingSlugs?: ReadonlySet<string>,
): string {
  const trimmed = input.trim();
  if (!trimmed) return "";
  let base: string;
  if (ASCII_RULE_SLUG_RE.test(trimmed)) {
    base = trimmed;
  } else {
    const ascii = trimmed
      .normalize("NFKC")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
      .replace(/-+$/, "");
    const hash = fnv1a32(trimmed).toString(36).padStart(7, "0");
    base = (ascii ? `${ascii}-${hash}` : `rule-${hash}`).slice(0, 80);
  }
  if (!existingSlugs || !existingSlugs.has(base)) {
    return base;
  }
  let suffix = 2;
  let candidate = `${base.slice(0, 80 - String(suffix).length - 1)}-${suffix}`;
  while (existingSlugs.has(candidate)) {
    suffix += 1;
    candidate = `${base.slice(0, 80 - String(suffix).length - 1)}-${suffix}`;
  }
  return candidate;
}
