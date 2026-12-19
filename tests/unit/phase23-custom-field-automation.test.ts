import { describe, expect, it } from "vitest";
import {
  compileRuleToDraflowWorkflow,
  evaluateRuleConditionsWithDraflow,
  inspectDraflowWorkflowConstraints,
  parseRule,
} from "@prood/application";
import {
  addIsoDays,
  areCustomFieldValuesEqual,
  evaluateCustomFieldConditionGroup,
  parseCustomFieldConditionGroup,
  validateConditionGroupAgainstFields,
  type CustomFieldConditionGroup,
  type CustomFieldId,
  type CustomFieldOptionDefinition,
  type CustomFieldOptionId,
  type CustomFieldType,
  type ProjectId,
  type StatusId,
  type UserId,
  type WorkspaceId,
} from "@prood/domain";

const WS = "wks_01hq0000000000000000000001" as WorkspaceId;
const PRJ = "prj_01hq0000000000000000000001" as ProjectId;
const STS = "sts_01hq0000000000000000000001" as StatusId;
const USR_1 = "usr_01hq0000000000000000000001" as UserId;
const USR_2 = "usr_01hq0000000000000000000002" as UserId;

const F_PRICE = "cfd_01hq0000000000000000000001" as CustomFieldId;
const F_DATE = "cfd_01hq0000000000000000000002" as CustomFieldId;
const F_TIER = "cfd_01hq0000000000000000000003" as CustomFieldId;
const F_TAGS = "cfd_01hq0000000000000000000004" as CustomFieldId;
const F_OWNER = "cfd_01hq0000000000000000000005" as CustomFieldId;
const F_FLAG = "cfd_01hq0000000000000000000006" as CustomFieldId;
const F_NOTE = "cfd_01hq0000000000000000000007" as CustomFieldId;
const F_DELETED = "cfd_01hq0000000000000000000099" as CustomFieldId;

const OPT_A = "cfo_01hq0000000000000000000001" as CustomFieldOptionId;
const OPT_B = "cfo_01hq0000000000000000000002" as CustomFieldOptionId;
const OPT_C = "cfo_01hq0000000000000000000003" as CustomFieldOptionId;

const FIELDS = new Map<
  CustomFieldId,
  { fieldType: CustomFieldType; name: string; options: CustomFieldOptionDefinition[] }
>([
  [F_PRICE, { fieldType: "number", name: "Price", options: [] }],
  [F_DATE, { fieldType: "date", name: "Close Date", options: [] }],
  [
    F_TIER,
    {
      fieldType: "single_select",
      name: "Tier",
      options: [
        { id: OPT_A, label: "VIP", color: "purple", position: 0, archived: false },
        { id: OPT_B, label: "Standard", color: "blue", position: 1, archived: false },
      ],
    },
  ],
  [
    F_TAGS,
    {
      fieldType: "multi_select",
      name: "Tags",
      options: [
        { id: OPT_A, label: "Legal", color: "red", position: 0, archived: false },
        { id: OPT_B, label: "Finance", color: "amber", position: 1, archived: false },
        { id: OPT_C, label: "Security", color: "green", position: 2, archived: false },
      ],
    },
  ],
  [F_OWNER, { fieldType: "user", name: "Reviewer", options: [] }],
  [F_FLAG, { fieldType: "boolean", name: "Expedited", options: [] }],
  [F_NOTE, { fieldType: "text", name: "Region", options: [] }],
]);

