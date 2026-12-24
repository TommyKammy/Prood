import { describe, expect, it } from "vitest";
import {
  applyRelativeOffsetDays,
  computeProjectAnchorDate,
  computeRelativeOffsetDays,
  conditionNodeContainsUserId,
  decodeAndSanitizeAutomationRule,
  diffProjectTemplateVersions,
  encodeAutomationRuleForTemplate,
  encodeViewTabLayoutForTemplate,
  planCustomFieldAdoption,
  remapSharedTabLayout,
  remapViewTabFilters,
  remapViewTabLayout,
  validateProjectTemplatePayload,
  validateTemplateDependencyGraph,
  type CustomFieldId,
  type CustomFieldOptionId,
  type ProjectTemplatePayload,
  type SectionId,
  type StatusId,
  type WorkspaceCustomFieldId,
} from "@prood/domain";

const STS_1 = "sts_01j00000000000000000000001" as StatusId;
const STS_2 = "sts_01j00000000000000000000002" as StatusId;
const SEC_1 = "sec_01j00000000000000000000001" as SectionId;
const CFD_1 = "cfd_01j00000000000000000000001" as CustomFieldId;
const CFD_2 = "cfd_01j00000000000000000000002" as CustomFieldId;
const CFO_1 = "cfo_01j00000000000000000000001" as CustomFieldOptionId;
const WCF_1 = "wcf_01j00000000000000000000001" as WorkspaceCustomFieldId;

