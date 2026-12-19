import { describe, expect, it } from "vitest";
import {
  aggregateCategoricalFieldValues,
  aggregateNumericFieldValues,
  formatCustomFieldNumber,
  generateEntityId,
  matchesCustomFieldSearchClauses,
  resolveCrossProjectFieldKey,
  sanitizeProjectViewLayout,
  serializeTasksCsv,
  validateCustomFieldSearchClauses,
  validateCustomFieldUnit,
  type CustomFieldId,
  type CustomFieldOptionId,
  type WorkspaceCustomFieldId,
} from "@prood/domain";

const CFD_A = generateEntityId("cfd", 1_795_000_000_000, new Uint8Array(10).fill(1)) as CustomFieldId;
const CFD_B = generateEntityId("cfd", 1_795_000_000_100, new Uint8Array(10).fill(2)) as CustomFieldId;
const WCF_1 = generateEntityId("wcf", 1_795_000_000_200, new Uint8Array(10).fill(3)) as WorkspaceCustomFieldId;
const OPT_HI = generateEntityId("cfo", 1_795_000_000_300, new Uint8Array(10).fill(4)) as CustomFieldOptionId;
const OPT_LO = generateEntityId("cfo", 1_795_000_000_400, new Uint8Array(10).fill(5)) as CustomFieldOptionId;

