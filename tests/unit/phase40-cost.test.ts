import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

function rows(name: string) {
  return readFileSync(`docs/phase40-${name}.md`, "utf8")
    .split(/\r?\n/)
    .filter((line) => line.startsWith("| "))
    .map((line) => line.split("|").slice(1, -1).map((cell) => cell.trim()));
}

it("40-C reconciles each trial with its source and separates unconfirmed charges", () => {
  const sourceA = rows("a-worker-live").filter((row) => row.length === 5);
  const sourceB = rows("b-interruptions").filter((row) => row.length === 6);
  const ledger = rows("c-reconciliation").slice(2);
  expect(ledger.map(([label]) => label)).toEqual(["初稿", "再生成", "停止", "撤回", "通信断"]);
  // Historical rates, rounded up per request to whole microdollars.
  const micros = (input: number, output: number) => Math.ceil((input + 5 * output) / 10);
  let estimated = 0;
  let tokens = 0;
  for (const [label, input, output, cost, held] of ledger.slice(0, 4)) {
    expect(held).toBe("0");
    expect(Number(cost)).toBe(micros(Number(input), Number(output)));
    if (label === "初稿" || label === "再生成") {
      const source = sourceA.find(([op]) => op === label);
      expect(source?.slice(1, 4)).toEqual([input, output, (Number(cost) / 1e6).toFixed(6)]);
    } else {
      const source = sourceB.find(([op]) => op === (label === "撤回" ? "権限撤回" : label));
      expect(source?.slice(-2)).toEqual([`${input} / ${output}`, cost]);
    }
    tokens += Number(input) + Number(output);
    estimated += Number(cost);
  }
  const held = micros(8192, 1024);
  expect(sourceB.find(([op]) => op === "通信断")?.slice(-2)).toEqual(["不明", "1,332（予約）"]);
  expect(ledger[4]).toEqual(["通信断", "不明", "不明", "不明", String(held)]);
  expect({ tokens, estimated, held, accounted: estimated + held }).toEqual({
    tokens: 1687, estimated: 386, held: 1332, accounted: 1718,
  });
});
