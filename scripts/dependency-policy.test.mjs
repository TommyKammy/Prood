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

import { verifyArchives, deploymentImages } from "./dependency-sources.mjs";

test("vendor evidence requires both digests and a source revision", () => {
  const item = { file: "a.tgz", upstreamMatch: true, lockMatch: true, commit: "a".repeat(40), repository: "example" };
  verifyArchives([item]);
  assert.throws(() => verifyArchives([]));
  for (const key of ["upstreamMatch", "lockMatch", "commit", "repository"]) {
    assert.throws(() => verifyArchives([{ ...item, [key]: undefined }]));
  }
});

test("review changed build stages and additional deployment images", () => {
  const dockerfile = "FROM node:22 AS base\nFROM base AS build\nFROM node:22 AS runtime";
  const compose = '    image: postgres:${PG_VERSION:-16}-alpine';
  assert.equal(deploymentImages(dockerfile, compose).length, 3);
  assert.throws(() => deploymentImages(dockerfile + "\nFROM other", compose));
  assert.throws(() => deploymentImages(dockerfile, compose + "\n    image: other"));
});
