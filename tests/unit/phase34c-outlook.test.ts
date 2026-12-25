import { describe, expect, it } from "vitest";
import type { OutlookRow } from "@prood/contracts";
import type { PortfolioId, ProjectId } from "@prood/domain";
import { delayDays, entryKey, matches, outlookTotals, segment, timelineQuarters } from "../../apps/web/src/outlook-model.js";

const row:OutlookRow = {
  portfolio:"growth" as PortfolioId, project:"product" as ProjectId, stage:"approved",
  item:"one",name:"One",quarter:"2024-Q1",cost:100,forecast:0,
};
const schedule = (end:string)=>({start:null,end,milestone:"",milestoneOn:null,dependsOn:null});

describe("quarterly outlook",()=>{
  it("adds context only to short funding ranges and respects calendar boundaries",()=>{
    const period = ["2024-Q1"];
    expect(timelineQuarters(period,false)).toEqual(["2023-Q4","2024-Q1","2024-Q2","2024-Q3"]);
    expect(timelineQuarters(period,true)).toEqual(["2024-Q1"]);
    expect(timelineQuarters(["1900-Q1"],false)[0]).toBe("1900-Q1");
    expect(timelineQuarters(["2199-Q4"],false).at(-1)).toBe("2199-Q4");
  });

  it("clips inclusive dates to each quarter, including leap days and milestones without a span",()=>{
    const span = {start:"2024-02-29",end:"2024-04-01"};
    expect(segment(span,"2024-Q1")?.width).toBeCloseTo(32/91*100);
    expect(segment(span,"2024-Q2")?.width).toBeCloseTo(1/91*100);
    expect(segment(span,"2024-Q3")).toBeNull();
    expect(segment({start:null,end:null,milestoneOn:"2024-02-29"},"2024-Q1")?.marker).toBeCloseTo(59.5/91*100);
  });

  it("uses approved end dates only and separates zero, missing and candidate forecasts",()=>{
    const delayed = {...row,original:schedule("2024-02-28"),current:schedule("2024-03-27")};
    expect(delayDays(delayed)).toBe(28);
    expect(matches(delayed,"delayed")).toBe(true);
    expect(matches({...delayed,current:delayed.original,requested:delayed.current},"delayed")).toBe(false);
    expect(matches({...delayed,current:schedule("2024-02-26")},"delayed")).toBe(false);
    expect(matches(row,"missing")).toBe(false);
    expect(matches(row,"variance")).toBe(true);
    expect(matches({...row,forecast:null},"missing")).toBe(true);
    expect(matches({...row,forecast:null,stage:"draft"},"missing")).toBe(false);
    expect(matches({...row,forecast:null},"variance")).toBe(false);
  });

  it("withholds the difference when the comparable population is incomplete",()=>{
    const other = {...row,item:"two",forecast:null};
    expect(entryKey(row)).not.toEqual(entryKey(other));
    expect(outlookTotals([row,other])).toMatchObject({comparable:1,delta:null,forecast:{total:0n,missing:1}});
    expect(outlookTotals([{...row,outsideBudget:true}])).toMatchObject({comparable:0,delta:null});
    const shared = {...row,sharedKey:"shared"};
    const duplicate = {...shared,item:"two",portfolio:"other" as PortfolioId};
    expect(outlookTotals([shared,duplicate,{...other,outsideBudget:true}])).toMatchObject({comparable:1,delta:-100n});
    expect(outlookTotals([shared,{...duplicate,cost:105}])).toMatchObject({comparable:0,delta:null,cost:{conflicts:1}});
  });
});
