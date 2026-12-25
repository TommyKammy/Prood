import type { OutlookRow } from "@prood/contracts";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { delayDays, entryKey, variance } from "./outlook-model.js";

export function amount(value:number|bigint|null,i18n:I18nInstance,signed=false) {
  if (value===null) return "—";
  const sign = signed && value>0 ? "+" : "";
  if (i18n.getLocale()!=="ja") return sign+"¥"+value.toLocaleString("en-US");
  const n = BigInt(value), abs = n<0n ? -n : n;
  const fraction = (abs%10000n).toString().padStart(4,"0").replace(/0+$/,"");
  return (n<0n ? "−" : sign)+(abs/10000n).toLocaleString("ja-JP")+(fraction ? "."+fraction : "")+"万円";
}

export function timing(row:OutlookRow,i18n:I18nInstance) {
  const days = delayDays(row);
  if (days===null) return "";
  return days===0 ? i18n.t("outlook.onTime") : Math.abs(days)+i18n.t(days>0 ? "outlook.daysLate" : "outlook.daysEarly");
}

export function range(dates:OutlookRow["current"]|OutlookRow["tasks"],i18n:I18nInstance) {
  const milestone = dates && "milestoneOn" in dates && dates.milestoneOn;
  const span = dates?.start || dates?.end ? (dates.start ?? "—")+" – "+(dates.end ?? "—") : "";
  return [span,milestone && "◆ "+dates.milestone+" "+milestone].filter(Boolean).join(" · ") || i18n.t("wf.noDates");
}

export type DetailSource = {
  rows:OutlookRow[];
  names:Map<string,string>;
  origin:(row:OutlookRow,slip:boolean)=>HTMLElement|undefined;
};

// Route synchronization can reorder parameters during a reload.
function queryKey(params:URLSearchParams) {
  params.sort();
  return params.toString();
}

// The URL identifies an authorized row, never a cached copy of its amounts or notes.
export class PortfolioItem {
  key = "";
  private dialog?:HTMLDialogElement;
  private source?:DetailSource;
  private opener?:HTMLElement;
  private backTarget?:string;
  private initialKey = "";
  private deferredFocus?:{key:string;slip:boolean};
  private closing = false;

  constructor(private locale:()=>I18nInstance,private notify:(push:boolean)=>void,
    private compare:(row:OutlookRow)=>void) {}

  reset() {
    this.dialog?.remove();
    this.dialog = this.source = this.opener = undefined;
    this.closing = false;
    this.deferredFocus = undefined;
    this.backTarget = undefined;
    this.key = this.initialKey = "";
  }

  restore(key:string,params:URLSearchParams) {
    this.key = this.initialKey = key;
    // A direct link has no preceding list. Only consume entries pushed by open().
    if (!window.history.state?.pfDetail) return;
    const list = new URLSearchParams(params);
    list.delete("pfEntry");
    this.backTarget = queryKey(list);
  }

  open(key:string,origin:HTMLElement,source?:DetailSource) {
    this.source = source;
    this.key = this.initialKey = key;
    this.opener = origin;
    const before = window.location.search;
    this.notify(true);
    if (before!==window.location.search) {
      this.backTarget = queryKey(new URLSearchParams(before));
      const history = window.history;
      history.replaceState({...history.state,pfDetail:true},"");
    }
    this.render();
  }

  update(source:DetailSource) {
    const resume = this.deferredFocus;
    this.deferredFocus = undefined;
    if (!this.key) {
      if (resume) {
        const row = source.rows.find(r=>entryKey(r)===resume.key);
        const origin = row && source.origin(row,resume.slip);
        // The replacement timeline is attached just after update().
        if (origin) queueMicrotask(()=>{
          if (origin.isConnected && document.activeElement===document.body) origin.focus({preventScroll:true});
        });
      }
      return;
    }
    this.source = source;
    // A project can have several investments, including several in one quarter.
    const first = source.rows.find(r=>r.project===this.key);
    if (first) {
      this.key = entryKey(first);
      this.notify(false);
    }
    this.render();
  }

  unavailable() {
    this.update({rows:[],names:new Map(),origin:()=>undefined});
  }

  backToList() {
    if (this.backTarget===undefined || this.backTarget!==queryKey(new URLSearchParams(window.location.search))) return false;
    this.close(true);
    return true;
  }

  close(history=false) {
    if (!history && this.backTarget!==undefined) {
      if (!this.closing) window.history.back();
      this.closing = true;
      return;
    }
    const {source,opener,initialKey,key} = this;
    const row = source?.rows.find(r=>entryKey(r)===(initialKey || key) || r.project===initialKey);
    this.reset();
    if (!history) this.notify(false);
    const slip = !!opener?.hasAttribute("data-outlook-slip");
    const origin = opener?.isConnected ? opener : row && source?.origin(row,slip);
    if (origin?.closest("[inert]") && row) {
      this.deferredFocus = {key:entryKey(row),slip};
      return;
    }
    origin?.focus({preventScroll:true});
    if (origin && !opener) origin.scrollIntoView({block:"nearest",inline:"nearest"});
  }

