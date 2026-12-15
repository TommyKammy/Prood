import { describe, expect, it } from "vitest";
import {
  carryInvestment, compareInvestments, investmentBudget, newInvestmentPlan, toggleComparison, type UserId,
} from "@prood/domain";

function example() {
  let next = 0;
  const plan = newInvestmentPlan("usr_example" as UserId, () => String(++next));
  plan.roles.push({ name: "DB", capacity: [18, 50, 0] });
  plan.budget = 10_000_000;
  plan.items = [6,4,3].map((cost,i) => ({
    id: String(i), name: ["Core","Automation","Analytics"][i]!, fixed: i === 0, projectId: null,
    proposer: "", benefit: "", cost: cost * 1_000_000, days: [[[12,10,6][i]!,0,0]],
  }));
  plan.scenarios[0]!.selected = ["1"];
  plan.scenarios[1]!.selected = ["2"];
  plan.baseline = "3";
  plan.recommended = "2";
  return plan;
}

describe("quarterly investment plans", () => {
  it("keeps a known overrun visible without inventing an exact total for incomplete budgets",()=>{
    const p = example();
    p.items[2]!.cost = null;
    const ids = ["0","1","2"];
    p.budget = 9_000_000;
    expect(investmentBudget(p,ids)).toEqual({known:10_000_000,missing:["Analytics"],excess:1_000_000,total:null});
    p.budget = 0;
    expect(investmentBudget(p,ids).excess).toBe(10_000_000);
    p.budget = null;
    expect(investmentBudget(p,ids).excess).toBeNull();
    p.items[2]!.cost = 0;
    expect(investmentBudget(p,ids)).toMatchObject({total:10_000_000,missing:[]});
  });

  it("keeps fixed work, measures each month independently and computes differences against C", () => {
    const p = example();
    const out = compareInvestments(p);
    expect(out.map(r => [r.cost, r.delta, r.months[0]?.balance])).toEqual([
      [10_000_000,4_000_000,-4], [9_000_000,3_000_000,0], [6_000_000,0,6],
    ]);
    expect(out[2]?.deferred).toEqual(["1", "2"]);
    p.scenarios[1]!.selected.push("1");
    const both = compareInvestments(p);
    expect(both[1]?.remaining).toBe(-3_000_000);
    expect(both[1]?.months[0]?.balance).toBe(-10);
    expect(both[0]).toEqual(out[0]);
    p.items[2]!.days[0]![0] = null;
    p.items[2]!.cost = null;
    const incomplete = compareInvestments(p)[1]!;
    expect(incomplete.months[0]).toMatchObject({ missing: 1, balance: -4 });
    expect(incomplete.months[2]).toMatchObject({ missing: 0, balance: 0 });
    expect(incomplete.cost).toBeNull();
    expect(carryInvestment(p.items[0]!, p)).toMatchObject({ id: "0", cost: null, days: [[null,null,null]] });
  });
  it("keeps hidden scenarios and handles baseline and recommendation independently", () => {
    const p = example();
    for (const id of ["4","5","6"]) p.scenarios.push({ id, name: id, selected: [] });
    for (const id of ["4","5"]) expect(toggleComparison(p,id)).toBe(true);
    expect(toggleComparison(p,"6")).toBe(false);
    expect(toggleComparison(p,"3")).toBe(true);
    expect(p.baseline).toBe("1");
    expect(p.recommended).toBe("2");
    expect(toggleComparison(p,"6")).toBe(true);
    for (const id of ["2","4","5"]) expect(toggleComparison(p,id)).toBe(true);
    expect(p.recommended).toBeNull();
    expect(toggleComparison(p,"1")).toBe(false);
    expect(p.visible).toEqual(["1","6"]);
    expect(p.scenarios).toHaveLength(6);
  });
});