describe("Phase 26 domain project-reuse helpers", () => {
  it("computes anchor date from earliest task date and shifts relative offsets", () => {
    const anchor = computeProjectAnchorDate(
      [
        { startOn: "2026-12-10", dueOn: "2026-12-15" },
        { startOn: null, dueOn: "2026-12-05" },
      ],
      "2026-12-20",
    );
    expect(anchor).toBe("2026-12-05");
    expect(computeRelativeOffsetDays("2026-12-10", anchor)).toBe(5);
    expect(applyRelativeOffsetDays("2027-01-01", 5)).toBe("2027-01-06");
    expect(computeProjectAnchorDate([], "2026-12-20")).toBe("2026-12-20");
  });

  it("validates dependency graphs and drops self-loops, missing refs, and cycles", () => {
    const keys = new Set(["t_1", "t_2", "t_3"]);
    const res = validateTemplateDependencyGraph(keys, [
      { blockerKey: "t_1", blockedKey: "t_2" },
      { blockerKey: "t_2", blockedKey: "t_3" },
      { blockerKey: "t_3", blockedKey: "t_1" }, // cycle
      { blockerKey: "t_1", blockedKey: "t_1" }, // self-loop
      { blockerKey: "t_1", blockedKey: "t_missing" }, // missing ref
      { blockerKey: "t_1", blockedKey: "t_2" }, // duplicate
    ]);
    expect(res.validEdges).toEqual([
      { blockerKey: "t_1", blockedKey: "t_2" },
      { blockerKey: "t_2", blockedKey: "t_3" },
    ]);
    expect(res.skippedCyclic).toBe(1);
    expect(res.skippedMissingRef).toBe(2);
  });

  it("round-trips view tab layout customColumns, boardCardFields, and groupByFieldId via template keys", () => {
    const fieldKeyById = new Map<string, string>([
      [CFD_1, "cf_1"],
      [CFD_2, "cf_2"],
    ]);
    const encoded = encodeViewTabLayoutForTemplate(
      {
        groupBy: "custom_field",
        groupByFieldId: CFD_1,
        subGroupBy: "custom_field",
        subGroupByFieldId: CFD_2,
        customColumns: [{ id: CFD_1, width: 160, slot: 2 }],
        boardCardFields: [CFD_1],
      },
      fieldKeyById,
    );
    expect(encoded.customColumns?.[0]?.id).toBe("cf_1");
    expect(encoded.boardCardFields).toEqual(["cf_1"]);
    expect(encoded.groupByFieldId).toBe("cf_1");
    expect(encoded.subGroupByFieldId).toBe("cf_2");

    const validated = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      tasks: [],
      viewTabs: [
        {
          key: "tab_1",
          name: "CF Board",
          viewKind: "board",
          icon: null,
          position: 0,
          isDefault: false,
          filters: {},
          layout: encoded,
        },
      ],
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;

    const decoded = remapViewTabLayout(validated.value.viewTabs![0]!.layout, {
      fieldMap: new Map([["cf_1", CFD_2], ["cf_2", CFD_1]]),
    });
    expect(decoded.subGroupByFieldId).toBe(CFD_1);
    expect(decoded.groupBy).toBe("custom_field");
    expect(decoded.groupByFieldId).toBe(CFD_2);
    expect(decoded.customColumns).toEqual([{ id: CFD_2, width: 160, slot: 2 }]);
    expect(decoded.boardCardFields).toEqual([CFD_2]);
  });

  it("remaps view tab filters while stripping assignees and preserving none sentinels", () => {
    const out = remapViewTabFilters(
      {
        status: ["st:todo", "none"],
        statusId: "none",
        section: ["sec:alpha", "none"],
        assignee: ["me", "unassigned", "usr_01j00000000000000000000001"],
        assigneeId: "usr_01j00000000000000000000001",
        cfFilters: [{ fieldId: "cf_1", op: "eq", value: "cf_1_opt_1" }],
      },
      {
        statusMap: new Map([["st:todo", STS_1]]),
        sectionMap: new Map([["sec:alpha", SEC_1]]),
        fieldMap: new Map([["cf_1", CFD_1]]),
        optionMap: new Map([["cf_1_opt_1", CFO_1]]),
      },
    );
    expect(out.status).toEqual([STS_1, "none"]);
    expect(out.statusId).toBe("none");
    expect(out.section).toEqual([SEC_1, "none"]);
    expect(out.assignee).toEqual(["me", "unassigned"]);
    expect(out.assigneeId).toBeUndefined();
    expect(out.cfFilters).toEqual([{ fieldId: CFD_1, op: "eq", value: CFO_1 }]);
  });

  it("remaps shared tab layout without losing builtin tabs", () => {
    const layout = remapSharedTabLayout(
      { order: ["list", "tab_1"], hidden: ["tab_1"], defaultKey: "list" },
      [{ id: "vtb_new", isDefault: false }],
      new Map([["tab_1", "vtb_new"]]),
    );
    expect(layout?.order.slice(0, 2)).toEqual(["list", "vtb_new"]);
    expect(layout?.hidden).toContain("vtb_new");
  });

  it("plans workspace custom field library adoption and warns on type mismatch", () => {
    const plan = planCustomFieldAdoption(
      [
        {
          key: "cf_1",
          name: "Budget",
          description: "",
          fieldType: "number",
          unit: "USD",
          required: false,
          libraryFieldId: WCF_1,
          options: [],
        },
        {
          key: "cf_2",
          name: "Budget",
          description: "",
          fieldType: "text",
          unit: null,
          required: false,
          libraryFieldId: WCF_1,
          options: [],
        },
      ],
      [
        {
          id: WCF_1,
          name: "Budget",
          fieldType: "number",
          unit: "USD",
          deletedAt: null,
          options: [],
        },
      ],
    );
    expect(plan[0]?.adoptLibraryFieldId).toBe(WCF_1);
    expect(plan[1]?.adoptLibraryFieldId).toBeNull();
    expect(plan[1]?.warning).toBeDefined();
  });

  it("encodes and sanitizes automation rules by stripping credentials, users, and approvals", () => {
    const encoded = encodeAutomationRuleForTemplate(
      {
        when: "status.changed",
        to: STS_1,
        action: { field: "assigneeId", value: "usr_01j00000000000000000000001" },
        httpRequest: { url: "https://example.com/hook", credentialRef: "secret_ref" },
        extraActions: [
          { type: "request_approval", approverId: "usr_01j00000000000000000000002" },
          { type: "notify_user", recipient: "usr_01j00000000000000000000003" },
        ],
      },
      {
        statusKeyById: new Map([[STS_1, "st:done"]]),
        sectionKeyById: new Map(),
        fieldKeyById: new Map(),
        optionKeyById: new Map(),
      },
    );
    expect(encoded.ok).toBe(true);
    if (!encoded.ok) return;
    expect(encoded.strippedSensitiveRefs.length).toBeGreaterThanOrEqual(3);

    const decoded = decodeAndSanitizeAutomationRule(encoded.definition, {
      statusIdByKey: new Map([["st:done", STS_2]]),
      sectionIdByKey: new Map(),
      fieldIdByKey: new Map(),
      optionIdByKey: new Map(),
    });
    expect(decoded.ok).toBe(true);
    if (!decoded.ok) return;
    expect(decoded.definition.to).toBe(STS_2);
    expect((decoded.definition.httpRequest as Record<string, unknown>)?.credentialRef).toBeUndefined();
    expect((decoded.definition.action as Record<string, unknown>)?.value).toBeNull();
    expect(decoded.definition.extraActions).toEqual([
      { type: "notify_user", recipient: "assignee" },
    ]);
  });

  it("detects and excludes automation rules with hardcoded user IDs in conditions", () => {
    const cond = {
      op: "and",
      conditions: [
        { kind: "clause", fieldId: CFD_1, operator: "eq", value: "usr_01j00000000000000000000009" },
      ],
    };
    expect(conditionNodeContainsUserId(cond)).toBe(true);
    const enc = encodeAutomationRuleForTemplate(
      { when: "task.created", conditions: cond },
      {
        statusKeyById: new Map(),
        sectionKeyById: new Map(),
        fieldKeyById: new Map([[CFD_1, "cf_1"]]),
        optionKeyById: new Map(),
      },
    );
    expect(enc.ok).toBe(false);
    if (!enc.ok) expect(enc.reason).toBe("contains_user_condition");
  });

  it("diffs two project template versions accurately", () => {
    const base: ProjectTemplatePayload = {
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [{ name: "A" }],
      tasks: [
        {
          title: "T1",
          description: "",
          sectionName: "A",
          statusName: "To Do",
          statusCategory: "todo",
          taskKind: "task",
          progress: 0,
          startOffsetDays: 0,
          dueOffsetDays: 1,
          subtasks: [],
        },
      ],
    };
    const next: ProjectTemplatePayload = {
      ...base,
      sections: [{ name: "A" }, { name: "B" }],
      tasks: [
        ...base.tasks,
        {
          ...base.tasks[0]!,
          title: "T2",
          sectionName: "B",
        },
      ],
      dependencies: [{ blockerKey: "t_1", blockedKey: "t_2" }],
    };
    const diff = diffProjectTemplateVersions(
      { payload: base, visibility: "workspace" },
      { payload: next, visibility: "private" },
    );
    expect(diff.sectionsAdded).toBe(1);
    expect(diff.tasksAdded).toBe(1);
    expect(diff.dependenciesAdded).toBe(1);
    expect(diff.visibilityChanged).toBe(true);
  });

  it("aligns estimateHours limit with tasks contract and rejects reversed subtask date ranges", () => {
    const validHighEstimate = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      tasks: [
        {
          title: "Large Estimate",
          description: "",
          sectionName: null,
          statusName: "To Do",
          statusCategory: "todo",
          taskKind: "task",
          progress: 0,
          estimateHours: 100000,
          startOffsetDays: 0,
          dueOffsetDays: 2,
          subtasks: [
            {
              title: "Valid sub",
              description: "",
              taskKind: "task",
              startOffsetDays: 0,
              dueOffsetDays: 1,
            },
          ],
        },
      ],
    });
    expect(validHighEstimate.ok).toBe(true);

    const reversedSub = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      tasks: [
        {
          title: "Parent",
          description: "",
          sectionName: null,
          statusName: "To Do",
          statusCategory: "todo",
          taskKind: "task",
          progress: 0,
          startOffsetDays: 0,
          dueOffsetDays: 5,
          subtasks: [
            {
              title: "Reversed sub",
              description: "",
              taskKind: "task",
              startOffsetDays: 5,
              dueOffsetDays: 2,
            },
          ],
        },
      ],
    });
    expect(reversedSub.ok).toBe(false);
  });

  it("rejects duplicate templateTaskKey across tasks/subtasks and duplicate option keys across custom fields", () => {
    const dupTaskKey = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      tasks: [
        {
          templateTaskKey: "dup_key",
          title: "Parent",
          description: "",
          sectionName: null,
          statusName: "To Do",
          statusCategory: "todo",
          taskKind: "task",
          progress: 0,
          startOffsetDays: null,
          dueOffsetDays: null,
          subtasks: [
            {
              templateTaskKey: "dup_key",
              title: "Child",
              description: "",
              taskKind: "task",
              dueOffsetDays: null,
            },
          ],
        },
      ],
    });
    expect(dupTaskKey.ok).toBe(false);

    const dupOptKey = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      tasks: [],
      customFields: [
        {
          key: "cf_1",
          name: "Field A",
          description: "",
          fieldType: "single_select",
          unit: null,
          required: false,
          libraryFieldId: null,
          options: [{ key: "shared_opt", label: "Yes", color: "emerald", archived: false, position: 0 }],
        },
        {
          key: "cf_2",
          name: "Field B",
          description: "",
          fieldType: "single_select",
          unit: null,
          required: false,
          libraryFieldId: null,
          options: [{ key: "shared_opt", label: "No", color: "rose", archived: false, position: 0 }],
        },
      ],
    });
    expect(dupOptKey.ok).toBe(false);
  });

  it("rejects cyclic/self parentTaskKey chains and invalid encoded custom field values", () => {
    const cyclic = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      tasks: [
        {
          templateTaskKey: "a",
          parentTaskKey: "b",
          title: "A",
          description: "",
          sectionName: null,
          statusName: "To Do",
          statusCategory: "todo",
          taskKind: "task",
          progress: 0,
          startOffsetDays: null,
          dueOffsetDays: null,
          subtasks: [],
        },
        {
          templateTaskKey: "b",
          parentTaskKey: "a",
          title: "B",
          description: "",
          sectionName: null,
          statusName: "To Do",
          statusCategory: "todo",
          taskKind: "task",
          progress: 0,
          startOffsetDays: null,
          dueOffsetDays: null,
          subtasks: [],
        },
      ],
    });
    expect(cyclic.ok).toBe(false);

    const badDate = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      customFields: [
        {
          key: "cf_date",
          name: "Launch Date",
          description: "",
          fieldType: "date",
          unit: null,
          required: false,
          libraryFieldId: null,
          options: [],
        },
      ],
      tasks: [
        {
          title: "Task with bad date",
          description: "",
          sectionName: null,
          statusName: "To Do",
          statusCategory: "todo",
          taskKind: "task",
          progress: 0,
          startOffsetDays: null,
          dueOffsetDays: null,
          customFields: { cf_date: "not-a-date" },
          subtasks: [],
        },
      ],
    });
    expect(badDate.ok).toBe(false);

    const unresolvedParent = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      tasks: [
        {
          templateTaskKey: "child",
          parentTaskKey: "missing_parent",
          title: "Orphan",
          description: "",
          sectionName: null,
          statusName: "To Do",
          statusCategory: "todo",
          taskKind: "task",
          progress: 0,
          startOffsetDays: null,
          dueOffsetDays: null,
          subtasks: [],
        },
      ],
    });
    expect(unresolvedParent.ok).toBe(false);

    const multiDefaultTabs = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      tasks: [],
      viewTabs: [
        {
          key: "tab_a",
          name: "Tab A",
          viewKind: "list",
          icon: null,
          position: 0,
          isDefault: true,
          filters: {},
          layout: {},
        },
        {
          key: "tab_b",
          name: "Tab B",
          viewKind: "board",
          icon: null,
          position: 1,
          isDefault: true,
          filters: {},
          layout: {},
        },
      ],
    });
    expect(multiDefaultTabs.ok).toBe(false);

    const archivedOnlyRequired = validateProjectTemplatePayload({
      kind: "general",
      visibility: "workspace",
      description: "",
      color: null,
      icon: null,
      projectStatus: null,
      statuses: [{ name: "To Do", category: "todo" }],
      sections: [],
      customFields: [
        {
          key: "cf_req_sel",
          name: "Priority",
          description: "",
          fieldType: "single_select",
          unit: null,
          required: true,
          libraryFieldId: null,
          options: [
            {
              key: "opt_old",
              label: "Old",
              color: "slate",
              archived: true,
              position: 0,
            },
          ],
        },
      ],
      tasks: [],
    });
    expect(archivedOnlyRequired.ok).toBe(false);

    const unsatisfiableEnc = encodeAutomationRuleForTemplate(
      {
        when: "assignee.changed",
        from: "usr_01j00000000000000000000001",
        to: "usr_01j00000000000000000000002",
        action: { field: "statusId", value: STS_1 },
      },
      {
        statusKeyById: new Map([[STS_1, "st:done"]]),
        sectionKeyById: new Map(),
        fieldKeyById: new Map(),
        optionKeyById: new Map(),
      },
    );
    expect(unsatisfiableEnc.ok).toBe(false);
    if (!unsatisfiableEnc.ok) {
      expect(unsatisfiableEnc.reason).toBe("unsatisfiable_assignee_transition");
    }

    const unsatisfiableDec = decodeAndSanitizeAutomationRule(
      {
        when: "assignee.changed",
        from: null,
        to: null,
        action: { field: "statusId", value: "st:done" },
      },
      {
        statusIdByKey: new Map([["st:done", STS_1]]),
        sectionIdByKey: new Map(),
        fieldIdByKey: new Map(),
        optionIdByKey: new Map(),
      },
    );
    expect(unsatisfiableDec.ok).toBe(false);
    if (!unsatisfiableDec.ok) {
      expect(unsatisfiableDec.reason).toBe("unsatisfiable_assignee_transition");
    }
  });
});
