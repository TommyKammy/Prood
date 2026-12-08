import { describe, expect, it } from "vitest";
import {
  isCustomFieldOptionColor,
  isCustomFieldType,
  matchesTaskFilter,
  parseCustomFieldFilterTokens,
  resolveTaskFilter,
  validateCustomFieldDescription,
  validateCustomFieldName,
  validateCustomFieldOptions,
  validateCustomFieldValue,
  type CustomFieldId,
  type CustomFieldOptionId,
  type TaskPublicId,
  type UserId,
} from "@prood/domain";

const nextOptId = () => {
  let seq = 0;
  return (): CustomFieldOptionId =>
    `cfo_01hqw4k0g5j9z00000000000${String(++seq).padStart(2, "0")}` as CustomFieldOptionId;
};

describe("Stage 5B PR 38 — Custom fields domain helpers", () => {
  it("validates types, names, descriptions, and colors", () => {
    expect(isCustomFieldType("text")).toBe(true);
    expect(isCustomFieldType("multi_select")).toBe(true);
    expect(isCustomFieldType("unknown")).toBe(false);
    expect(isCustomFieldOptionColor("blue")).toBe(true);
    expect(isCustomFieldOptionColor("neon")).toBe(false);

    expect(validateCustomFieldName("  Priority  ")).toBe("Priority");
    expect(validateCustomFieldName("   ")).toBeNull();
    expect(validateCustomFieldName("x".repeat(81))).toBeNull();

    expect(validateCustomFieldDescription(undefined)).toBe("");
    expect(validateCustomFieldDescription("  Story size  ")).toBe("Story size");
    expect(validateCustomFieldDescription("a".repeat(401))).toBeNull();
  });

  it("normalizes options and rejects duplicate labels or invalid IDs", () => {
    const gen = nextOptId();
    const ok = validateCustomFieldOptions(
      [
        { label: " High ", color: "red" },
        { label: "Low", color: "slate" },
      ],
      gen,
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.options).toHaveLength(2);
      expect(ok.options[0]?.position).toBe(0);
      expect(ok.options[1]?.label).toBe("Low");
    }

    expect(
      validateCustomFieldOptions(
        [{ label: "High" }, { label: "high" }],
        nextOptId(),
      ),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldOptions(
        [{ id: "bad_id", label: "High" }],
        nextOptId(),
      ),
    ).toEqual({ ok: false });
    expect(validateCustomFieldOptions([], nextOptId())).toEqual({ ok: false });
  });

  it("validates all 7 typed values including required and archived option guards", () => {
    const optA = "cfo_01hqw4k0g5j9z0000000000001" as CustomFieldOptionId;
    const optB = "cfo_01hqw4k0g5j9z0000000000002" as CustomFieldOptionId;
    const options = [
      { id: optA, label: "Active", color: "green" as const, position: 0, archived: false },
      { id: optB, label: "Archived", color: "slate" as const, position: 1, archived: true },
    ];
    const usr1 = "usr_01hqw4k0g5j9z0000000000001" as UserId;

    expect(
      validateCustomFieldValue({ fieldType: "text", required: true, options: [], rawValue: null }),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldValue({ fieldType: "text", required: false, options: [], rawValue: null }),
    ).toEqual({ ok: true, cleared: true, value: null });
    expect(
      validateCustomFieldValue({ fieldType: "number", required: true, options: [], rawValue: -0 }),
    ).toMatchObject({ ok: true, value: 0, numberValue: 0 });
    expect(
      validateCustomFieldValue({ fieldType: "number", required: true, options: [], rawValue: Number.NaN }),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldValue({ fieldType: "date", required: true, options: [], rawValue: "2026-12-08" }),
    ).toMatchObject({ ok: true, dateValue: "2026-12-08" });
    expect(
      validateCustomFieldValue({ fieldType: "date", required: true, options: [], rawValue: "not-a-date" }),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldValue({ fieldType: "user", required: true, options: [], rawValue: usr1 }),
    ).toMatchObject({ ok: true, userValue: usr1 });
    expect(
      validateCustomFieldValue({ fieldType: "boolean", required: true, options: [], rawValue: true }),
    ).toMatchObject({ ok: true, boolValue: true });
    expect(
      validateCustomFieldValue({ fieldType: "single_select", required: true, options, rawValue: optA }),
    ).toMatchObject({ ok: true, optionId: optA });
    expect(
      validateCustomFieldValue({ fieldType: "single_select", required: true, options, rawValue: optB }),
    ).toEqual({ ok: false });
    expect(
      validateCustomFieldValue({ fieldType: "multi_select", required: true, options, rawValue: [optA] }),
    ).toMatchObject({ ok: true, multiOptionIds: [optA] });
    expect(
      validateCustomFieldValue({ fieldType: "multi_select", required: false, options, rawValue: [] }),
    ).toEqual({ ok: true, cleared: true, value: null });
  });

  it("parses cf filter tokens and evaluates matchesTaskFilter parity", () => {
    const cfd1 = "cfd_01hqw4k0g5j9z0000000000001" as CustomFieldId;
    const cfd2 = "cfd_01hqw4k0g5j9z0000000000002" as CustomFieldId;
    const optA = "cfo_01hqw4k0g5j9z0000000000001" as CustomFieldOptionId;

    expect(parseCustomFieldFilterTokens(`${cfd1}:__empty__`)).toEqual({
      ok: true,
      tokens: [{ fieldId: cfd1, rawValue: "__empty__" }],
    });
    expect(parseCustomFieldFilterTokens("bad_id:foo")).toEqual({ ok: false });
    expect(
      parseCustomFieldFilterTokens(
        Array.from({ length: 11 }, () => `${cfd1}:val`),
      ),
    ).toEqual({ ok: false });

    const base = resolveTaskFilter(
      {},
      { now: new Date("2026-12-08T00:00:00.000Z"), timezone: "UTC", actorUserId: null },
    );
    expect(base.ok).toBe(true);
    if (!base.ok) throw new Error("unreachable");

    const filter = {
      ...base.filter,
      customFields: [
        { fieldId: cfd1, fieldType: "multi_select" as const, optionId: optA },
        { fieldId: cfd2, fieldType: "number" as const, isEmpty: true },
      ],
    };
    const commonTask = {
      statusId: null,
      sectionId: null,
      assigneeId: null,
      createdBy: null,
      dueOn: null,
      completedAt: null,
      parentTaskId: null,
      deletedAt: null,
    };

    expect(
      matchesTaskFilter(
        { ...commonTask, customFields: { [cfd1]: [optA] } },
        filter,
      ),
    ).toBe(true);
    expect(
      matchesTaskFilter(
        { ...commonTask, customFields: { [cfd1]: [optA], [cfd2]: 42 } },
        filter,
      ),
    ).toBe(false);
  });
});
