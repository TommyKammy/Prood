import assert from "node:assert/strict";
import test from "node:test";
import { notices } from "./dependency-policy.mjs";

const id = "GHSA-test-1234-5678";
const alert = severity => ({
  state: "open", security_advisory: { ghsa_id: id }, security_vulnerability: { severity },
});

test("count open serious notices across pages once at highest severity", () => {
  const pages = [[alert("high")], [alert("critical"), alert("high")]];
  assert.deepEqual([...notices(pages)], [[id, "critical"]]);
  assert.equal(notices([[alert("medium"), alert("low")]]).size, 0);
});

test("distinguish empty results from missing or malformed pages", () => {
  assert.equal(notices([[]]).size, 0);
  for (const bad of [null, [], [{}], [[{}]], [[alert("unknown")]]]) assert.throws(() => notices(bad));
});
