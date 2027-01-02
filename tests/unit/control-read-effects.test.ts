import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const load = (name: string) => import(pathToFileURL(resolve("scripts/control-read-" + name + ".mjs")).href);
const { comparisons, classify } = await load("effects");
const { readScope } = await load("evidence");

it("requires matching operation evidence across databases including receipt and response", () => {
  const item = { file: "a", title: "suite (sqlite) > denial", audit: "read.denied" };
  const other = { ...item, title: "suite (postgres) > denial" };
  const check = (change: object, code = 403) => comparisons({
    sqlite: { 403: { comparisons: [item] } },
    postgres: { [code]: { comparisons: [{ ...other, ...change }] } },
  });
  expect(check({})).toEqual(["403 read.denied"]);
  for (const change of [{ audit: false }, { file: "b" }, { title: "other" }, { audit: undefined }])
    expect(check(change)).toEqual([]);
  expect(check({}, 404)).toEqual([]);
});

it("keeps filtering, authentication and status-only observations separate", () => {
  expect(classify("GET /healthz", [200], [])).toBe("公開・対象外");
  expect(classify("protected", [200, 429], [])).toBe("拒否応答未照合");
  expect(classify("protected", [200, 401], [])).toBe("認証応答のみ");
  expect(classify("protected", [200, 404], [])).toBe("権限・秘匿応答");
});

it("reconciles the reviewed operation and audit pairs with the live registry", () => {
  const lines = readFileSync("docs/issue199-5u-operations.md", "utf8").split("\n").filter(l => l.startsWith("| `"));
  const rows = readScope();
  expect(lines).toHaveLength(158);
  expect(rows).toHaveLength(lines.length);
  for (const { key, contract, group } of rows) {
    const matches = lines.filter(l => l.startsWith("| `" + key + "` | "));
    expect(matches, key).toHaveLength(1);
    const [, , category, , checks = "", pending = ""] = matches[0]!.split("|").map(c => c.trim());
    expect(category).toBe(group);
    const receipts = checks.split(" / ").map(c => c.split(" ")[1]).filter(e => e && !e.startsWith("監査"));
    const events = pending === "—" ? receipts : receipts.concat(pending.split(" / "));
    expect([...new Set(events)].sort(), key).toEqual([...contract.audits].sort());
  }
});
