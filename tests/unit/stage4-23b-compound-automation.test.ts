import { describe, expect, it } from "vitest";
import {
  compileRuleToDraflowWorkflow,
  inspectDraflowWorkflowConstraints,
  MAX_COMPOUND_AUTOMATION_ACTIONS,
  parseRule,
} from "@prood/application";
import type { ProjectId, StatusId, UserId, WorkspaceId } from "@prood/domain";

const WKS = "wks_01j90000000000000000000001" as WorkspaceId;
const PRJ = "prj_01j90000000000000000000001" as ProjectId;
const USR = "usr_01j90000000000000000000002" as UserId;
const STS = "sts_01j90000000000000000000003" as StatusId;

describe("Stage 4 PR 23b compound automation rules & compiler", () => {
  it("parses valid compound extraActions alongside primary action and httpRequest", () => {
    const parsed = parseRule({
      when: "status.changed",
      to: STS,
      apply: true,
      reversible: true,
      action: { field: "statusId", value: STS },
      extraActions: [
        { type: "add_comment", body: "  Escalated automatically  " },
        {
          type: "create_subtask",
          title: "  Verify handoff  ",
          assigneeId: USR,
          statusId: STS,
        },
        {
          type: "request_approval",
          approverUserId: USR,
          note: "  Please sign off  ",
        },
        {
          type: "create_note",
          title: "  Handoff Log  ",
          body: "Line 1\nLine 2",
        },
      ],
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.com/notify",
        credentialRef: "hooks.primary",
      },
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.extraActions).toEqual([
      { type: "add_comment", body: "Escalated automatically" },
      {
        type: "create_subtask",
        title: "Verify handoff",
        assigneeId: USR,
        statusId: STS,
      },
      {
        type: "request_approval",
        approverUserId: USR,
        note: "Please sign off",
      },
      {
        type: "create_note",
        title: "Handoff Log",
        body: "Line 1\nLine 2",
      },
    ]);
    expect(parsed?.httpRequest).toEqual({
      method: "POST",
      url: "https://hooks.example.com/notify",
      credentialRef: "hooks.primary",
    });
  });

  it("rejects compound actions exceeding MAX_COMPOUND_AUTOMATION_ACTIONS or invalid payloads", () => {
    const tooMany = Array.from(
      { length: MAX_COMPOUND_AUTOMATION_ACTIONS + 1 },
      (_, idx) => ({ type: "add_comment", body: `note ${idx}` }),
    );
    expect(
      parseRule({
        when: "manual",
        apply: true,
        action: { field: "statusId", value: STS },
        extraActions: tooMany,
      }),
    ).toBeNull();

    // Unknown action type
    expect(
      parseRule({
        when: "manual",
        apply: true,
        action: { field: "statusId", value: STS },
        extraActions: [{ type: "delete_project", id: PRJ }],
      }),
    ).toBeNull();

    // Invalid approver ID prefix
    expect(
      parseRule({
        when: "manual",
        apply: true,
        action: { field: "statusId", value: STS },
        extraActions: [{ type: "request_approval", approverUserId: "prj_bad" }],
      }),
    ).toBeNull();

    // Blank comment / note body
    expect(
      parseRule({
        when: "manual",
        apply: true,
        action: { field: "statusId", value: STS },
        extraActions: [{ type: "add_comment", body: "   " }],
      }),
    ).toBeNull();

    expect(
      parseRule({
        when: "manual",
        apply: true,
        action: { field: "statusId", value: STS },
        extraActions: [{ type: "create_note", title: "Title", body: "   " }],
      }),
    ).toBeNull();

    // Embedded credentials in httpRequest URL
    expect(
      parseRule({
        when: "manual",
        apply: true,
        action: { field: "statusId", value: STS },
        httpRequest: {
          method: "POST",
          url: "https://user:pass@hooks.example.com/notify",
        },
      }),
    ).toBeNull();
  });

  it("compiles compound action metadata deterministically and passes Draflow constraints", () => {
    const def = parseRule({
      when: "status.changed",
      apply: true,
      action: { field: "statusId", value: STS },
      extraActions: [
        { type: "add_comment", body: "Auto comment" },
        { type: "create_subtask", title: "Follow up" },
        { type: "create_note", title: "Summary", body: "Created by rule" },
      ],
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.com/events",
        credentialRef: "hooks.token",
      },
    });
    expect(def).not.toBeNull();

    const wf1 = compileRuleToDraflowWorkflow({
      workspaceId: WKS,
      projectId: PRJ,
      ruleId: "compound_rule",
      definition: def!,
    });
    const wf2 = compileRuleToDraflowWorkflow({
      workspaceId: WKS,
      projectId: PRJ,
      ruleId: "compound_rule",
      definition: def!,
    });

    expect(wf1).toEqual(wf2);
    expect(wf1.meta?.extraActionCount).toBe(3);
    expect(wf1.meta?.extraActionTypes).toEqual([
      "add_comment",
      "create_subtask",
      "create_note",
    ]);
    expect(wf1.meta?.extraActions).toEqual(def!.extraActions);
    expect(inspectDraflowWorkflowConstraints(wf1).valid).toBe(true);

    // Changing a compound action payload while keeping action types identical MUST change the compiled workflow
    const modifiedDef = parseRule({
      when: "status.changed",
      apply: true,
      action: { field: "statusId", value: STS },
      extraActions: [
        { type: "add_comment", body: "Updated comment payload" },
        { type: "create_subtask", title: "Follow up" },
        { type: "create_note", title: "Summary", body: "Created by rule" },
      ],
      httpRequest: {
        method: "POST",
        url: "https://hooks.example.com/events",
        credentialRef: "hooks.token",
      },
    });
    const wfModified = compileRuleToDraflowWorkflow({
      workspaceId: WKS,
      projectId: PRJ,
      ruleId: "compound_rule",
      definition: modifiedDef!,
    });
    expect(JSON.stringify(wfModified)).not.toBe(JSON.stringify(wf1));
  });
});
