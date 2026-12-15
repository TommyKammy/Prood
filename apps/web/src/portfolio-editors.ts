import type { PlanningResponse, PortfolioDto, PortfolioProjectRollupDto, ProjectDto } from "@prood/contracts";
import { PORTFOLIO_COLORS, type PortfolioColor, type ProjectId, type UserId } from "@prood/domain";
import { listWorkspaceMembers } from "./admin-api.js";
import { apiRequest, updateProject } from "./api.js";
import { el } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { worsened } from "./portfolio-review.js";
import { modal } from "./planning.js";
import { getPortfolioRollup, listPortfolios, listProjectMembers, updatePortfolio } from "./task-api.js";
import type { PersonalSync } from "./workspace/personal-sync.js";

type Row = PortfolioProjectRollupDto;
export type Personal = Pick<PersonalSync, "read" | "write">;
const field = (text: string, node: HTMLElement) => el("label", { cls: "prood-plan-field" }, text, node);
const option = (val: string, text: string) => el("option", { val, text });
const action = (text: string) => el("button", { type: "submit", cls: "prood-btn-primary", text });
const select = (name: string) => el("select", { cls: "prood-select", attrs: { "data-pf-input": name } });

function editor(title: string, i18n: I18nInstance, changed: () => void) {
  const ui = modal(title, i18n);
  const { status, body, dialog, busy } = ui;
  function fail(code?: number) {
    busy(false);
    if (code === 403 || code === 404) body.replaceChildren();
    status.textContent = i18n.t(code === 409 ? "planning.conflict" : code === 403 || code === 404 ? "error.forbidden" : "planning.failed");
  }
  function bind(form: HTMLFormElement, save: () => Promise<{ok: boolean; status?: number}>) {
    form.onsubmit = async e => {
      e.preventDefault();
      if (body.inert) return;
      busy(true);
      const result = await save();
      if (!dialog.open) return;
      if (!result.ok) return fail(result.status);
      dialog.close();
      changed();
    };
    body.append(form);
  }
  return { ...ui, fail, bind };
}

export async function recover(p:PortfolioDto,i18n:I18nInstance,changed:()=>void) {
  const {t} = i18n;
  const ui = editor(t("wf.recovery")+" · "+p.name,i18n,changed);
  const url = "/api/v1/workspaces/"+p.workspaceId+"/portfolios/"+p.id+"/investment-recovery";
  ui.status.textContent = t("auth.loading");
  const result = await apiRequest<import("@prood/contracts").InvestmentRecoveryResponse>(url);
  if (!ui.dialog.open) return;
  if (!result.ok) return ui.fail(result.status);
  ui.status.textContent = t(result.data.pending.length ? "wf.recoveryHelp" : "wf.noRecovery");
  for (const item of result.data.pending) {
    const button = action(t("wf.withdraw"));
    button.onclick = ev => {
      if (!window.confirm(item.quarter+"\n"+t("wf.recoveryHelp"))) ev.preventDefault();
    };
    ui.bind(el("form",{cls:"inv-row"},item.quarter,button),async () => {
      const res = await apiRequest(url,"PUT",{...item,action:"withdraw"});
      if (res.ok) window.dispatchEvent(new Event("prood:investment-change"));
      return res;
    });
  }
}

