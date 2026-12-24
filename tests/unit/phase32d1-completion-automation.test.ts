import { describe, expect, it } from "vitest";
import { matchesTrigger, parseRule } from "@prood/application";
import { encodeAutomationRuleForTemplate, decodeAndSanitizeAutomationRule, analyzeAutomationRuleConflicts, inspectDraflowRuleCapabilities } from "@prood/domain";

describe("Phase 32-D1 rule contract", () => {
  const action = { field: "completed", value: true } as const;
  const rule = { rule: "finish", revision: 1, enabled: true, when: "status.changed", action } as const;

  it("never broadens a filtered completion rule when its status cannot be mapped", () => {
    const map = new Map<string, string>();
    const definition = { when: "status.changed", to: "missing", action };
    expect(encodeAutomationRuleForTemplate(definition, {
      statusKeyById: map, sectionKeyById: map, fieldKeyById: map, optionKeyById: map,
    }).ok).toBe(false);
    expect(decodeAndSanitizeAutomationRule(definition, {
      statusIdByKey: map, sectionIdByKey: map, fieldIdByKey: map, optionIdByKey: map,
    }).ok).toBe(false);
  });

  it("only accepts explicit booleans and a single completion write per operation", () => {
    for (const value of [true, false]) {
      const definition = { when: "manual", action: { field: "completed", value } };
      expect(parseRule(definition)).toEqual(definition);
      expect(parseRule({ ...definition, extraActions: [{ type: "set_completion", completed: !value }] })).toBeNull();
    }
    for (const value of [null, "false", 1, { event: "completed" }, undefined]) {
      expect(parseRule({ when: "manual", action: { field: "completed", value } })).toBeNull();
      expect(parseRule({ when: "manual", action: { field: "statusId", value: null },
        extraActions: [{ type: "set_completion", completed: value }] })).toBeNull();
    }
    expect(parseRule({ when: "task.completed", from: null, action })).toBeNull();
    expect(parseRule({ when: "manual", action, extraActions: [
      { type: "request_approval", approverUserId: "usr_01j00000000000000000000000" },
    ] })).toBeNull();
  });

  it("only matches observed changes, including reopening through task start", () => {
    const now = "2026-12-21T12:00:00.000Z";
    const transition = (before: unknown, after: unknown) => ({
      before: { completedAt: before }, after: { completedAt: after, assigneeId: null },
    });
    for (const when of ["task.completed", "task.reopened"] as const) {
      const def = { when, action };
      const event = when === "task.completed" ? transition(null, now) : transition(now, null);
      expect(matchesTrigger(def, "rule", "task.updated", event)).toBe(true);
      expect(matchesTrigger(def, "rule", "task.started", event)).toBe(true);
      expect(matchesTrigger(def, "rule", "task.created", event)).toBe(false);
      for (const payload of [{}, { ...event, compensation: true }, transition(now, now),
        transition(null, null), transition(undefined, now), transition(null, "invalid"),
        transition(now, undefined), transition(event.after.completedAt, event.before.completedAt)]) {
        expect(matchesTrigger(def, "rule", "task.updated", payload)).toBe(false);
      }
      expect(matchesTrigger({ ...def, ifUnassigned: true }, "rule", "task.updated",
        { ...event, after: { ...event.after, assigneeId: "assigned" } })).toBe(false);
    }
  });

  it("distinguishes opposite transitions and reports cycles and conflicting writes", () => {
    const reply = { ...rule, rule: "sync", when: "task.completed", action: { field: "statusId", value: null } } as const;
    expect(analyzeAutomationRuleConflicts(rule, [reply]).map(w => w.kind)).toContain("cycle");
    expect(analyzeAutomationRuleConflicts(rule, [{ ...reply, when: "task.reopened" }])).toEqual([]);
    expect(analyzeAutomationRuleConflicts({ ...rule, when: "task.completed" }, [])).toEqual([]);
    expect(analyzeAutomationRuleConflicts({ ...rule, when: "task.reopened" }, [])[0]?.kind).toBe("self_loop");
    expect(analyzeAutomationRuleConflicts(rule, [{ ...rule, rule: "undo",
      action: { field: "assigneeId", value: null }, extraActions: [{ type: "set_completion", completed: false }],
    }]).map(w => w.kind)).toContain("write_conflict");
    expect(inspectDraflowRuleCapabilities(rule).standardBuilderSupported).toBe(false);
  });
});
