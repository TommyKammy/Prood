import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newInvestmentPlan, type UserId } from "@prood/domain";
import { investmentDraft } from "../../apps/web/src/investment-draft.js";

describe("investment comparison reload checkpoint",()=>{
  const values = new Map<string,string>();
  const scope = ["alice","workspace","portfolio","2026-Q4"] as const;
  const draft = investmentDraft(...scope);
  const plan = ()=>{
    let key = 0;
    return newInvestmentPlan("alice" as UserId,()=>String(++key));
  };
  beforeEach(()=>{
    values.clear();
    vi.stubGlobal("sessionStorage",{
      setItem:(key:string,value:string)=>values.set(key,value),
      getItem:(key:string)=>values.get(key),
      removeItem:(key:string)=>values.delete(key),
    });
  });
  afterEach(()=>{
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("keeps unfinished inputs for this user, workspace, portfolio and quarter only",()=>{
    const input = plan();
    input.scenarios[0]!.name = "";
    input.budget = 0;
    draft.save(input,0);
    for (const index of scope.keys()) {
      const [user,ws,portfolio,period] = scope.map((v,i)=>i===index ? "another" : v);
      expect(investmentDraft(user!,ws!,portfolio!,period!).read()).toBeUndefined();
    }
    expect(draft.read()).toMatchObject({plan:input,revision:0});
    draft.clear();
    expect(draft.read()).toBeUndefined();
  });

  it("rejects expired, malformed and inconsistent drafts without blocking the shared version",()=>{
    const now = vi.spyOn(Date,"now").mockReturnValue(100);
    draft.save(plan(),2);
    now.mockReturnValue(100+86400000);
    expect(draft.read()).toBeUndefined();
    expect(values.size).toBe(0);
    draft.save({...plan(),visible:["1","1"]},1);
    expect(draft.read()).toBeUndefined();
    const orphan = plan();
    orphan.scenarios[0]!.selected = ["removed"];
    draft.save(orphan,1);
    expect(draft.read()).toBeUndefined();
    draft.save(plan(),1);
    for (const key of values.keys()) values.set(key,"{");
    expect(draft.read()).toBeUndefined();
    expect(values.size).toBe(0);
    vi.stubGlobal("sessionStorage",undefined);
    draft.save(plan(),1);
    expect(draft.read()).toBeUndefined();
  });
});
