// Run after pnpm build. Measures the cached evaluator, excluding HTTP and DB IO.
import assert from "node:assert/strict";
import { createProodAccessKitEvaluator } from "../packages/integrations/accesskit/dist/index.js";

const evaluator = createProodAccessKitEvaluator({ mode: "dual" });
const cases = ["member", "viewer"].map(role => ({
  entryPoint: "api", action: "write", resourceType: "task", resourceId: "tsk_benchmark",
  workspaceId: "wks_benchmark", projectVisibility: "workspace",
  projectArchived: false, projectDeleted: false,
  actorUserId: "usr_" + role, actorType: "human", actorActive: true,
  workspaceRole: role, projectMembershipRole: null, effectiveRole: role,
  accessEpoch: "1", expectedAccessEpoch: "1", legacyAllowed: role === "member",
}));

function sample(count) {
  let mismatches = 0;
  const start = performance.now();
  for (let i = 0; i < count; i++) {
    const input = cases[i % cases.length];
    const result = evaluator.evaluate(input);
    if (!result.matched || result.allowed !== input.legacyAllowed ||
        result.accessKitOutcome !== (input.legacyAllowed ? "allow" : "deny")) mismatches++;
  }
  const elapsed = performance.now() - start;
  assert.equal(mismatches, 0);
  return elapsed * 1000 / count;
}

sample(10000);
const samples = Array.from({ length: 9 }, () => sample(20000));
const medianUs = [...samples].sort((a, b) => a - b)[4];
console.log(JSON.stringify({
  node: process.version, provider: evaluator.getStatus().providerVersion, medianUs, samples,
}));
