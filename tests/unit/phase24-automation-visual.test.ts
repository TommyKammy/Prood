import { describe, expect, it } from "vitest";
import {
  analyzeAutomationRuleConflicts,
  AUTOMATION_RULE_TEMPLATES,
  inspectDraflowRuleCapabilities,
  resolveAutomationTemplate,
  type CustomFieldId,
  type CustomFieldOptionId,
  type ProjectId,
  type SectionId,
  type StatusId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";
import {
  compileRuleToDraflowWorkflow,
  matchesTrigger,
  parseRule,
} from "@prood/application";

const WS = "wks_01j00000000000000000000001" as WorkspaceId;
const PRJ = "prj_01j00000000000000000000001" as ProjectId;
const USR_A = "usr_01j0000000000000000000000a" as UserId;
const USR_B = "usr_01j0000000000000000000000b" as UserId;
const STS_TODO = "sts_01j0000000000000000000000a" as StatusId;
const STS_DONE = "sts_01j0000000000000000000000b" as StatusId;
const SEC_1 = "sec_01j00000000000000000000001" as SectionId;
const CFD_PRICE = "cfd_01j00000000000000000000001" as CustomFieldId;
const CFD_STAGE = "cfd_01j00000000000000000000002" as CustomFieldId;
const CFO_1 = "cfo_01j00000000000000000000001" as CustomFieldOptionId;

describe("Phase 24 automation visual domain helpers (UX-168..178)", () => {
  it("detects self-loops, write conflicts, and multi-rule cycles (UX-176)", () => {
    const selfLoop = analyzeAutomationRuleConflicts(
      {
        rule: "self_status",
        revision: 1,
        enabled: true,
        when: "status.changed",
        action: { field: "statusId", value: STS_DONE },
      },
      [],
    );
    expect(selfLoop.some((w) => w.kind === "self_loop" && w.target === "statusId")).toBe(true);

    // Trigger `to` matching written value is a no-op and must not warn as self-loop
    const noOp = analyzeAutomationRuleConflicts(
      {
        rule: "noop_status",
        revision: 1,
        enabled: true,
        when: "status.changed",
        to: STS_DONE,
        action: { field: "statusId", value: STS_DONE },
      },
      [],
    );
    expect(noOp.some((w) => w.kind === "self_loop")).toBe(false);

    // Overlapping trigger writing conflicting assignee values
    const conflict = analyzeAutomationRuleConflicts(
      {
        rule: "rule_b",
        revision: 1,
        enabled: true,
        when: "custom_field.changed",
        triggerFieldId: CFD_PRICE,
        action: { field: "assigneeId", value: USR_B },
      },
      [
        {
          rule: "rule_a",
          revision: 1,
          enabled: true,
          when: "custom_field.changed",
          triggerFieldId: CFD_PRICE,
          action: { field: "assigneeId", value: USR_A },
        },
      ],
    );
    expect(conflict.some((w) => w.kind === "write_conflict" && w.target === "assigneeId")).toBe(true);

    // Cycle A (price -> stage) and B (stage -> price)
    const cycle = analyzeAutomationRuleConflicts(
      {
        rule: "rule_a",
        revision: 1,
        enabled: true,
        when: "custom_field.changed",
        triggerFieldId: CFD_PRICE,
        action: { field: "customField", fieldId: CFD_STAGE, value: CFO_1 },
      },
      [
        {
          rule: "rule_b",
          revision: 1,
          enabled: true,
          when: "custom_field.changed",
          triggerFieldId: CFD_STAGE,
          action: { field: "customField", fieldId: CFD_PRICE, value: 100 },
        },
      ],
    );
    expect(cycle.some((w) => w.kind === "cycle" && w.severity === "error")).toBe(true);

    // 16-rule clique must remain bounded and fast (Codex P2 4987891379)
    const cliqueOthers = Array.from({ length: 15 }, (_, i) => ({
      rule: `status_rule_${String(i).padStart(2, "0")}`,
      revision: 1,
      enabled: true,
      when: "status.changed" as const,
      action: { field: "statusId" as const, value: STS_DONE },
    }));
    const t0 = performance.now();
    const cliqueWarnings = analyzeAutomationRuleConflicts(
      {
        rule: "status_candidate",
        revision: 1,
        enabled: true,
        when: "status.changed",
        action: { field: "statusId", value: STS_TODO },
      },
      cliqueOthers,
    );
    const elapsedMs = performance.now() - t0;
    const cycleWarnings = cliqueWarnings.filter((w) => w.kind === "cycle");
    expect(cycleWarnings.length).toBeGreaterThan(0);
    expect(cycleWarnings.length).toBeLessThanOrEqual(10);
    expect(elapsedMs).toBeLessThan(500);
  });

  it("resolves all 10 templates and reports unresolved refs when project lacks fields (UX-170)", () => {
    expect(AUTOMATION_RULE_TEMPLATES).toHaveLength(10);

    const missing = resolveAutomationTemplate("high-value-approver", {
      customFields: [],
      statuses: [{ id: STS_TODO, name: "Todo" }],
      sections: [],
      members: [{ id: USR_A, name: "Admin" }],
      currentUserId: USR_A,
    });
    expect(missing.unresolvedRefs.some((r) => r.slot === "triggerField")).toBe(true);

    const matched = resolveAutomationTemplate("high-value-approver", {
      customFields: [
        { id: CFD_PRICE, name: "Price", fieldType: "number", options: [] },
      ],
      statuses: [
        { id: STS_TODO, name: "Todo" },
        { id: STS_DONE, name: "Done" },
      ],
      sections: [{ id: SEC_1, name: "Approved" }],
      members: [{ id: USR_A, name: "Admin" }],
      currentUserId: USR_A,
    });
    expect(matched.unresolvedRefs).toEqual([]);
    expect(matched.draft.triggerFieldId).toBe(CFD_PRICE);
    expect(matched.draft.action.value).toBe(USR_A);
  });

  it("resolves opt-in completion templates only with unambiguous active matches", () => {
    const empty = { customFields: [], statuses: [], sections: [], members: [], currentUserId: null };
    const todo = { id: STS_TODO, name: "未完了" };
    const done = { id: STS_DONE, name: "完了" };
    const option = { id: CFO_1, label: "Approved", color: "purple" as const, position: 0, archived: false };
    const field = { id: CFD_STAGE, name: "Review", fieldType: "single_select" as const, options: [option] };
    const templates = AUTOMATION_RULE_TEMPLATES.filter(tpl => tpl.requiresResolvedRefs);
    expect(templates.map(tpl => tpl.id)).toEqual([
      "status-complete", "completion-status", "reopen-status", "review-complete",
    ]);
    for (const { id } of templates) {
      const unresolved = resolveAutomationTemplate(id, {
        ...empty, statuses: [todo, { ...done, name: "Incomplete" }],
        customFields: [{ ...field, options: [{ ...option, archived: true }] }],
      });
      expect(unresolved.unresolvedRefs).toHaveLength(1);
      const resolved = resolveAutomationTemplate(id, {
        ...empty, statuses: [{ ...todo, name: "進行中" }, done], customFields: [field],
      });
      expect(resolved.unresolvedRefs).toEqual([]);
      expect(resolved.draft.apply).toBe(false);
      expect(parseRule(resolved.draft)).not.toBeNull();
    }
    expect(resolveAutomationTemplate("status-complete", {
      ...empty, statuses: [done, { ...todo, name: "Done" }],
    }).unresolvedRefs).toHaveLength(1);
    expect(resolveAutomationTemplate("review-complete", {
      ...empty, customFields: [field, { ...field, id: CFD_PRICE }],
    }).unresolvedRefs).toHaveLength(1);
  });

  it("parses, matches, and compiles due.approaching, move_section, and notify_user losslessly (UX-172/173/178)", () => {
    const def = parseRule({
      when: "due.approaching",
      dueTriggerKind: "due_today",
      apply: true,
      reversible: true,
      action: { field: "statusId", value: STS_DONE },
      extraActions: [
        { type: "move_section", sectionId: SEC_1 },
        { type: "notify_user", recipient: "assignee", message: "Due today!" },
      ],
    });
    expect(def).not.toBeNull();
    expect(
      matchesTrigger(def!, "due-rule", "task.due.today", { assigneeId: USR_A }),
    ).toBe(true);
    expect(
      matchesTrigger(def!, "due-rule", "task.due.overdue", { assigneeId: USR_A }),
    ).toBe(false);

    // Rejects dueTriggerKind on non-due trigger
    expect(
      parseRule({
        when: "manual",
        dueTriggerKind: "due_today",
        action: { field: "statusId", value: STS_DONE },
      }),
    ).toBeNull();

    const workflow = compileRuleToDraflowWorkflow({
      workspaceId: WS,
      projectId: PRJ,
      ruleId: "due-rule",
      definition: def!,
    });
    expect(workflow.meta?.dueTriggerKind).toBe("due_today");
    expect(workflow.meta?.extraActionTypes).toEqual(["move_section", "notify_user"]);

    const cap = inspectDraflowRuleCapabilities({
      rule: "due-rule",
      revision: 1,
      enabled: true,
      when: def!.when,
      dueTriggerKind: def!.dueTriggerKind,
      action: { field: "statusId", value: STS_DONE },
      extraActions: def!.extraActions,
    });
    expect(cap.determinism).toBe("strict");
    expect(cap.preservesAllConditions).toBe(true);
    expect(cap.preservesExtraActions).toBe(true);
  });
});