describe("Phase 25 domain helpers (custom fields cross-view)", () => {
  it("validates and normalizes custom field units", () => {
    expect(validateCustomFieldUnit("number", undefined)).toEqual({ ok: true, unit: null });
    expect(validateCustomFieldUnit("number", null)).toEqual({ ok: true, unit: null });
    expect(validateCustomFieldUnit("number", "   ")).toEqual({ ok: true, unit: null });
    expect(validateCustomFieldUnit("number", "  USD  ")).toEqual({ ok: true, unit: "USD" });
    expect(validateCustomFieldUnit("number", "JPY")).toEqual({ ok: true, unit: "JPY" });
    expect(validateCustomFieldUnit("number", "x".repeat(17))).toEqual({ ok: false });
    expect(validateCustomFieldUnit("number", "bad\nunit")).toEqual({ ok: false });
    expect(validateCustomFieldUnit("text", "USD")).toEqual({ ok: false });
  });

  it("formats numbers with optional units preserving zero and negatives", () => {
    expect(formatCustomFieldNumber(0, "USD")).toBe("0 USD");
    expect(formatCustomFieldNumber(-12.5, "hrs")).toBe("-12.5 hrs");
    expect(formatCustomFieldNumber(1234.5, null)).toBe("1,234.5");
  });

  it("aggregates numeric values distinguishing 0 from null/undefined", () => {
    const empty = aggregateNumericFieldValues([null, undefined]);
    expect(empty).toEqual({
      sum: 0,
      avg: null,
      min: null,
      max: null,
      populatedCount: 0,
      emptyCount: 2,
      totalCount: 2,
    });

    const withZero = aggregateNumericFieldValues([0, 10, null, 20, undefined]);
    expect(withZero).toEqual({
      sum: 30,
      avg: 10,
      min: 0,
      max: 20,
      populatedCount: 3,
      emptyCount: 2,
      totalCount: 5,
    });

    const neg = aggregateNumericFieldValues([-5, 5, 0]);
    expect(neg.sum).toBe(0);
    expect(neg.avg).toBe(0);
    expect(neg.min).toBe(-5);
    expect(neg.max).toBe(5);
    expect(neg.populatedCount).toBe(3);
  });

  it("aggregates categorical values for single_select, multi_select, and boolean", () => {
    const opts = [
      { id: OPT_HI, label: "High", color: "red" as const, position: 0, archived: false },
      { id: OPT_LO, label: "Low", color: "slate" as const, position: 1, archived: false },
    ];
    const ss = aggregateCategoricalFieldValues({
      fieldType: "single_select",
      values: [OPT_HI, OPT_HI, OPT_LO, null],
      options: opts,
    });
    expect(ss.populatedCount).toBe(3);
    expect(ss.emptyCount).toBe(1);
    expect(ss.buckets.find((b) => b.key === OPT_HI)?.count).toBe(2);
    expect(ss.buckets.find((b) => b.key === OPT_LO)?.count).toBe(1);

    const ms = aggregateCategoricalFieldValues({
      fieldType: "multi_select",
      values: [[OPT_HI, OPT_LO], [OPT_HI], [], null],
      options: opts,
    });
    expect(ms.populatedCount).toBe(2);
    expect(ms.emptyCount).toBe(2);
    expect(ms.buckets.find((b) => b.key === OPT_HI)?.count).toBe(2);
    expect(ms.buckets.find((b) => b.key === OPT_LO)?.count).toBe(1);

    const bool = aggregateCategoricalFieldValues({
      fieldType: "boolean",
      values: [true, false, false, null],
    });
    expect(bool.populatedCount).toBe(3);
    expect(bool.emptyCount).toBe(1);
    expect(bool.buckets.find((b) => b.key === "true")?.count).toBe(1);
    expect(bool.buckets.find((b) => b.key === "false")?.count).toBe(2);
  });

  it("resolves cross-project rollup keys without merging local or mismatched-unit fields", () => {
    const libA = resolveCrossProjectFieldKey({
      id: CFD_A,
      libraryFieldId: WCF_1,
      fieldType: "number",
      unit: "USD",
    });
    const libB = resolveCrossProjectFieldKey({
      id: CFD_B,
      libraryFieldId: WCF_1,
      fieldType: "number",
      unit: "USD",
    });
    const libDifferentUnit = resolveCrossProjectFieldKey({
      id: CFD_B,
      libraryFieldId: WCF_1,
      fieldType: "number",
      unit: "JPY",
    });
    const localA = resolveCrossProjectFieldKey({
      id: CFD_A,
      libraryFieldId: null,
      fieldType: "number",
      unit: "USD",
    });
    const localB = resolveCrossProjectFieldKey({
      id: CFD_B,
      libraryFieldId: null,
      fieldType: "number",
      unit: "USD",
    });

    expect(libA).toBe(libB);
    expect(libA).not.toBe(libDifferentUnit);
    expect(localA).not.toBe(localB);
    expect(localA).not.toBe(libA);
  });

  it("validates and matches typed custom field search clauses", () => {
    expect(validateCustomFieldSearchClauses([{ operator: "eq" }]).ok).toBe(false);
    expect(
      validateCustomFieldSearchClauses([
        { fieldId: CFD_A, operator: "bogus" as never },
      ]).ok,
    ).toBe(false);

    const parsed = validateCustomFieldSearchClauses([
      { libraryFieldId: WCF_1, operator: "between", min: 10, max: 50 },
    ]);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const defs = [
      { id: CFD_A, libraryFieldId: WCF_1, fieldType: "number" as const },
      { id: CFD_B, libraryFieldId: null, fieldType: "boolean" as const },
    ];
    expect(matchesCustomFieldSearchClauses({ [CFD_A]: 25 }, defs, parsed.clauses)).toBe(true);
    expect(matchesCustomFieldSearchClauses({ [CFD_A]: 5 }, defs, parsed.clauses)).toBe(false);
    expect(matchesCustomFieldSearchClauses({}, defs, parsed.clauses)).toBe(false);

    expect(
      matchesCustomFieldSearchClauses(
        { [CFD_B]: false },
        defs,
        [{ fieldId: CFD_B, operator: "is_false" }],
      ),
    ).toBe(true);
    expect(
      matchesCustomFieldSearchClauses(
        {},
        defs,
        [{ fieldId: CFD_B, operator: "is_empty" }],
      ),
    ).toBe(true);
    expect(
      matchesCustomFieldSearchClauses(
        { [CFD_B]: false },
        defs,
        [{ fieldId: CFD_B, operator: "is_empty" }],
      ),
    ).toBe(false);
  });

  it("sanitizes boardCardFields and custom_field groupBy on view layout", () => {
    // Rejects invalid field IDs strictly
    expect(
      sanitizeProjectViewLayout({
        boardCardFields: ["invalid" as CustomFieldId],
      }),
    ).toBeNull();

    const layout = sanitizeProjectViewLayout({
      groupBy: "custom_field",
      groupByFieldId: CFD_A,
      boardCardFields: [CFD_A, CFD_B, CFD_A],
    });
    expect(layout).not.toBeNull();
    if (!layout) return;
    expect(layout.groupBy).toBe("custom_field");
    expect(layout.groupByFieldId).toBe(CFD_A);
    expect(layout.boardCardFields).toEqual([CFD_A, CFD_B]);
  });

  it("exports custom field columns with unit headers, zero/false distinction, and formula sanitization", () => {
    const csv = serializeTasksCsv(
      [
        {
          issueKey: "PRJ-1",
          title: "Alpha",
          description: "",
          status: "Todo",
          section: "",
          taskKind: "task",
          progress: 0,
          assignee: "",
          startOn: null,
          dueOn: null,
          completedAt: null,
          createdAt: "2026-12-19T00:00:00.000Z",
          customFields: {
            [CFD_A]: "0",
            [CFD_B]: "=SUM(A1:A2)",
          },
        },
        {
          issueKey: "PRJ-2",
          title: "Beta",
          description: "",
          status: "Todo",
          section: "",
          taskKind: "task",
          progress: 0,
          assignee: "",
          startOn: null,
          dueOn: null,
          completedAt: null,
          createdAt: "2026-12-19T00:00:00.000Z",
          customFields: {
            [CFD_A]: "",
            [CFD_B]: "false",
          },
        },
      ],
      [
        { key: CFD_A, header: "Budget (USD)" },
        { key: CFD_B, header: "=Formula" },
      ],
    );
    expect(csv).toContain("Budget (USD)");
    expect(csv).toContain("'=Formula");
    expect(csv).toContain("'=SUM(A1:A2)");
    expect(csv).toContain(",0,");
    expect(csv).toContain(",false");
  });
});
