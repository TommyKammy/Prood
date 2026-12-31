import { checkEvidence } from "../control-evidence.js";
import type { AuthorizationEvaluatorPort, AuthzEvaluationInput } from "@prood/application";
import type { AccessKitMode } from "@prood/contracts";
import { createProodAccessKitEvaluator } from "@prood/integration-accesskit";
import { expect, vi } from "vitest";

interface ExpectedDecision {
  actorUserId: string;
  workspaceId: string;
  workspaceRole: AuthzEvaluationInput["workspaceRole"];
  entryPoint: AuthzEvaluationInput["entryPoint"];
  resourceType: AuthzEvaluationInput["resourceType"];
  resourceId: string;
  action: AuthzEvaluationInput["action"];
  allowed: boolean;
}

// Observe the real adapter. The caller supplies policy expectations independently
// of both implementations and checks the HTTP response and persisted effects.
export function observeAuthorization(mode: AccessKitMode): {
  evaluator: AuthorizationEvaluatorPort;
  beginRequest(): void;
  expectAgreement(expected: ExpectedDecision): void;
} {
  const evaluator = createProodAccessKitEvaluator({ mode });
  const evaluate = vi.spyOn(evaluator, "evaluate");
  return {
    evaluator,
    beginRequest() {
      evaluate.mockClear();
    },
    expectAgreement({ allowed, ...expected }: ExpectedDecision) {
      if (mode === "off") {
        expect(evaluate).not.toHaveBeenCalled();
        return;
      }
      let count = 0;
      for (const [index, [input]] of evaluate.mock.calls.entries()) {
        if (input.action !== expected.action || input.resourceId !== expected.resourceId) continue;
        count++;
        expect(input).toMatchObject({ ...expected, legacyAllowed: allowed });
        expect(evaluate.mock.results[index]).toMatchObject({
          type: "return",
          value: { mode, matched: true, allowed, accessKitOutcome: allowed ? "allow" : "deny" },
        });
      }
      checkEvidence("authorization", [mode, expected.resourceType, expected.action, expected.workspaceRole, allowed].join("/"),
        count, () => 0, value => expect(value, expected.action).toBeGreaterThan(0));
    },
  };
}