export async function editPortfolio(p: PortfolioDto, i18n: I18nInstance, changed: () => void) {
  const { t } = i18n;
  const { bind, dialog, status } = editor(t("pf.edit"), i18n, changed);
  status.textContent = t("auth.loading");
  const members = await listWorkspaceMembers(p.workspaceId);
  if (!dialog.open) return;
  status.textContent = "";
  const owner = select("owner");
  owner.append(option("", t("portfolios.health.unset")));
  if (members.ok) {
    for (const m of members.data.members) {
      if (!m.disabledAt) owner.append(option(m.userId, m.displayName));
    }
  }
  if (p.ownerUserId && !Array.from(owner.options).some(o => o.value === p.ownerUserId)) {
    owner.append(option(p.ownerUserId, p.ownerDisplayName ?? "—"));
  }
  owner.value = p.ownerUserId ?? "";
  owner.disabled = !members.ok;
  const name = el("input", { cls: "prood-input", required: true, val: p.name, attrs: { maxlength: 100, "data-pf-input": "name" } });
  const description = el("textarea", { cls: "prood-input", val: p.description, attrs: { maxlength: 500 } });
  const color = select("color");
  for (const value of PORTFOLIO_COLORS) color.append(option(value, value));
  color.value = p.color;
  bind(el("form", {}, field(t("portfolios.nameLabel"), name), field(t("portfolios.descriptionLabel"), description),
    field(t("portfolios.colorLabel"), color), field(t("pf.owner"), owner), action(t("pf.save"))),
    () => updatePortfolio(p.workspaceId, p.id, { expectedVersion: p.version, name: name.value.trim(),
      description: description.value.trim(), color: color.value as PortfolioColor,
      ...(owner.value !== (p.ownerUserId ?? "") && { ownerUserId: (owner.value || null) as UserId | null }) }));
  name.focus();
}

export async function membership(project: ProjectDto, i18n: I18nInstance) {
  const { t } = i18n;
  const { bind, dialog, status, fail } = editor(t("pf.membership") + " · " + project.name, i18n,
    () => window.dispatchEvent(new Event("prood:portfolios-refresh")));
  status.textContent = t("auth.loading");
  const res = await listPortfolios(project.workspaceId);
  if (!dialog.open) return;
  if (!res.ok) return fail(res.status);
  status.textContent = res.data.portfolios.length ? "" : t("portfolios.empty");
  if (!res.data.portfolios.length) return;
  const form = el("form");
  const controls = res.data.portfolios.map(p => {
    const check = el("input", { type: "checkbox", checked: p.projectIds.includes(project.id), attrs: { "data-pf-link": p.id } });
    form.append(el("label", { cls: "pf-check" }, check, p.name));
    return { p, check };
  });
  form.append(action(t("pf.save")));
  bind(form, async () => {
    const changes = controls.flatMap(({p,check}) => {
      if (p.projectIds.includes(project.id) === check.checked) return [];
      const projectIds = check.checked ? [...p.projectIds, project.id] : p.projectIds.filter(id => id !== project.id);
      return [{portfolioId:p.id,projectIds,expectedVersion:p.version}];
    });
    if (!changes.length) return {ok:true};
    return apiRequest("/api/v1/workspaces/"+project.workspaceId+"/portfolio-memberships","PUT",{changes});
  });
}

const readPlan = (id: ProjectId) => apiRequest<PlanningResponse>("/api/v1/projects/" + id + "/planning");
export async function profile(row: Row, i18n: I18nInstance, changed: () => void) {
  const { t } = i18n;
  const ui = editor(row.name, i18n, changed);
  ui.status.textContent = t("auth.loading");
  const [plan, members] = await Promise.all([readPlan(row.projectId), listProjectMembers(row.projectId)]);
  if (!ui.dialog.open) return;
  if (!plan.ok || !members.ok || !plan.data.editor) return ui.fail(403);
  ui.status.textContent = "";
  const current = plan.data.editor;
  const lead = select("lead");
  lead.append(option("", t("portfolios.health.unset")));
  for (const m of members.data.members) if (m.assignable) lead.append(option(m.userId, m.displayName));
  const priority = select("priority");
  priority.append(option("", t("portfolios.health.unset")));
  for (const value of ["high", "normal", "low"] as const) priority.append(option(value, t(`pf.${value}`)));
  lead.value = current.profile?.leadId ?? "";
  priority.value = current.profile?.priority ?? "";
  ui.bind(el("form", {}, field(t("pf.lead"), lead), field(t("pf.priority"), priority), action(t("pf.save"))),
    () => apiRequest("/api/v1/projects/" + row.projectId + "/planning", "PUT", {
      action: "profile", revision: current.reportRevision, leadId: lead.value || null, priority: priority.value || null,
    }));
}

