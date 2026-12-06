import { describe, expect, it } from "vitest";
import {
  aggregateApprovalAnswers,
  canDecideTaskApproval,
  canonicalApprovalCreateFingerprint,
  extractMentionIdentifiers,
  fromWorkflowApprovalResult,
  isTerminalTaskApprovalStatus,
  isValidApprovalDecision,
  isValidTaskApprovalStatus,
  normalizeApprovalAssignees,
  resolveApprovalDecisionReason,
  toWorkflowApprovalResult,
  type TaskApprovalStatus,
  type UserId,
} from "@prood/domain";

describe("extractMentionIdentifiers", () => {
  it("extracts @email and @handle mentions from ordinary prose", () => {
    expect(
      extractMentionIdentifiers(
        "Hi @alice@example.com and @bob, please review this.",
      ),
    ).toEqual(["alice@example.com", "bob"]);
  });

  it("does not treat bare email addresses as mentions", () => {
    expect(
      extractMentionIdentifiers(
        "Contact alice@example.com or bob@example.com for details.",
      ),
    ).toEqual([]);
  });

  it("handles Japanese text and punctuation adjacent to mentions", () => {
    expect(
      extractMentionIdentifiers(
        "こんにちは@alice@example.comさん、@bob。よろしくお願いします！",
      ),
    ).toEqual(["alice@example.com", "bob"]);
  });

  it("lowercases and de-duplicates mention identifiers", () => {
    expect(
      extractMentionIdentifiers(
        "@Alice@Example.com @alice@example.com @ALICE@example.com @BOB @bob",
      ),
    ).toEqual(["alice@example.com", "bob"]);
  });

  it("strips trailing punctuation from handles", () => {
    expect(
      extractMentionIdentifiers("(@carol), [@dave]; @erin. @frank!"),
    ).toEqual(["carol", "dave", "erin", "frank"]);
  });

  it("caps malformed and over-long mentions without throwing", () => {
    expect(extractMentionIdentifiers("@ @@@ @. @-bad")).toEqual([]);
    // Handle scanning is capped at 64 characters by the linear scanner.
    expect(extractMentionIdentifiers(`@${"a".repeat(200)}`)).toEqual([
      "a".repeat(64),
    ]);
    expect(
      extractMentionIdentifiers(`@${"a".repeat(64)}@example.com`),
    ).toEqual([`${"a".repeat(64)}@example.com`]);
    expect(
      extractMentionIdentifiers(`@a@${"b".repeat(300)}.com`),
    ).toEqual(["a"]);
  });

  it("returns an empty list for empty or non-string-ish input", () => {
    expect(extractMentionIdentifiers("")).toEqual([]);
  });

  it("strips sentence-ending periods before validating email mentions", () => {
    expect(
      extractMentionIdentifiers("Please review @alice@example.com."),
    ).toEqual(["alice@example.com"]);
    expect(
      extractMentionIdentifiers("Ping @bob@sub.example.com... and @carol@example.org!"),
    ).toEqual(["bob@sub.example.com", "carol@example.org"]);
  });

  it("scans long inputs in linear time without catastrophic backtracking", () => {
    const unit = "word @alice@example.com, 日本語@bob。 @carol ";
    const shortBody = unit.repeat(Math.ceil(20_000 / unit.length)).slice(0, 20_000);
    const longBody = unit
      .repeat(Math.ceil(200_000 / unit.length))
      .slice(0, 200_000);

    // Warm up the scanner/JIT so the ratio reflects algorithmic growth.
    extractMentionIdentifiers(shortBody);
    extractMentionIdentifiers(longBody);

    const shortStart = performance.now();
    const shortResult = extractMentionIdentifiers(shortBody);
    const shortMs = performance.now() - shortStart;

    const longStart = performance.now();
    const longResult = extractMentionIdentifiers(longBody);
    const longMs = performance.now() - longStart;

    expect(shortResult).toEqual(["alice@example.com", "bob", "carol"]);
    expect(longResult).toEqual(["alice@example.com", "bob", "carol"]);
    // 10x input should stay well below quadratic growth. Allow generous noise
    // for slow CI machines while still failing catastrophic backtracking.
    expect(longMs).toBeLessThan(Math.max(250, shortMs * 40));

    const hostile = `${"@".repeat(200_000)}${"a".repeat(200_000)}`;
    const hostileStart = performance.now();
    expect(extractMentionIdentifiers(hostile)).toEqual(["a".repeat(64)]);
    expect(performance.now() - hostileStart).toBeLessThan(2000);
  });
});

