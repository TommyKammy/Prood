import type { InvestmentResponse, InvestmentSnapshot, PortfolioDto, ProjectDto, WorkspaceMemberDto } from "@prood/contracts";
import {
  carryInvestment, compareInvestments, emptyMonths, newInvestmentPlan, toggleComparison,
  type InvestmentItem, type InvestmentMonths, type InvestmentPlan, type InvestmentScenario,
  type ProjectId, type UserId,
} from "@prood/domain";
import { currentQuarter, sections as tabs, type PortfolioSurface, type PlanRoute } from "./portfolio-route.js";
import { investmentDraft, type Checkpoint } from "./investment-draft.js";
import { comparisonTable, showReview } from "./investment-comparison.js";
import { workflowPanel } from "./investment-workflow.js";
import { apiRequest } from "./api.js";
import { listWorkspaceMembers } from "./admin-api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";

const uid = () => crypto.randomUUID?.() ??
  Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, "0")).join("");
const button = (key: string, text: string, click: () => void, disabled = false) =>
  el("button", { cls: "prood-btn-secondary prood-btn-compact", text, disabled,
    attrs: { "data-inv": key }, on: { click } });
const row = (...nodes: (Node | string | false | null)[]) => el("div", { cls: "inv-row" }, ...nodes);
const field = (label: string, input: HTMLElement) => el("label", { cls: "inv-field" }, label, input);
const hint = (text: string) => el("small", { text });
const tag = (text: string, tone = "") => el("span", { cls: "inv-tag " + tone, text });
type Tab = typeof tabs[number];

function shift(period: string, step: number) {
  const q = Number(period.slice(0,4)) * 4 + Number(period.slice(-1)) - 1 + step;
  return Math.floor(q / 4) + "-Q" + (q % 4 + 1);
}

export function investments(p: PortfolioDto, user: UserId, projects: readonly ProjectDto[], i18n: I18nInstance,
  entry?: { quarter: string; revision: number; itemId?:string },
  onDelivery?: (project:ProjectId,create:boolean)=>void) {
  const dialog = el("dialog", { cls: "inv-dialog" });
  mountInvestments(dialog,p,user,projects,i18n,entry,onDelivery);
  return dialog;
}

