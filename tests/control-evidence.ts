import { appendFileSync } from "node:fs";
import { expect } from "vitest";

// Only change a copy of the observation AFTER the real assertion passed.
// Never replace a policy, repository, timer, or application result.
export function checkEvidence<T>(
  category: "authorization" | "audit" | "stop", label: string,
  observed: T, altered: (value: T) => T, verify: (value: T) => void,
) {
  verify(observed);
  const file = process.env.PROOD_TEST_EVIDENCE_REPORT;
  if (!file) return;
  let detected = false;
  const sample = altered(observed);
  try {
    verify(sample);
  } catch (error) {
    if (!(error instanceof Error) || error.name !== "AssertionError") throw error;
    detected = true;
  }
  appendFileSync(file, JSON.stringify({ category, label, test: expect.getState().currentTestName, detected }) + "\n");
}
