export function quarterRange(from: string, to: string): string[] {
  const ordinal = (q: string) => /^(19|20|21)[0-9]{2}-Q[1-4]$/.test(q)
    ? Number(q.slice(0,4))*4 + Number(q.at(-1))-1 : NaN;
  const first = ordinal(from), count = ordinal(to) - first + 1;
  if (!(count > 0 && count <= 8)) return [];
  return Array.from({length:count},(_,i)=> Math.floor((first+i)/4)+"-Q"+(1+(first+i)%4));
}

export function outcomeProgress({baseline,target,actual,direction}: {
  baseline:number|null; target:number|null; actual:number|null; direction:"increase"|"decrease";
}) {
  if (baseline === null || target === null || actual === null ||
      (direction === "increase" ? target <= baseline : target >= baseline)) return null;
  const percent = Math.round(100*(actual-baseline)/(target-baseline));
  return Number.isFinite(percent) ? percent : null;
}

export function overlapsQuarters(range: {start:string|null;end:string|null;milestoneOn?:string|null}|undefined,
  from:string,to:string) {
  if (!range) return false;
  const quarter = (date:string)=>date.slice(0,4)+"-Q"+Math.ceil(Number(date.slice(5,7))/3);
  const left = range.start ?? range.end, right = range.end ?? range.start;
  return !!((left && right && quarter(left)<=to && quarter(right)>=from) ||
    (range.milestoneOn && quarter(range.milestoneOn)>=from && quarter(range.milestoneOn)<=to));
}
interface CostRow {
  sharedKey?:string; outsideBudget?:boolean;
  quarter:string|null; portfolio:string; project:string|null; item:string|null;
  stage:string; cost:number|null; forecast:number|null;
}
export function aggregateInvestmentCosts<T extends CostRow>(rows: T[]) {
  const byProject = new Map<string,T[]>();
  for (const row of rows) {
    if (row.stage !== "approved" || row.outsideBudget) continue;
    // Distinct investments can belong to the same project. Only a shared identity
    // across portfolios within the funding quarter can represent duplicate money.
    const key = JSON.stringify(row.project ? [row.quarter,row.project,row.sharedKey ?? row.item] :
      [row.quarter,null,row.portfolio,row.item]);
    const group = byProject.get(key) ?? [];
    group.push(row);
    byProject.set(key,group);
  }
  const groups = [...byProject.values()].map(group=>{
    const portfolios = [...new Set(group.map(r=>r.portfolio))].sort();
    function amount(key:"cost"|"forecast") {
      const values = new Set(group.map(r=>r[key]).filter(v=>v!==null));
      const value = values.size === 1 ? [...values][0]! : null;
      // Assign indivisible units in stable portfolio order.
      const shares = portfolios.map((portfolio,i)=>({portfolio,amount:value===null ? null :
        Math.floor(value/portfolios.length) + Number(i < value%portfolios.length)}));
      return { value, conflict:values.size > 1, shares };
    }
    return {row:group[0]!, occurrences:group.length, portfolios,cost:amount("cost"),forecast:amount("forecast")};
  });
  function sum(key:"cost"|"forecast") {
    let total = 0n, missing = 0, conflicts = 0;
    for (const group of groups) {
      const {value,conflict} = group[key];
      if (conflict) conflicts++;
      else if (value === null) missing++;
      else total += BigInt(value);
    }
    return {total:missing+conflicts===groups.length ? null : total, missing, conflicts};
  }
  return {groups,cost:sum("cost"),forecast:sum("forecast")};
}