export function mountInvestments(dialog: HTMLElement, p:PortfolioDto, user:UserId, projects:readonly ProjectDto[],
  i18n:I18nInstance, entry?: {quarter:string;revision:number;itemId?:string},
  onDelivery?: (project:ProjectId,create:boolean)=>void, page?:PortfolioSurface<PlanRoute>,
  openOutlook?:(quarter:string)=>void) {
  let focusItem = entry?.itemId;
  let comparisonItem = page?.route.item;
  const { t } = i18n;
  const ja = i18n.getLocale() === "ja";
  let quarter = currentQuarter();
  let plan: InvestmentPlan;
  let members: WorkspaceMemberDto[] = [];
  let review:InvestmentResponse["review"];
  let snapshot: InvestmentSnapshot | null = null;
  let previous: InvestmentItem[] | undefined;
  let latest = 0;
  let tab: Tab = entry ? "workflow" : page?.route.section ?? "compare";
  let editable = false;
  let dirty = false;
  let restored = false;
  let stale = false;
  const checkpoint = () => investmentDraft(user,p.workspaceId,p.id,quarter);
  let saving = false;
  let seq = 0;
  let grantSeq = 0;
  let loading = false;
  let pinnedVersion: number | undefined;
  const title = t("inv.title") + " · " + p.name + (p.archivedAt ? " · " + t("wf.archived") : "");
  const heading = el("header", { cls: "inv-header" });
  const content = el("div", { cls: "inv-content" });
  const tabButtons = tabs.map(key=>button(key,t(`inv.${key}`),()=>switchTab(key)));
  const nav = row(...tabButtons);
  nav.classList.add("inv-nav");
  const body = el("div",{cls:"inv-body"});
  content.append(nav,body);
  const status = el("span", { attrs: { role: "status" } });
  const footer = el("footer");
  dialog.classList.add("inv-dialog");
  dialog.setAttribute("aria-label",title);
  dialog.replaceChildren(heading,content,footer);
  let workflow: ReturnType<typeof workflowPanel> | undefined;
  const discard = () => dirty ? window.confirm(t("inv.discard")) : workflow?.discard() ?? true;
  const canLeave = () => !saving && discard();
  const dismiss = () => {
    if (page) page.close();
    else if (dialog instanceof HTMLDialogElement) dialog.close();
  };
  const close = button("close", t(page ? "pf.overview" : "action.close"), () => { if (canLeave()) dismiss(); });
  const lifetime = new AbortController();
  const active = () => !lifetime.signal.aborted && (!(dialog instanceof HTMLDialogElement) || dialog.open);
  dialog.onkeydown = e => {
    e.stopPropagation();
    if (page && e.key==="Escape" && !e.isComposing && !e.defaultPrevented && canLeave()) dismiss();
  };
  if (page) {
    page.canLeave = canLeave;
    page.signal.addEventListener("abort",()=>lifetime.abort(),{once:true});
  } else if (dialog instanceof HTMLDialogElement) {
    dialog.oncancel = e => { if (!canLeave()) e.preventDefault(); };
    dialog.onclose = () => { lifetime.abort(); dialog.remove(); };
    document.body.append(dialog);
    dialog.showModal();
  }
  const endpoint = (q: string) => "/api/v1/workspaces/" + p.workspaceId + "/portfolios/" + p.id + "/investments/" + q;
  const money = (n: number | null) => n === null ? "—" : ja ?
    (n / 10000).toLocaleString("ja-JP", { maximumFractionDigits: 4 }) + "万円" : "¥" + n.toLocaleString("en-US");
  const month = (index: number) => new Intl.DateTimeFormat(ja ? "ja" : "en", { month: "short" })
    .format(new Date(2024, (Number(quarter.slice(-1)) - 1) * 3 + index, 1));
  function refreshDecision() {
    if (tab!=="compare") return;
    showReview(content,{revision:snapshot?.revision ?? 0,review,pinned:!!pinnedVersion,dirty,
      open:version=>navigate(quarter,version),workflow:()=>switchTab("workflow"),
      outlook:openOutlook && !p.archivedAt ? ()=>openOutlook(quarter) : undefined},i18n);
  }
  function conflict() {
    if (stale) return;
    stale = true;
    status.textContent = "";
    renderFooter();
  }
  const change = () => {
    const first = !dirty;
    dirty = true;
    if (first) refreshDecision();
    if (!stale) status.textContent = t("inv.dirty");
  };
  const update = () => { change(); render(); };

  // Keep invalid numbers visible until corrected, even when an action redraws the form.
  content.addEventListener("click", e => {
    if (!workflow && e.target instanceof Element && e.target.closest('button, input[type="checkbox"]') && !validInputs()) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  function input(key: string, value: string, write: (v: string) => void, max = 100) {
    const node = el("input", { cls: "prood-input", val: value, disabled: !editable,
      attrs: { "data-inv": key, maxlength: max } });
    node.oninput = () => { write(node.value); change(); };
    return node;
  }

  function numeric(key: string, value: number | null, write: (v: number | null) => void, currency = false) {
    const unit = currency && ja ? 10000 : 1;
    const node = el("input", { type: "number", cls: "prood-input", disabled: !editable,
      val: value === null ? "" : String(value / unit), placeholder: "—",
      attrs: { "data-inv": key, min: 0, max: currency ? 1e13 / unit : 1e6, step: currency ? 1 / unit : 0.01 } });
    const equivalent = hint("");
    const convert = () => {
      equivalent.textContent = !node.value || !node.validity.valid ? "—" : ja
        ? "¥" + Math.round(node.valueAsNumber*unit).toLocaleString("ja-JP")
        : (node.valueAsNumber/10000).toLocaleString("en-US",{maximumFractionDigits:4}) + " × ¥10,000";
    };
    node.oninput = () => {
      if (currency) convert();
      if (node.validity.valid) write(node.value === "" ? null :
        currency ? Math.round(node.valueAsNumber * unit) : node.valueAsNumber);
      change();
    };
    if (!currency) return node;
    convert();
    return el("span",{cls:"wf-money"},node,equivalent);
  }

  function select(key: string, current: string, options: string[][], write: (value: string) => void) {
    const node = el("select", { cls: "prood-select", attrs: { "data-inv": key } },
      ...options.map(([val,text]) => el("option", { text, val, selected: val === current })));
    node.onchange = () => write(node.value);
    return node;
  }

  const prev = button("prev", "‹", () => navigate(shift(quarter,-1)));
  const next = button("next", "›", () => navigate(shift(quarter,1)));
  prev.setAttribute("aria-label", t("inv.prev"));
  next.setAttribute("aria-label", t("inv.next"));
  const label = el("strong",{attrs:{"aria-live":"polite"}});
  const period = row(prev,label,next);
  period.setAttribute("aria-label", t("inv.period"));
  const versionsSlot = row();
  versionsSlot.classList.add("inv-versions");
  const actions = row(period,versionsSlot,close);
  actions.classList.add("inv-actions");
  heading.append(el("h2", { text: page ? t("inv.title") : title }),actions);

  function header(loaded: boolean) {
    prev.disabled = saving || quarter === "1900-Q1";
    next.disabled = saving || quarter === "2199-Q4";
    if (label.textContent !== quarter) label.textContent = quarter;
    versionsSlot.replaceChildren();
    if (loaded && latest && snapshot) {
      const versions = Array.from({length: latest}, (_,i) => [String(latest-i),
        "v" + (latest-i) + (i === 0 ? " · " + t("inv.latest") : "")]);
      const history = select("history", String(snapshot!.revision), versions, val => {
        history.value = String(snapshot!.revision);
        navigate(quarter, Number(val) === latest ? undefined : Number(val));
      });
      history.setAttribute("aria-label", t("inv.history"));
      versionsSlot.append(hint(t("inv.history")),history);
      if (page && pinnedVersion===latest && !editable) {
        versionsSlot.append(button("latest",t("compare.openLatest"),()=>navigate(quarter),saving));
      }
    }
  }

  // Recheck grants on membership changes and on return to the tab.
  async function revalidate() {
    const current = snapshot;
    if (!active() || saving) return;
    // Invalidate a response that was authorized before this refresh.
    if (loading) return load(quarter,pinnedVersion);
    if (!current && !editable) return;
    const generation = seq;
    const request = ++grantSeq;
    const valid = () => active() && generation===seq && request===grantSeq && current===snapshot && !saving;
    void workflow?.refresh();
    const response = await apiRequest<InvestmentResponse>(endpoint(quarter) +
      (pinnedVersion ? "?revision=" + pinnedVersion : ""));
    if (!valid()) return;
    if (!response.ok) {
      if ([401,403,404].includes(response.status)) unavailable(response.status);
    } else if (editable && !response.data.editable) {
      useResponse(response.data);
    } else if (!pinnedVersion && !dirty && !workflow?.changed() && response.data.latest > latest) {
      useResponse(response.data);
    } else {
      if (dirty && response.data.latest > (current?.revision ?? 0)) {
        conflict();
        // The latest plan may no longer reference the same projects as the
        // draft base. Its grants alone cannot authorize the older content.
        if (current) {
          const base = await apiRequest<InvestmentResponse>(endpoint(quarter)+"?revision="+current.revision);
          if (!valid()) return;
          if (!base.ok) {
            if ([401,403,404].includes(base.status)) return load(quarter);
            return;
          }
          if (base.data.latest!==response.data.latest) return revalidate();
        }
      }
      if ((pinnedVersion || dirty) && response.data.latest!==latest) {
        latest = response.data.latest;
        header(true);
      }
      // Preserve keyboard focus on the review and outlook links on routine refreshes.
      if (JSON.stringify(review)!==JSON.stringify(response.data.review)) {
        review = response.data.review;
        refreshDecision();
      }
    }
  }
  window.addEventListener("prood:portfolios-refresh", revalidate, { signal: lifetime.signal });
  window.addEventListener("focus", revalidate, { signal: lifetime.signal });
  // Only a real page unload checkpoints the plan. An accepted in-app
  // discard must not resurrect the draft when the quarter is reopened.
  if (page) window.addEventListener("pagehide", event => {
    if (!event.persisted && active() && editable && dirty && !pinnedVersion) {
      checkpoint().save(plan,snapshot?.revision ?? 0);
    }
  }, {signal:lifetime.signal});
  window.addEventListener("beforeunload", e => {
    if ((dirty || workflow?.changed()) && active()) e.preventDefault();
  }, { signal: lifetime.signal });

  function navigate(q: string, version?: number) {
    if (saving || !discard()) return;
    if (page && q !== quarter) {
      // A shorter quarter (or a pending request) must not clamp the page scroll
      // and move the arrows away from the pointer.
      const top = Math.floor(dialog.getBoundingClientRect().top);
      dialog.style.minBlockSize = `calc(100dvh - ${top}px)`;
    } else tab = "compare";
    comparisonItem = focusItem = undefined;
    void load(q,version,true);
  }

  function unavailable(statusCode:number) {
    grantSeq++;
    loading = dirty = editable = false;
    previous = undefined;
    snapshot = null;
    workflow = undefined;
    plan = newInvestmentPlan(user, uid);
    header(false);
    for (const control of tabButtons) control.disabled = true;
    body.removeAttribute("aria-busy");
    const message = [401,403,404].includes(statusCode) ? "inv.disabled" : "inv.loadFailed";
    body.replaceChildren(el("p",{text:t(message),attrs:{role:"alert"}}),button("reload",t("inv.reload"),()=>{
      void load(quarter,pinnedVersion);
      tabButtons.find(control=>control.dataset.inv===tab)?.focus({preventScroll:true});
    }));
    footer.replaceChildren();
  }
  function syncRoute() {
    page?.update({view:"investment",quarter,section:tab,version:pinnedVersion,item:comparisonItem});
  }
  function syncTabs() {
    for (const control of tabButtons) {
      const pressed = String(control.dataset.inv === tab);
      if (control.getAttribute("aria-pressed") !== pressed) control.setAttribute("aria-pressed",pressed);
    }
  }
  async function load(q: string, version?: number, updateRoute = false) {
    const request = ++seq;
    loading = true;
    dirty = editable = false;
    quarter = q;
    previous = undefined;
    snapshot = null;
    workflow = undefined;
    pinnedVersion = version;
    if (updateRoute) syncRoute();
    header(false);
    for (const control of tabButtons) control.disabled = false;
    syncTabs();
    body.setAttribute("aria-busy","true");
    body.replaceChildren(el("p", { text: t("auth.loading"),attrs:{role:"status"} }));
    footer.replaceChildren();
    const res = await apiRequest<InvestmentResponse>(endpoint(q) + (version ? "?revision=" + version : ""));
    if (!active() || request !== seq) return;
    if (!res.ok) {
      if (page && !version && [401,403,404].includes(res.status)) checkpoint().clear();
      return unavailable(res.status);
    }
    if (!members.length || res.data.editable) {
      const people = await listWorkspaceMembers(p.workspaceId);
      if (!active() || request !== seq) return;
      if (people.ok) members = people.data.members.filter(m => !m.disabledAt && m.role !== "viewer");
    }
    const data = res.data;
    let baseSnapshot = data.snapshot;
    let draft = page && !version && data.editable ? checkpoint().read() : undefined;
    if (draft && draft.revision !== data.latest) {
      // A draft is always based on its original version, never silently
      // rebased on the last writer's plan. Verify access to both versions.
      if (draft.revision === 0) baseSnapshot = null;
      else {
        const base = await apiRequest<InvestmentResponse>(endpoint(q)+"?revision="+draft.revision);
        if (!active() || request !== seq) return;
        if (!base.ok) {
          if (![401,403,404].includes(base.status)) return unavailable(base.status);
          checkpoint().clear();
          return load(q,version);
        }
        if (base.data.latest!==data.latest) return load(q,version);
        baseSnapshot = base.data.snapshot;
      }
    }
    if (draft) {
      const allowed = new Set([...projects.map(project=>project.id),
        ...(baseSnapshot?.plan.items.map(item=>item.projectId) ?? [])]);
      if (draft.plan.items.some(item=>item.projectId && !allowed.has(item.projectId))) draft = undefined;
    }
    if (page && !version) checkpoint().clear();
    useResponse(draft ? {...data,snapshot:baseSnapshot} : data,draft);
    content.scrollTop = 0;
    if (comparisonItem && tab==="compare") {
      const match = content.querySelector<HTMLElement>("[data-comparison-item]");
      if (match) {
        match.focus({preventScroll:true});
        match.scrollIntoView({block:"center",inline:"nearest"});
      } else status.textContent = t("outlook.unavailable");
    }
  }
  function useResponse(data: InvestmentResponse,draft?:Checkpoint) {
    loading = false;
    latest = data.latest;
    snapshot = data.snapshot;
    review = data.review;
    plan = draft?.plan ?? (snapshot ? structuredClone(snapshot.plan) : newInvestmentPlan(user, uid));
    editable = data.editable;
    dirty = restored = !!draft;
    status.textContent = draft ? t("compare.restore") : "";
    stale = !!draft && draft.revision!==latest;
    render();
  }

  async function save() {
    if (!editable || saving || stale) return;
    if (!validInputs()) return;
    const seen = new Set<string>();
    for (const item of plan.items) {
      const value = item.sharedKey ?? item.id;
      const identity = JSON.stringify([item.projectId,value]);
      if (seen.has(identity) || !/^[a-zA-Z0-9_-]{1,64}$/.test(value)) {
        tab = "ledger";
        syncRoute();
        render();
        status.textContent = t("wf.invalidKey");
        content.querySelector<HTMLInputElement>('[data-inv="key-'+item.id+'"]')?.focus();
        return;
      }
      seen.add(identity);
    }
    grantSeq++;
    saving = true;
    header(true);
    content.inert = footer.inert = true;
    status.textContent = t("auth.loading");
    const result = await apiRequest<InvestmentResponse>(endpoint(quarter), "PUT", { revision: snapshot?.revision ?? 0, plan });
    saving = false;
    if (!active()) return;
    content.inert = footer.inert = false;
    if (result.ok) {
      useResponse(result.data);
      status.textContent = t("inv.saved");
    } else if (result.status === 403 || result.status === 404 || result.status === 401) {
      unavailable(result.status);
    } else {
      header(true);
      if (result.status === 409) conflict();
      else status.textContent = t(result.status === 400 ? "inv.invalid" : "planning.failed");
    }
  }

  function validInputs() {
    const invalid = content.querySelector<HTMLInputElement>("input:invalid");
    if (!invalid) return true;
    status.textContent = t("inv.input");
    invalid.reportValidity();
    return false;
  }

  function switchTab(next: Tab) {
    if (tab === next) return;
    if (workflow ? !workflow.discard() : !validInputs()) return;
    if (workflow) status.textContent = "";
    const leavingWorkflow = !!workflow;
    tab = next;
    syncRoute();
    if (loading) return syncTabs();
    render();
    if (leavingWorkflow) void revalidate();
    content.scrollTop = 0;
  }
  function render() {
    const focus = (document.activeElement as HTMLElement | null)?.dataset.inv;
    const viewport = content.querySelector(".inv-cards");
    const position = viewport && {left:viewport.scrollLeft,top:viewport.scrollTop};
    const y = content.scrollTop;
    header(true);
    syncTabs();
    workflow = tab === "workflow" && snapshot && !dirty ?
      workflowPanel(endpoint(quarter) + "/workflow",snapshot,user,members,i18n,money,month,uid,
        version=>navigate(quarter,version), locked=>{
          saving = content.inert = footer.inert = locked;
          header(true);
        },status,focusItem,onDelivery && ((id,create)=>{
          if (!saving && discard()) {
            dismiss();
            onDelivery(id,create);
          }
        })) : undefined;
    focusItem = undefined;
    body.replaceChildren(tab === "workflow" ? workflow?.root ?? hint(t("wf.first")) : tab === "compare" ? comparison() : tab === "ledger" ? ledger() :
      tab === "resources" ? resources() : settings());
    body.removeAttribute("aria-busy");
    refreshDecision();
    renderFooter();
    syncMoves();
    content.scrollTop = y;
    const grid = content.querySelector(".inv-cards");
    if (grid && position) grid.scrollTo(position);
    if (focus) dialog.querySelector<HTMLElement>('[data-inv="' + focus + '"]')?.focus({ preventScroll: true });
  }

  function renderFooter() {
    const info = snapshot ? "v" + snapshot.revision + " · " + snapshot.authorName + " · " +
      new Date(snapshot.savedAt).toLocaleString(ja ? "ja-JP" : "en-US") : t("inv.new");
    // A validation message or an action hint must never replace conflict recovery.
    footer.replaceChildren(el("div", {}, hint(info), status,stale && row(hint(t("compare.older")),
      button("reload",t("compare.openLatest"),()=>navigate(quarter)))));
    if (!workflow) {
      if (restored && !stale) footer.append(button("discard-draft",t("compare.discard"),()=>navigate(quarter)));
      footer.append(editable ? button("save",t("inv.save"),()=>void save(),stale) : tag(t("inv.readonly")));
    }
  }

  function check(key: string, value: boolean, write: (v: boolean) => void, locked = false) {
    const box = el("input", { type: "checkbox", checked: value, disabled: !editable || locked,
      attrs: { "data-inv": key } });
    box.onchange = () => { write(box.checked); update(); };
    return box;
  }
  function settings() {
    const inactive = plan.readers.filter(id => !members.some(m => m.userId === id));
    const owner = select("owner", plan.owner, members.map(m => [m.userId, m.displayName]), value => {
      plan.owner = value as UserId;
      plan.readers = plan.readers.filter(id => id !== value);
      update();
    });
    if (!members.some(m => m.userId === plan.owner)) owner.prepend(el("option", { val: plan.owner, text: "—", selected: true }));
    owner.disabled = !editable || !members.length;
    return el("section", { cls: "inv-section" },
      row(field(t("inv.owner"), owner),
        field(t("inv.budget"), numeric("budget", plan.budget, v => plan.budget = v, true))),
      el("h3", { text: t("inv.readers") }), hint(t("inv.access")),
      editable && inactive.length > 0 && !!members.length && row(...inactive.map(id =>
        el("label", { cls: "inv-check" }, check("reader-" + id, true, () => {
          plan.readers = plan.readers.filter(key => key !== id);
        }), t("inv.inactive") + " · " + id))),
      row(...members.filter(m => m.userId !== plan.owner && m.role !== "admin").map(m =>
        el("label", { cls: "inv-check" }, check("reader-" + m.userId, plan.readers.includes(m.userId),
          value => plan.readers = value ? [...plan.readers,m.userId] : plan.readers.filter(id => id !== m.userId)),
        m.displayName))));
  }
  function days(key: string, values: InvestmentMonths, name: string) {
    return row(...values.map((n,i) => field(name + " · " + month(i),
      numeric(key + "-" + i,n,v => values[i] = v))));
  }
  function resources() {
    return el("section", { cls: "inv-section" },
      el("h3", { text: t("inv.capacity") }), hint(t("inv.blank")),
      ...plan.roles.map((role,i) => row(
        field(t("inv.role"), input("role-" + i, role.name, name => role.name = name)),
        days("capacity-" + i, role.capacity, t("inv.capacity")),
        editable && button("drop-role-" + i, t("inv.delete"), () => {
          if (!window.confirm(t("inv.confirm"))) return;
          plan.roles.splice(i,1);
          for (const item of plan.items) item.days.splice(i,1);
          update();
        }))),
      editable && button("add-role", t("inv.addRole"), () => {
        plan.roles.push({ name: t("inv.role") + " " + (plan.roles.length + 1), capacity: emptyMonths() });
        for (const item of plan.items) item.days.push(emptyMonths());
        update();
        content.querySelector<HTMLInputElement>('[data-inv="role-' + (plan.roles.length-1) + '"]')?.select();
      }, plan.roles.length >= 20),
      button("enter-demand", t("inv.ledger") + " →", () => switchTab("ledger")));
  }
  function removeItem(item: InvestmentItem) {
    if (!window.confirm(t("inv.confirm"))) return;
    plan.items = plan.items.filter(i => i !== item);
    for (const s of plan.scenarios) s.selected = s.selected.filter(id => id !== item.id);
    update();
  }
  function itemForm(item: InvestmentItem) {
    const key = item.id;
    const source = select("source-" + key, item.projectId ?? "", [["","—"], ...projects.map(pr => [pr.id,pr.name])],
      value => { item.projectId = (value || null) as ProjectId | null; change(); });
    if (item.projectId && !projects.some(pr => pr.id === item.projectId)) {
      source.append(el("option", { val: item.projectId, text: item.projectId, selected: true }));
    }
    source.disabled = !editable;
    return el("section", { cls: "inv-section", attrs: { "data-inv-item": key } },
      row(field(t("inv.name"), input("name-" + key, item.name, v => item.name = v)),
        field(t("inv.proposer"), input("proposer-" + key,item.proposer,v => item.proposer = v)),
        field(t("inv.cost"), numeric("cost-" + key,item.cost,v => item.cost = v,true)),
        el("label", { cls: "inv-check" }, check("fixed-" + key,item.fixed,v => {
          item.fixed = v;
          for (const s of plan.scenarios) s.selected = s.selected.filter(id => id !== key);
        }), t("inv.markFixed")),
        editable && button("drop-" + key,t("inv.delete"),() => removeItem(item))),
      row(field(t("inv.benefit"), input("benefit-" + key,item.benefit,v => item.benefit = v,1000)),
        field(t("inv.source"),source),
        field(t("wf.sharedKey"),input("key-"+key,item.sharedKey ?? key,v=>{
          if (!v.trim() || v.trim()===key) delete item.sharedKey;
          else item.sharedKey = v.trim();
        },64))),
      hint(t("wf.keyHint")),
      plan.roles.length ? el("strong", { text: t("inv.demand") }) : hint(t("inv.noRole")),
      ...plan.roles.map((role,i) => days("days-" + key + "-" + i, item.days[i]!, role.name)));
  }
  async function carry() {
    const request = seq;
    const target = plan;
    const res = await apiRequest<InvestmentResponse>(endpoint(shift(quarter,-1)));
    if (!active() || request !== seq || plan !== target || saving) return;
    previous = res.ok ? res.data.snapshot?.plan.items ?? [] : [];
    render();
  }
  function ledger() {
    const available = previous?.filter(i => !plan.items.some(item => item.id === i.id));
    const full = plan.items.length >= 100;
    return el("div", { cls: "inv-stack" }, row(
      editable && button("add-item", t("inv.addItem"), () => {
        const id = uid();
        plan.items.push({ id, name: "", proposer: "", benefit: "", fixed: false, cost: null,
          projectId: null, days: plan.roles.map(emptyMonths) });
        update();
        content.querySelector<HTMLInputElement>('[data-inv="name-' + id + '"]')?.focus();
      }, full),
      editable && button("carry", t("inv.carry"), () => void carry(), full || quarter === "1900-Q1"),
      button("set-capacity", t("inv.resources") + " →", () => switchTab("resources"))),
      editable && available && el("section", { cls: "inv-section" }, hint(t(available.length ? "inv.carryHint" : "inv.none")),
        row(...available.map(item => button("carry-" + item.id, "＋ " + item.name, () => {
          plan.items.push(carryInvestment(item,plan));
          update();
        }, full)))),
      hint(t("inv.blank")), ...plan.items.map(itemForm));
  }

  function add(source?: InvestmentScenario) {
    const id = uid();
    let n = 0;
    let name: string;
    do {
      n++;
      name = source ? source.name.slice(0,85) + " (" + n + ")" : n <= 26 ? String.fromCharCode(64+n) : String(n);
    } while (plan.scenarios.some(s => s.name.trim() === name));
    plan.scenarios.push({ name, id, selected: [...(source?.selected ?? [])] });
    const shown = toggleComparison(plan,id);
    update();
    if (!shown) status.textContent = t("inv.full");
    else content.querySelector<HTMLElement>('[data-card="' + id + '"]')?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  // Pinning is responsive and does not change the saved order. Swap only
  // movable neighbours, skipping the original slot of a pinned baseline.
  function movable() {
    const base = content.querySelector(".inv-baseline");
    return base && getComputedStyle(base).position==="sticky" ?
      plan.visible.filter(id=>id!==plan.baseline) : plan.visible;
  }
  function syncMoves() {
    if (!editable || tab!=="compare") return;
    const order = movable();
    for (const column of content.querySelectorAll<HTMLElement>("[data-card]")) {
      const index = order.indexOf(column.dataset.card!);
      column.querySelector<HTMLButtonElement>('[data-inv^="left-"]')!.disabled = index<=0;
      column.querySelector<HTMLButtonElement>('[data-inv^="right-"]')!.disabled = index<0 || index===order.length-1;
    }
  }
  if (typeof ResizeObserver!=="undefined") {
    const resize = new ResizeObserver(entries=>{
      for (const entry of entries) {
        if (entry.target === footer) {
          // The sticky footer can wrap when the viewport narrows or a draft message appears.
          content.style.setProperty("--inv-footer-height",footer.offsetHeight+"px");
        } else syncMoves();
      }
    });
    resize.observe(content);
    if (page) resize.observe(footer,{box:"border-box"});
    lifetime.signal.addEventListener("abort",()=>resize.disconnect(),{once:true});
  }

  function comparison() {
    const choices = row(...plan.scenarios.map(s => {
      const shown = plan.visible.includes(s.id);
      const choice = button("show-" + s.id, (shown ? "✓ " : "") + s.name, () => {
        if (toggleComparison(plan,s.id)) update();
      }, !editable || (shown ? plan.visible.length <= 2 : plan.visible.length >= 5));
      choice.setAttribute("aria-pressed", String(shown));
      return choice;
    }));
    const reason = el("textarea", { cls: "prood-input", val: plan.rationale, disabled: !editable,
      attrs: { "data-inv": "reason", maxlength: 4000, rows: 2 } });
    reason.oninput = () => { plan.rationale = reason.value; change(); };
    const results = snapshot && !dirty ? snapshot.results : compareInvestments(plan);
    const cards = comparisonTable({
      plan,results,i18n,money,month,editable,highlight:comparisonItem,
      rename:(scenario,index)=>{
        const name = input("scenario-"+scenario.id,scenario.name,value=>scenario.name=value);
        name.setAttribute("aria-label",t("inv.scenario")+" "+(index+1));
        name.onchange = ()=>{
          const choice = content.querySelector('[data-inv="show-'+scenario.id+'"]');
          if (choice) choice.textContent = "✓ "+scenario.name;
          name.closest("article")?.setAttribute("aria-label",scenario.name);
          if (scenario.id===plan.baseline) {
            for (const label of content.querySelectorAll(".inv-base-name")) label.textContent = scenario.name;
          }
        };
        return name;
      },
      pick:(scenario,id,included,fixed)=>check("pick-"+scenario.id+"-"+id,included,selected=>{
        scenario.selected = selected ? [...scenario.selected,id] : scenario.selected.filter(key=>key!==id);
      },fixed),
      commands:(s,index)=>{
        const isBase = s.id===plan.baseline, rec = s.id===plan.recommended;
        const move = (step:number)=>{
          const order = movable();
          const from = order.indexOf(s.id);
          const neighbour = order[from+step];
          if (from<0 || !neighbour) return;
          const target = plan.visible.indexOf(neighbour);
          plan.visible[index] = neighbour;
          plan.visible[target] = s.id;
          update();
          content.querySelector('[data-card="'+s.id+'"] .inv-commands')
            ?.scrollIntoView({block:"nearest",inline:"nearest"});
        };
        return el("div",{cls:"inv-stack"},
          row(button("base-"+s.id,t("inv.useBase"),()=>{plan.baseline=s.id;update();},isBase),
            button("rec-"+s.id,t(rec ? "inv.unpick" : "inv.pick"),()=>{plan.recommended=rec ? null : s.id;update();}),
            button("copy-"+s.id,t("inv.copy"),()=>add(s),plan.scenarios.length>=40)),
          row(button("left-"+s.id,t("inv.left"),()=>move(-1),index===0),
            button("right-"+s.id,t("inv.right"),()=>move(1),index===results.length-1),
            button("delete-"+s.id,t("inv.delete"),()=>{
              if (!window.confirm(t("inv.confirm"))) return;
              if (plan.visible.length===2) {
                const replacement = plan.scenarios.find(x=>!plan.visible.includes(x.id))!;
                toggleComparison(plan,replacement.id);
              }
              toggleComparison(plan,s.id);
              plan.scenarios = plan.scenarios.filter(x=>x!==s);
              update();
            },plan.scenarios.length<=2)));
      },
    });
    return el("div",{cls:"inv-stack inv-compare"},
      el("div",{cls:"inv-row inv-overview"},
        el("strong",{text:t("inv.period")+"　"+month(0)+" – "+month(2)}),
        button("open-budget",t("wf.limit")+"　"+money(plan.budget),()=>switchTab("settings")),
        el("div",{cls:"inv-row inv-version-info"})),
      editable && row(choices,hint(plan.visible.length+" / "+plan.scenarios.length),
        button("add",t("inv.add"),()=>add(),plan.scenarios.length>=40),hint(t("inv.select"))),
      !plan.items.length && row(hint(t("inv.empty")),button("start",t("inv.ledger")+" →",()=>switchTab("ledger"))),
      !plan.roles.length && !!plan.items.length && hint(t("inv.noRole")),
      el("small",{cls:"inv-pin-help",text:t("compare.pinHelp")}),cards,
      el("div",{cls:"inv-record"}),field(t("inv.reason"),reason),editable && hint(t("inv.help")));
  }
  void load(entry?.quarter ?? page?.route.quarter ?? quarter,entry?.revision ?? page?.route.version);
}