describe("Phase 23 custom-field automation domain & Draflow bridge", () => {
  it("handles numeric boundaries, 0 vs unset, and -0 normalization", () => {
    const gteMillion: CustomFieldConditionGroup = {
      combinator: "and",
      conditions: [{ kind: "clause", fieldId: F_PRICE, op: "gte", value: 1_000_000 }],
    };
    expect(
      evaluateCustomFieldConditionGroup({
        group: gteMillion,
        values: { [F_PRICE]: 999_999 },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(false);
    expect(
      evaluateCustomFieldConditionGroup({
        group: gteMillion,
        values: { [F_PRICE]: 1_000_000 },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(true);
    expect(
      evaluateCustomFieldConditionGroup({
        group: gteMillion,
        values: { [F_PRICE]: 1_000_001 },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(true);
    expect(
      evaluateCustomFieldConditionGroup({
        group: gteMillion,
        values: {},
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(false);

    const isEmptyGroup: CustomFieldConditionGroup = {
      combinator: "and",
      conditions: [{ kind: "clause", fieldId: F_PRICE, op: "is_empty" }],
    };
    expect(
      evaluateCustomFieldConditionGroup({
        group: isEmptyGroup,
        values: { [F_PRICE]: 0 },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(false);
    expect(
      evaluateCustomFieldConditionGroup({
        group: isEmptyGroup,
        values: {},
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(true);
    expect(areCustomFieldValuesEqual(-0, 0)).toBe(true);
    expect(areCustomFieldValuesEqual(0, null)).toBe(false);
  });

  it("handles date operators, month-end, leap year, and pinned referenceDate", () => {
    expect(addIsoDays("2026-01-31", 1)).toBe("2026-02-01");
    expect(addIsoDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(addIsoDays("2024-02-29", 1)).toBe("2024-03-01");
    expect(addIsoDays("2026-03-01", -1)).toBe("2026-02-28");

    const next7: CustomFieldConditionGroup = {
      combinator: "and",
      conditions: [{ kind: "clause", fieldId: F_DATE, op: "within_next_days", days: 7 }],
    };
    expect(
      evaluateCustomFieldConditionGroup({
        group: next7,
        values: { [F_DATE]: "2026-12-19" },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(true);
    expect(
      evaluateCustomFieldConditionGroup({
        group: next7,
        values: { [F_DATE]: "2026-12-26" },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(true);
    expect(
      evaluateCustomFieldConditionGroup({
        group: next7,
        values: { [F_DATE]: "2026-12-27" },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(false);
    expect(
      evaluateCustomFieldConditionGroup({
        group: next7,
        values: { [F_DATE]: "2026-12-18" },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(false);
  });

  it("handles select/multi-select, boolean false vs unset, user, and text operators", () => {
    expect(areCustomFieldValuesEqual([OPT_B, OPT_A], [OPT_A, OPT_B])).toBe(true);
    expect(areCustomFieldValuesEqual(false, null)).toBe(false);

    const group: CustomFieldConditionGroup = {
      combinator: "and",
      conditions: [
        { kind: "clause", fieldId: F_TIER, op: "in", optionIds: [OPT_A, OPT_B] },
        { kind: "clause", fieldId: F_TAGS, op: "contains_all", optionIds: [OPT_A, OPT_B] },
        { kind: "clause", fieldId: F_OWNER, op: "eq", value: USR_1 },
        { kind: "clause", fieldId: F_FLAG, op: "is_false" },
        { kind: "clause", fieldId: F_NOTE, op: "starts_with", value: "tok" },
      ],
    };
    expect(validateConditionGroupAgainstFields(group, FIELDS)).toBe(true);

    const res = evaluateRuleConditionsWithDraflow({
      group,
      values: {
        [F_TIER]: OPT_A,
        [F_TAGS]: [OPT_B, OPT_A, OPT_C],
        [F_OWNER]: USR_1,
        [F_FLAG]: false,
        [F_NOTE]: "Tokyo HQ",
      },
      fieldsById: FIELDS,
      referenceDate: "2026-12-19",
    });
    expect(res.matched).toBe(true);
    expect(res.brokenReference).toBe(false);
    expect(res.draflowTrace?.conditions.length).toBeGreaterThan(0);

    // Unset boolean is NOT false.
    expect(
      evaluateRuleConditionsWithDraflow({
        group: { combinator: "and", conditions: [{ kind: "clause", fieldId: F_FLAG, op: "is_false" }] },
        values: {},
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(false);

    // Case-sensitive text mismatch.
    expect(
      evaluateRuleConditionsWithDraflow({
        group: {
          combinator: "and",
          conditions: [{ kind: "clause", fieldId: F_NOTE, op: "starts_with", value: "tok", caseSensitive: true }],
        },
        values: { [F_NOTE]: "Tokyo HQ" },
        fieldsById: FIELDS,
        referenceDate: "2026-12-19",
      }).matched,
    ).toBe(false);
  });

  it("enforces nesting depth/clause limits and detects broken field references", () => {
    const tooDeep = {
      combinator: "and",
      conditions: [
        {
          combinator: "or",
          conditions: [
            {
              combinator: "and",
              conditions: [
                {
                  combinator: "or",
                  conditions: [{ kind: "clause", fieldId: F_PRICE, op: "gte", value: 1 }],
                },
              ],
            },
          ],
        },
      ],
    };
    expect(parseCustomFieldConditionGroup(tooDeep)).toBeNull();

    const tooMany = {
      combinator: "and",
      conditions: Array.from({ length: 21 }, () => ({
        kind: "clause",
        fieldId: F_PRICE,
        op: "gte",
        value: 1,
      })),
    };
    expect(parseCustomFieldConditionGroup(tooMany)).toBeNull();

    const broken = evaluateRuleConditionsWithDraflow({
      group: {
        combinator: "or",
        conditions: [
          { kind: "clause", fieldId: F_PRICE, op: "gte", value: 0 },
          { kind: "clause", fieldId: F_DELETED, op: "is_not_empty" },
        ],
      },
      values: { [F_PRICE]: 10 },
      fieldsById: FIELDS,
      referenceDate: "2026-12-19",
    });
    expect(broken.brokenReference).toBe(true);
    expect(broken.matched).toBe(false);
  });

  it("parses and compiles custom-field rules strictly for Draflow", () => {
    const parsed = parseRule({
      when: "custom_field.changed",
      triggerFieldId: F_PRICE,
      triggerChangeKind: "set",
      apply: true,
      reversible: true,
      conditions: {
        combinator: "and",
        conditions: [
          { kind: "clause", fieldId: F_PRICE, op: "gte", value: 1_000_000 },
          {
            combinator: "or",
            conditions: [
              { kind: "clause", fieldId: F_TIER, op: "eq", value: OPT_A },
              { kind: "clause", fieldId: F_FLAG, op: "is_true" },
            ],
          },
        ],
      },
      action: {
        field: "customField",
        fieldId: F_DATE,
        value: { relativeDays: 0 },
      },
      extraActions: [
        { type: "set_status", statusId: STS },
        { type: "set_assignee", assigneeId: USR_2 },
        { type: "set_custom_field", fieldId: F_NOTE, value: "Approved" },
      ],
    });
    expect(parsed).not.toBeNull();
    const compiled = compileRuleToDraflowWorkflow({
      workspaceId: WS,
      projectId: PRJ,
      ruleId: "price-review",
      definition: parsed!,
    });
    expect(compiled.settings.determinism).toBe("strict");
    expect(inspectDraflowWorkflowConstraints(compiled).valid).toBe(true);
    expect(compiled.meta?.triggerFieldId).toBe(F_PRICE);
    expect(compiled.meta?.actionFieldId).toBe(F_DATE);

    // Reject triggerFieldId on non-custom_field trigger
    expect(
      parseRule({
        when: "status.changed",
        triggerFieldId: F_PRICE,
        action: { field: "statusId", value: STS },
      }),
    ).toBeNull();
  });
});