  private render() {
    const i18n = this.locale(), {t} = i18n;
    const source = this.source;
    const rows = source?.rows ?? [];
    const index = rows.findIndex(r=>entryKey(r)===this.key);
    const row = rows[index];
    const dialog = this.dialog ?? el("dialog",{cls:"pf-item-pane",attrs:{"aria-label":t("outlook.detail")}});
    const move = (step:number)=>{
      const next = rows[index+step];
      if (index<0 || !next) return;
      this.key = entryKey(next);
      this.notify(false);
      this.render();
      dialog.scrollTop = 0;
    };
    dialog.oncancel = e=>{e.preventDefault();this.close();};
    dialog.onkeydown = e=>{
      e.stopPropagation();
      if (e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
      if (e.key==="ArrowUp" || e.key==="ArrowDown") {
        e.preventDefault();
        move(e.key==="ArrowUp" ? -1 : 1);
      }
    };
    dialog.onclick = e=>{
      if (e.target!==dialog) return;
      const b = dialog.getBoundingClientRect();
      if (e.clientX<b.left || e.clientX>b.right || e.clientY<b.top || e.clientY>b.bottom) this.close();
    };
    const action = (name:string,label:string,text:string,click:()=>void,disabled=false)=>
      el("button",{text,disabled,attrs:{"aria-label":label,"data-item-action":name,title:label},on:{click}});
    const focused = dialog.querySelector<HTMLElement>(":focus")?.dataset.itemAction;
    const header = el("header",{},el("span",{text:t("outlook.detail")+"　"+(row ? (index+1)+" / "+rows.length : "")}),
      action("previous",t("outlook.previous"),"↑",()=>move(-1),index<=0),
      action("next",t("outlook.next"),"↓",()=>move(1),index<0 || index===rows.length-1),
      action("close",t("action.close"),"×",()=>this.close()));
    const body = el("div",{cls:"pf-item-body",attrs:{"aria-live":"polite"}});
    dialog.replaceChildren(header,body);
    if (!source || !row) body.textContent = t(source ? "outlook.unavailable" : "auth.loading");
    else {
      const approved = row.stage==="approved";
      const money = (n:number|null)=>n===null ? t("pf.missingAmount") : amount(n,i18n);
      const field = (name:string,value:string)=>el("div",{cls:"pf-item-field"},el("span",{text:name}),el("strong",{text:value}));
      const reason = (name:string,value?:string)=>el("div",{cls:"pf-item-reason"},
        el("strong",{text:name}),el("p",{text:value || t("outlook.noReason")}));
      const delta = variance(row);
      const tasks = row.tasks;
      body.append(el("h2",{text:row.name}),el("p",{text:[source.names.get(row.portfolio),t(`wf.${row.stage}`),
        row.outsideBudget && t("wf.foreignBudget")].filter(Boolean).join(" · ")}),
        field(t("pf.lead"),row.leadName ?? "—"));
      if (row.quarter) {
        body.append(el("h3",{text:t("inv.title")+"　"+row.quarter+" · v"+row.revision}),
          field(t(approved ? "pf.approvedCost" : "wf.candidateCost"),money(row.cost)));
        if (approved) body.append(field(t("pf.adoption"),row.adoptedName ?? "—"),
          field(t("pf.forecast"),money(row.forecast)),
          field(t("pf.difference"),amount(delta,i18n,true)),reason(t("outlook.costReason"),row.forecastReason));
      }
      body.append(el("h3",{text:t("outlook.timeline")}));
      if (approved) {
        body.append(field(t("wf.original"),range(row.original,i18n)),
          field(t("wf.currentPlan"),[range(row.current,i18n),timing(row,i18n)].filter(Boolean).join(" · ")));
        if (row.scheduleReason || delayDays(row)) body.append(reason(t("outlook.dateReason"),row.scheduleReason));
        if (row.requested) body.append(field(t("wf.pendingPlan"),range(row.requested,i18n)),
          reason(t("outlook.requestReason"),row.requestReason));
      }
      if (tasks) {
        body.append(field(t("wf.tasks"),range(tasks,i18n)),field(t("outlook.taskProgress"),
          (tasks.count ? Math.round(100*tasks.completed/tasks.count)+"% ("+tasks.completed+"/"+tasks.count+")" : "—")+
          (tasks.partial ? " · "+t("wf.partial") : "")));
      } else body.append(el("p",{text:t(row.project ? "wf.noTasks" : "outlook.notLinked")}));
      if (row.item && row.quarter && row.revision) body.append(el("button",{cls:"prood-btn-primary",
        text:t("outlook.compareItem")+" →",attrs:{"data-item-action":"compare"},on:{click:()=>this.compare(row)}}));
      else body.append(el("p",{text:t("outlook.noComparison")}));
    }
    if (!this.dialog) {
      this.dialog = dialog;
      document.body.append(dialog);
      dialog.showModal();
    }
    const target = focused && dialog.querySelector<HTMLButtonElement>('[data-item-action="'+focused+'"]:enabled');
    (target || header.querySelector<HTMLButtonElement>('[data-item-action="close"]')!)?.focus({preventScroll:true});
  }
}
