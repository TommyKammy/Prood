import { describe, expect, it } from "vitest";
import type {
  DueChangeRequestDto,
  TaskChangeSetApprovalDto,
} from "@prood/contracts";
import { needsDueChangeSectionPoll } from "../../apps/web/src/task-pane/due-change-section.js";

function makeDueChange(
  overrides: Partial<DueChangeRequestDto> = {},
): DueChangeRequestDto {
  return {
    operationId: "opr_due_1",
    taskRef: "tsk_1",
    requestedDueOn: "2027-04-01",
    previousDueOn: "2027-03-15",
    status: "rejected",
    calendar: { status: "pending" },
    approvalRequestId: "apr_due_1",
    requesterUserId: "usr_req_1",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

function makeChangeSet(
  overrides: Partial<TaskChangeSetApprovalDto> = {},
): TaskChangeSetApprovalDto {
  return {
    operationId: "opr_cs_1",
    operationType: "agent.taskChangeSet",
    purpose: "agent.taskChangeSet",
    status: "applied",
    approvalRequestId: "apr_cs_1",
    immutableSnapshotRef: "asn_snap_1",
    subjectContentVersion: 1,
    targetCount: 2,
    agent: "agent-1",
    requesterUserId: "usr_req_1",
    createdAt: "2027-01-01T00:00:00.000Z",
    updatedAt: "2027-01-01T00:00:00.000Z",
    ...overrides,
  };
}

describe("needsDueChangeSectionPoll", () => {
  it("keeps polling when the newest change set is terminal but an older displayed change set is pending or approved", () => {
    expect(
      needsDueChangeSectionPoll(
        [],
        [
          makeChangeSet({ operationId: "opr_cs_2", status: "applied" }),
          makeChangeSet({ operationId: "opr_cs_1", status: "pending" }),
        ],
      ),
    ).toBe(true);

    expect(
      needsDueChangeSectionPoll(
        [],
        [
          makeChangeSet({ operationId: "opr_cs_2", status: "canceled" }),
          makeChangeSet({ operationId: "opr_cs_1", status: "approved" }),
        ],
      ),
    ).toBe(true);
  });

  it("stops polling once all change sets are terminal and no due change needs polling", () => {
    expect(
      needsDueChangeSectionPoll(
        [
          makeDueChange({
            status: "applied",
            calendar: { status: "reflected", reference: "cal-1" },
          }),
        ],
        [
          makeChangeSet({ operationId: "opr_cs_2", status: "applied" }),
          makeChangeSet({ operationId: "opr_cs_1", status: "rejected" }),
        ],
      ),
    ).toBe(false);
  });

  it("polls for latest applied due change waiting on calendar reflection, without polling forever for historical ones", () => {
    expect(
      needsDueChangeSectionPoll(
        [makeDueChange({ status: "applied", calendar: { status: "pending" } })],
        [],
      ),
    ).toBe(true);

    expect(
      needsDueChangeSectionPoll(
        [
          makeDueChange({ operationId: "opr_2", status: "rejected" }),
          makeDueChange({
            operationId: "opr_1",
            status: "applied",
            calendar: { status: "pending" },
          }),
        ],
        [],
      ),
    ).toBe(false);
  });
});