export function applyHealth(row: Row, i18n: I18nInstance, changed: () => void) {
  const { t } = i18n;
  const health = row.reportHealth;
  const version = row.projectVersion;
  if (!health || version == null) return;
  const ui = editor(row.name, i18n, changed);
  ui.bind(el("form", {}, el("p", { text: t("pf.applyHint") }),
    el("strong", { text: (row.projectStatus ? t(`project.status.${row.projectStatus}`) : t("portfolios.health.unset")) +
      " → " + t(`project.status.${health}`) }), action(t("pf.apply"))), async () => {
    const result = await readPlan(row.projectId);
    if (!result.ok) return result;
    if (!result.data.editor || result.data.published[0]?.health !== health) return { ok: false, status: 409 };
    return updateProject(row.projectId, { expectedVersion: version, projectStatus: health });
  });
}

interface Draft {
  id: string;
  projects: ProjectId[];
  changes: string;
  concerns: string;
  decisions: string;
}

export async function digest(p: PortfolioDto, i18n: I18nInstance, personal: Personal, user:UserId) {
  const { t } = i18n;
  const ui = editor(t("pf.digest") + " · " + p.name, i18n, () => {});
  ui.status.textContent = t("auth.loading");
  const result = await getPortfolioRollup(p.workspaceId, p.id, { digest: true });
  if (!ui.dialog.open) return;
  if (!result.ok) return ui.fail(result.status);
  ui.status.textContent = "";
  const drafts = () => personal.read("pf-drafts") as Draft[];
  const draft = drafts().find(d => d.id === p.id);
  const reports = result.data.projects.filter(row => row.summary);
  const checks = reports.map(row => el("input", { type: "checkbox", checked: !!draft?.projects.includes(row.projectId),
    attrs: { "data-pf-include": row.projectId } }));
  const selected = () => reports.filter((_, i) => checks[i]!.checked);
  const keys = ["changes", "concerns", "decisions"] as const;
  const areas = keys.map(key => el("textarea", { cls: "prood-input", val: draft?.[key] ?? "",
    attrs: { rows: 2, maxlength: 4000, "data-pf-note": key } }));
  const sources = keys.map(() => el("div", { cls: "pf-sources" }));
  function trend(row: Row) {
    if (!row.reportHealth) return "";
    const current = t(`project.status.${row.reportHealth}`);
    if (!row.previousHealth) return t("pf.initial") + " · " + current;
    const previous = t(`project.status.${row.previousHealth}`);
    return previous + " → " + current + (worsened(row) ? " · " + t("pf.worse") : "");
  }
  function preview() {
    keys.forEach((key, i) => {
      const source = key === "changes" ? "progress" : key === "decisions" ? "next" : key;
      sources[i]!.replaceChildren(...selected().filter(r => r.summary?.[source]).map(r =>
        el("p", {}, el("strong", { text: r.name + " · " }), r.summary![source])));
    });
  }
  checks.forEach(check => check.onchange = preview);
  preview();
  const save = action(t("planning.draft"));
  if (!p.archivedAt) ui.body.append(el("button",{type:"button",cls:"prood-btn-secondary",
    attrs:{"data-pf-briefings":true},text:t("wf.briefings"),on:{click:()=>void import("./portfolio-briefings.js").then(m=>{
      if (ui.dialog.open) void m.briefings(p,user,i18n,selected().map(r=>r.projectId),areas.map(a=>a.value));
    })}}));
  const form = el("form", {}, el("small", { text: t("pf.digestHelp") }),
    !checks.length && el("p", { text: t("pf.noReports") }),
    ...reports.map((r,i) => el("label", { cls: "pf-check" }, checks[i], r.name + " · " + r.reportDate + " · " + trend(r))),
    ...keys.map((key, i) => el("section", {}, el("strong", { text: t(`pf.${key}`) }), sources[i],
      field(t("pf.note"), areas[i]!))), save);
  ui.bind(form, async () => {
    if (JSON.stringify(draft) !== JSON.stringify(drafts().find(d => d.id === p.id))) return { ok: false, status: 409 };
    // Keep only the editor's own notes and IDs. Resolve all report text again on every open.
    const next: Draft = { id: p.id, projects: selected().map(r => r.projectId),
      changes: areas[0]!.value, concerns: areas[1]!.value, decisions: areas[2]!.value };
    return { ok: personal.write("pf-drafts", [...drafts().filter(d => d.id !== p.id), next]) };
  });
}
