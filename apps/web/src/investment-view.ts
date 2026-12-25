import type { InvestmentResponse, InvestmentSnapshot, PortfolioDto, ProjectDto, WorkspaceMemberDto } from "@prood/contracts";
import {
  carryInvestment, investmentBudget, compareInvestments, emptyMonths, newInvestmentPlan, toggleComparison,
  type InvestmentItem, type InvestmentMonths, type InvestmentPlan, type InvestmentScenario,
  type ProjectId, type UserId,
} from "@prood/domain";
import { currentQuarter, sections as tabs, type PortfolioSurface, type PlanRoute } from "./portfolio-route.js";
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
  onDelivery?: (project:ProjectId,create:boolean)=>void, page?:PortfolioSurface<PlanRoute>) {
  let focusItem = entry?.itemId;
  let comparisonItem = page?.route.item;
  const { t } = i18n;
  const ja = i18n.getLocale() === "ja";
  let quarter = currentQuarter();
  let plan: InvestmentPlan;
  let members: WorkspaceMemberDto[] = [];
  let snapshot: InvestmentSnapshot | null = null;
  let previous: InvestmentItem[] | undefined;
  let latest = 0;
  let tab: Tab = "compare";
  let editable = false;
  let dirty = false;
  let saving = false;
  let seq = 0;
  let grantSeq = 0;
  let loading = false;
  let pinnedVersion: number | undefined;
  const title = t("inv.title") + " · " + p.name + (p.archivedAt ? " · " + t("wf.archived") : "");
  const heading = el("header", { cls: "inv-header" });
  const content = el("div", { cls: "inv-content" });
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
  const change = () => { dirty = true; status.textContent = t("inv.dirty"); };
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

  function header(loaded: boolean) {
    const prev = button("prev", "‹", () => navigate(shift(quarter,-1)), saving || quarter === "1900-Q1");
    const next = button("next", "›", () => navigate(shift(quarter,1)), saving || quarter === "2199-Q4");
    prev.setAttribute("aria-label", t("inv.prev"));
    next.setAttribute("aria-label", t("inv.next"));
    const period = row(prev, el("strong", { text: quarter }), next);
    period.setAttribute("aria-label", t("inv.period"));
    const actions = row(period);
    if (loaded && latest) {
      const versions = Array.from({length: latest}, (_,i) => [String(latest-i),
        "v" + (latest-i) + (i === 0 ? " · " + t("inv.latest") : "")]);
      const history = select("history", String(snapshot!.revision), versions, val => {
        history.value = String(snapshot!.revision);
        navigate(quarter, Number(val) === latest ? undefined : Number(val));
      });
      history.setAttribute("aria-label", t("inv.history"));
      actions.append(row(hint(t("inv.history")), history));
      if (page && pinnedVersion===latest && !editable) {
        actions.append(button("latest",t("inv.latest"),()=>navigate(quarter),saving));
      }
    }
    actions.append(close);
    heading.replaceChildren(el("h2", { text: page ? t("inv.title") : title }), actions);
  }

  // Recheck grants on membership changes and on return to the tab.
  async function revalidate() {
    const current = snapshot;
    if (!active() || saving) return;
    // Invalidate a response that was authorized before this refresh.
    if (loading) return load(quarter,pinnedVersion,tab);
    if (!current) return;
    const request = ++grantSeq;
    void workflow?.refresh();
    const response = await apiRequest<InvestmentResponse>(endpoint(quarter) +
      (pinnedVersion ? "?revision=" + pinnedVersion : ""));
    if (!active() || request!==grantSeq || current !== snapshot || saving) return;
    if (!response.ok) {
      if ([401,403,404].includes(response.status)) denied();
    } else if (editable && !response.data.editable) {
      useResponse(response.data);
    } else if (pinnedVersion && response.data.latest !== latest) {
      // A pinned version can be the latest on first load. Only refresh the selector.
      latest = response.data.latest;
      header(true);
    } else if (!pinnedVersion && !dirty && !workflow?.changed() && response.data.latest > latest) {
      useResponse(response.data);
    }
  }
  window.addEventListener("prood:portfolios-refresh", revalidate, { signal: lifetime.signal });
  window.addEventListener("focus", revalidate, { signal: lifetime.signal });
  window.addEventListener("beforeunload", e => {
    if ((dirty || workflow?.changed()) && active()) e.preventDefault();
  }, { signal: lifetime.signal });

  function navigate(q: string, version?: number) {
    if (!saving && discard()) void load(q, version);
  }

  function denied() {
    loading = dirty = editable = false;
    previous = undefined;
    snapshot = null;
    workflow = undefined;
    plan = newInvestmentPlan(user, uid);
    header(false);
    content.replaceChildren(el("p", { text: t("inv.disabled") }), button("reload", t("inv.reload"), () => void load(quarter,pinnedVersion,tab)));
    footer.replaceChildren();
  }
  function syncRoute() {
    page?.update({view:"investment",quarter,section:tab,version:pinnedVersion,item:comparisonItem});
  }
  async function load(q: string, version?: number, initial?:Tab) {
    const request = ++seq;
    loading = true;
    dirty = editable = false;
    if (!initial) comparisonItem = undefined;
    quarter = q;
    previous = undefined;
    snapshot = null;
    workflow = undefined;
    tab = entry ? "workflow" : initial ?? "compare";
    pinnedVersion = version;
    if (!initial) syncRoute();
    entry = undefined;
    header(false);
    content.replaceChildren(el("p", { text: t("auth.loading") }));
    footer.replaceChildren();
    const res = await apiRequest<InvestmentResponse>(endpoint(q) + (version ? "?revision=" + version : ""));
    if (!active() || request !== seq) return;
    if (!res.ok) return denied();
    if (!members.length || res.data.editable) {
      const people = await listWorkspaceMembers(p.workspaceId);
      if (!active() || request !== seq) return;
      if (people.ok) members = people.data.members.filter(m => !m.disabledAt && m.role !== "viewer");
    }
    useResponse(res.data);
    content.scrollTop = 0;
    if (comparisonItem && tab==="compare") {
      const match = content.querySelector<HTMLElement>("[data-comparison-item]");
      if (match) {
        match.focus({preventScroll:true});
        match.scrollIntoView({block:"center",inline:"nearest"});
      } else status.textContent = t("outlook.unavailable");
    }
  }
  function useResponse(data: InvestmentResponse) {
    loading = false;
    latest = data.latest;
    snapshot = data.snapshot;
    plan = snapshot?.plan ?? newInvestmentPlan(user, uid);
    editable = data.editable;
    dirty = false;
    status.textContent = "";
    render();
  }

  async function save() {
    if (!editable || saving) return;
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
    saving = true;
    header(true);
    content.inert = footer.inert = true;
    status.textContent = t("auth.loading");
    const result = await apiRequest<InvestmentResponse>(endpoint(quarter), "PUT", { revision: latest, plan });
    saving = false;
    if (!active()) return;
    content.inert = footer.inert = false;
    if (result.ok) {
      useResponse(result.data);
      status.textContent = t("inv.saved");
    } else if (result.status === 403 || result.status === 404 || result.status === 401) {
      denied();
    } else {
      header(true);
      status.textContent = t(result.status === 409 ? "planning.conflict" :
        result.status === 400 ? "inv.invalid" : "planning.failed");
      if (result.status === 409) status.append(button("reload", t("inv.reload"), () => navigate(quarter)));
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
    tab = next;
    syncRoute();
    render();
    content.scrollTop = 0;
  }
  function render() {
    const focus = (document.activeElement as HTMLElement | null)?.dataset.inv;
    const x = content.querySelector(".inv-cards")?.scrollLeft ?? 0;
    const y = content.scrollTop;
    header(true);
    const nav = row(...tabs.map(key => {
      const control = button(key, t(`inv.${key}`), () => switchTab(key));
      control.setAttribute("aria-pressed", String(key === tab));
      return control;
    }));
    nav.classList.add("inv-nav");
    const info = snapshot ? "v" + snapshot.revision + " · " + snapshot.authorName + " · " +
      new Date(snapshot.savedAt).toLocaleString(ja ? "ja-JP" : "en-US") : t("inv.new");
    workflow = tab === "workflow" && snapshot && !dirty ?
      workflowPanel(endpoint(quarter) + "/workflow",snapshot,user,members,i18n,money,month,uid,
        version=>navigate(quarter,version === latest ? undefined : version), locked=>{
          saving = content.inert = footer.inert = locked;
          header(true);
        },status,focusItem,onDelivery && ((id,create)=>{
          if (!saving && discard()) {
            dismiss();
            onDelivery(id,create);
          }
        })) : undefined;
    focusItem = undefined;
    content.replaceChildren(nav, tab === "workflow" ? workflow?.root ?? hint(t("wf.first")) : tab === "compare" ? comparison() : tab === "ledger" ? ledger() :
      tab === "resources" ? resources() : settings());
    footer.replaceChildren(el("div", {}, hint(info), status), workflow ? "" : editable ?
      button("save", t("inv.save"), () => void save()) : tag(t("inv.readonly")));
    content.scrollTop = y;
    const grid = content.querySelector(".inv-cards");
    if (grid) grid.scrollLeft = x;
    if (focus) dialog.querySelector<HTMLElement>('[data-inv="' + focus + '"]')?.focus({ preventScroll: true });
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
    const base = plan.scenarios.find(s => s.id === plan.baseline)!;
    const cards = el("div", { cls: "inv-cards" });
    cards.style.setProperty("--count", String(results.length));
    results.forEach((result,index) => {
      const s = plan.scenarios.find(s => s.id === result.id)!;
      const isBase = s === base;
      const rec = s.id === plan.recommended;
      const budget = investmentBudget(plan,result.included);
      const limited = !!budget.excess || result.months.some(m => (m.balance ?? 0) < 0);
      const unknown = result.remaining === null || !plan.roles.length || !plan.items.length ||
        result.months.some(m => m.capacity === null || m.missing > 0);
      const move = (step: number) => {
        plan.visible.splice(index,1);
        plan.visible.splice(index+step,0,s.id);
        update();
      };
      const name = input("scenario-" + s.id,s.name,v => s.name = v);
      name.setAttribute("aria-label", t("inv.scenario") + " " + (index+1));
      name.onchange = () => {
        const choice = content.querySelector('[data-inv="show-' + s.id + '"]');
        if (choice) choice.textContent = "✓ " + s.name;
        if (isBase) for (const label of content.querySelectorAll(".inv-base-name")) label.textContent = s.name;
      };
      const remaining = result.remaining;
      const card = el("article", { cls: "inv-card" + (rec ? " inv-rec" : ""), attrs: { "data-card": s.id } },
        row(name, rec && tag(t("inv.rec"),"inv-blue"), isBase && tag(t("inv.base"))),
        row(limited && tag(t("inv.adjust"),"inv-red"), unknown && tag(t("inv.unknown"),"inv-amber"),
          !limited && !unknown && tag(t("inv.ready"),"inv-green")),
        ...plan.items.map(item => el("label", { cls: "inv-check",attrs:item.id===comparisonItem ?
          {"data-comparison-item":item.id,tabindex:-1,"aria-label":t("outlook.selected")+" · "+item.name} : {} },
          check("pick-" + s.id + "-" + item.id,result.included.includes(item.id),selected => {
            s.selected = selected ? [...s.selected,item.id] : s.selected.filter(id => id !== item.id);
          },item.fixed),
          el("span", {}, el("strong", { text: item.name }), item.fixed && " · " + t("inv.fixed"),
            "　" + money(item.cost), item.benefit && hint(item.benefit)))),
        el("div", { cls: "inv-cost" }, hint(t("inv.total")), el("strong", { text: !plan.items.length ? "—" : result.cost === null ? t("wf.minimum") + " " + money(budget.known) : money(result.cost) }),
          !!budget.missing.length && hint(t("wf.missing") + " " + budget.missing.length + " · " + budget.missing.join(", ")),
          !plan.items.length ? hint(t("wf.missing")) : isBase ? hint(t("inv.base")) : el("small", {}, !ja && t("inv.vs") + " ", el("span", { cls: "inv-base-name", text: base.name }),
            ja && t("inv.vs"), " ", (result.delta ?? 0) > 0 && "+", money(result.delta)),
          !!plan.items.length && el("b", { cls: budget.excess ? "inv-red" : "",
            text: budget.excess ? t("inv.over") + " " + (budget.missing.length ? t("wf.minimum") + " " : "") + money(budget.excess) :
              plan.budget === null ? t("wf.unsetBudget") : remaining === null ? t("wf.estimatePending") : t("inv.balance") + " " + money(remaining) })),
        ...plan.roles.map((role,i) => el("div", {}, el("strong", { text: role.name }), " · " + t("inv.days"),
          el("div", { cls: "inv-months" }, ...result.months.slice(i*3,i*3+3).map(m => {
            const short = m.balance !== null && m.balance < 0;
            return el("div", { cls: short ? "inv-red" : m.missing || !m.balance ? "inv-amber" : "inv-green" },
              month(m.month), el("b", { text: m.demand + (m.missing ? "+?" : "") + " / " + (m.capacity ?? "—") }),
              short ? t("inv.short") + " " + Math.abs(m.balance!) : m.balance === null || m.missing ? "" :
                m.balance === 0 ? t("inv.zero") : t("inv.free") + " " + m.balance,
              (m.missing > 0 || m.capacity === null) && el("div", { text: t("inv.unknown") }));
          })))),
        ...(["include","skip"] as const).map(key => {
          const set = key === "include" ? result.included : result.deferred;
          return el("div", { cls: "inv-outcome" }, el("strong", { text: t(`inv.${key}`) }), !set.length && " —",
            ...plan.items.filter(i => set.includes(i.id)).map(i => hint(i.name + (i.benefit ? " · " + i.benefit : ""))));
        }),
        editable && row(button("base-" + s.id,t("inv.useBase"),() => { plan.baseline = s.id; update(); },isBase),
          button("rec-" + s.id,t(rec ? "inv.unpick" : "inv.pick"),() => { plan.recommended = rec ? null : s.id; update(); }),
          button("copy-" + s.id,t("inv.copy"),() => add(s),plan.scenarios.length >= 40)),
        editable && row(button("left-" + s.id,t("inv.left"),() => move(-1),index === 0),
          button("right-" + s.id,t("inv.right"),() => move(1),index === results.length-1),
          button("delete-" + s.id,t("inv.delete"),() => {
            if (!window.confirm(t("inv.confirm"))) return;
            if (plan.visible.length === 2) {
              const replacement = plan.scenarios.find(x => !plan.visible.includes(x.id))!;
              toggleComparison(plan,replacement.id);
            }
            toggleComparison(plan,s.id);
            plan.scenarios = plan.scenarios.filter(x => x !== s);
            update();
          }, plan.scenarios.length <= 2)));
      cards.append(card);
    });
    return el("div", { cls: "inv-stack" }, row(
      el("strong", { text: t("inv.period") + "　" + month(0) + " – " + month(2) }),
      button("open-budget",t("inv.budget") + "　" + money(plan.budget), () => switchTab("settings")),
      hint(t("inv.select"))), row(choices, hint(plan.visible.length + " / " + plan.scenarios.length),
        editable && button("add",t("inv.add"),() => add(),plan.scenarios.length >= 40)),
      !plan.items.length && row(hint(t("inv.empty")), button("start",t("inv.ledger") + " →", () => switchTab("ledger"))),
      !plan.roles.length && !!plan.items.length && hint(t("inv.noRole")), cards, field(t("inv.reason"),reason), hint(t("inv.help")));
  }
  void load(entry?.quarter ?? page?.route.quarter ?? quarter,entry?.revision ?? page?.route.version,page?.route.section);
}
