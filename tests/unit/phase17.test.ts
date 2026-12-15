import { expect, it } from "vitest";
import { aggregateInvestmentCosts, completionWeek, outcomeProgress, overlapsQuarters, quarterRange } from "@prood/domain";

it("bounds consecutive quarters across years",()=>{
  expect(quarterRange("2025-Q4","2026-Q2")).toEqual(["2025-Q4","2026-Q1","2026-Q2"]);
  expect(quarterRange("2025-Q4","2027-Q4")).toEqual([]);
  expect(quarterRange("2025-Q5","2026-Q2")).toEqual([]);
  expect(quarterRange("2025-Q4","2025-Q3")).toEqual([]);
});

it("uses change from baseline in the requested direction and distinguishes unknown data",()=>{
  const lower = {baseline:10,target:5,actual:6,direction:"decrease" as const};
  expect(outcomeProgress(lower)).toBe(80);
  expect(outcomeProgress({...lower,actual:4})).toBe(120);
  expect(outcomeProgress({...lower,actual:12})).toBe(-40);
  expect(outcomeProgress({...lower,direction:"increase"})).toBeNull();
  expect(outcomeProgress({...lower,actual:null})).toBeNull();
  expect(outcomeProgress({...lower,target:10})).toBeNull();
  expect(outcomeProgress({direction:"increase",baseline:0,target:5,actual:4})).toBe(80);
});

it("deduplicates by project and quarter and distributes whole yen deterministically",()=>{
  const row = {quarter:"2026-Q1",portfolio:"B",project:"p",stage:"approved",cost:101,forecast:110,item:"a"};
  const other = {...row,portfolio:"A"};
  const totals = aggregateInvestmentCosts([row,other,row,{...row,quarter:"2026-Q2"},
    {...row,stage:"draft",project:"q"},{...row,project:null},{...other,project:null}]);
  expect(totals.cost.total).toBe(404n);
  expect(totals.groups[0]?.cost.shares).toEqual([{portfolio:"A",amount:51},{portfolio:"B",amount:50}]);
  const conflict = aggregateInvestmentCosts([row,{...other,cost:98},{...row,project:"q",cost:null}]);
  expect(conflict.cost).toEqual({total:null,missing:1,conflicts:1});
  expect(conflict.forecast.total).toBe(220n);
});

it("adds distinct investments for one project and allocates only shared investments",()=>{
  const item = {stage:"approved",project:"p",portfolio:"A",item:"one",quarter:"2026-Q1",cost:2500000,forecast:2700000};
  const second = {...item,item:"two",sharedKey:"common"};
  const peer = {...second,portfolio:"B",item:"three"};
  const result = aggregateInvestmentCosts([item,second,peer,{...item,quarter:"2025-Q4",outsideBudget:true}]);
  expect(result.cost.total).toBe(5000000n);
  expect(result.forecast.total).toBe(5400000n);
  expect(result.groups[1]?.cost.shares.map(s=>s.amount)).toEqual([1250000,1250000]);
  expect(aggregateInvestmentCosts([item,{...peer,sharedKey:"another"}]).cost.total).toBe(5000000n);
  expect(aggregateInvestmentCosts([second,{...peer,cost:1}]).cost.conflicts).toBe(1);
});

it("includes delivery boundaries and isolated milestones while keeping Sunday as the weekly cutoff",()=>{
  const q = "2027-Q1";
  expect(overlapsQuarters({start:"2026-12-05",end:"2027-01-01"},q,q)).toBe(true);
  expect(overlapsQuarters({start:null,end:"2026-12-31"},q,q)).toBe(false);
  expect(overlapsQuarters({start:null,end:null,milestoneOn:"2027-03-31"},q,q)).toBe(true);
  expect(completionWeek("2026-12-12","Asia/Tokyo").start).toBe("2026-12-06");
  expect(completionWeek("2026-12-13","Asia/Tokyo").start).toBe("2026-12-13");
  expect(completionWeek("2026-12-14","Asia/Tokyo").start).toBe("2026-12-13");
});