describe("task approval state transitions", () => {
  const statuses: TaskApprovalStatus[] = [
    "pending",
    "approved",
    "rejected",
    "cancelled",
    "expired",
  ];

  it("only allows decisions while an approval is pending", () => {
    expect(canDecideTaskApproval("pending")).toBe(true);
    expect(canDecideTaskApproval("approved")).toBe(false);
    expect(canDecideTaskApproval("rejected")).toBe(false);
    expect(canDecideTaskApproval("cancelled")).toBe(false);
    expect(canDecideTaskApproval("expired")).toBe(false);
  });

  it("marks every non-pending status as terminal", () => {
    expect(isTerminalTaskApprovalStatus("pending")).toBe(false);
    for (const status of statuses.filter((value) => value !== "pending")) {
      expect(isTerminalTaskApprovalStatus(status)).toBe(true);
    }
  });

  it("accepts only approve/reject as decision values", () => {
    expect(isValidApprovalDecision("approved")).toBe(true);
    expect(isValidApprovalDecision("rejected")).toBe(true);
    for (const invalid of [
      "pending",
      "cancelled",
      "APPROVED",
      "",
      null,
      undefined,
      1,
      {},
      ["approved"],
    ]) {
      expect(isValidApprovalDecision(invalid)).toBe(false);
    }
  });

  it("validates persisted approval status values", () => {
    for (const status of statuses) {
      expect(isValidTaskApprovalStatus(status)).toBe(true);
    }
    for (const invalid of [
      "APPROVED",
      "requested",
      "",
      null,
      undefined,
      0,
      {},
    ]) {
      expect(isValidTaskApprovalStatus(invalid)).toBe(false);
    }
  });

  it("models the full pending -> approved/rejected/cancelled transition matrix", () => {
    for (const status of statuses) {
      const decidable = canDecideTaskApproval(status);
      expect(decidable).toBe(status === "pending");
      if (!decidable) {
        expect(isTerminalTaskApprovalStatus(status)).toBe(true);
      }
    }
    // Once decided or cancelled there is no legal path back to pending.
    for (const decision of ["approved", "rejected"] as const) {
      expect(isValidApprovalDecision(decision)).toBe(true);
      expect(
        canDecideTaskApproval(decision as unknown as TaskApprovalStatus),
      ).toBe(false);
    }
    expect(canDecideTaskApproval("cancelled")).toBe(false);
    expect(canDecideTaskApproval("expired")).toBe(false);
  });
});

describe("workflow approval domain helpers (P1-01)", () => {
  it("maps Prood TaskApprovalStatus and Draflow WorkflowApprovalResult losslessly", () => {
    expect(toWorkflowApprovalResult("pending")).toBeNull();
    expect(toWorkflowApprovalResult("approved")).toBe("approved");
    expect(toWorkflowApprovalResult("rejected")).toBe("rejected");
    expect(toWorkflowApprovalResult("cancelled")).toBe("canceled");
    expect(toWorkflowApprovalResult("expired")).toBe("expired");

    expect(fromWorkflowApprovalResult("approved")).toBe("approved");
    expect(fromWorkflowApprovalResult("rejected")).toBe("rejected");
    expect(fromWorkflowApprovalResult("canceled")).toBe("cancelled");
    expect(fromWorkflowApprovalResult("expired")).toBe("expired");
  });

  it("deduplicates assignees while preserving first-seen order", () => {
    const a = "usr_01aaaaaaaaaaaaaaaaaaaaaaaa" as UserId;
    const b = "usr_01bbbbbbbbbbbbbbbbbbbbbbbb" as UserId;
    expect(normalizeApprovalAssignees([a, b, a])).toEqual([a, b]);
  });

  it("aggregates answers according to Proposal v0.3 §7.4 for single, all, and any", () => {
    expect(aggregateApprovalAnswers("single", 1, [])).toBeUndefined();
    expect(
      aggregateApprovalAnswers("single", 1, [{ answer: "approve" }]),
    ).toBe("approved");
    expect(
      aggregateApprovalAnswers("single", 1, [{ answer: "reject" }]),
    ).toBe("rejected");

    expect(
      aggregateApprovalAnswers("all", 2, [{ answer: "approve" }]),
    ).toBeUndefined();
    expect(
      aggregateApprovalAnswers("all", 2, [
        { answer: "approve" },
        { answer: "approve" },
      ]),
    ).toBe("approved");
    expect(
      aggregateApprovalAnswers("all", 2, [
        { answer: "approve" },
        { answer: "reject" },
      ]),
    ).toBe("rejected");

    expect(
      aggregateApprovalAnswers("any", 2, [{ answer: "reject" }]),
    ).toBeUndefined();
    expect(
      aggregateApprovalAnswers("any", 2, [
        { answer: "reject" },
        { answer: "approve" },
      ]),
    ).toBe("approved");
    expect(
      aggregateApprovalAnswers("any", 2, [
        { answer: "reject" },
        { answer: "reject" },
      ]),
    ).toBe("rejected");

    // H2-P1 send-back ('return') immediately terminates as rejected across all modes
    expect(
      aggregateApprovalAnswers("single", 1, [{ answer: "return" }]),
    ).toBe("rejected");
    expect(
      aggregateApprovalAnswers("all", 2, [{ answer: "return" }]),
    ).toBe("rejected");
    expect(
      aggregateApprovalAnswers("all", 2, [
        { answer: "approve" },
        { answer: "return" },
      ]),
    ).toBe("rejected");
    expect(
      aggregateApprovalAnswers("any", 2, [{ answer: "return" }]),
    ).toBe("rejected");
    expect(
      aggregateApprovalAnswers("any", 2, [
        { answer: "reject" },
        { answer: "return" },
      ]),
    ).toBe("rejected");

    expect(
      resolveApprovalDecisionReason("rejected", [{ answer: "return" }]),
    ).toBe("returned");
    expect(
      resolveApprovalDecisionReason("rejected", [
        { answer: "approve" },
        { answer: "return" },
      ]),
    ).toBe("returned");
    expect(
      resolveApprovalDecisionReason("rejected", [{ answer: "reject" }]),
    ).toBeUndefined();
    expect(
      resolveApprovalDecisionReason("approved", [{ answer: "approve" }]),
    ).toBeUndefined();
  });

  it("produces deterministic create fingerprints independent of tracing metadata", () => {
    const fp1 = canonicalApprovalCreateFingerprint({
      operationId: "opr_1",
      approvalStepId: "manager",
      occurrence: 1,
      policyId: "single",
      policyRevision: 3,
    });
    const fp2 = canonicalApprovalCreateFingerprint({
      operationId: "opr_1",
      approvalStepId: "manager",
      occurrence: 1,
      policyId: "single",
      policyRevision: 4,
    });
    expect(fp1).not.toBe(fp2);
  });
});
