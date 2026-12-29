import type { ProjectDto } from "@prood/contracts";
import { BUSINESS_APP_OPERATIONS, parseBusinessAppOrigin, type UserId, type WorkspaceId } from "@prood/domain";
import { changeBusinessAppOrigin, listWorkspaceMembers, registerBusinessApp, updateBusinessAppGrants, type ManagedApp } from "../admin-api.js";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";

export function openOriginEditor(root: HTMLElement, workspaceId: WorkspaceId, { t }: I18nInstance,
  app: ManagedApp, reload: () => void, allowLocal: boolean) {
  const title = t("apps.changeOrigin") + " · " + app.displayName;
  const origin = el("input", { cls: "prood-input", type: "url", required: true, placeholder: "https://example.com" });
  const notice = el("div", { attrs: { role: "alert" } });
  const submit = el("button", { cls: "prood-btn-primary", type: "submit", text: t("apps.updateLinks") });
  const cancel = el("button", { cls: "prood-btn-secondary", text: t("action.cancel") });
  const form = el("form", {}, el("h2", { cls: "prood-view-subtitle", text: title }),
    el("p", { text: t("apps.originHelp") }), el("code", { text: app.origin }),
    el("label", {}, t(allowLocal ? "apps.localOrigin" : "apps.newOrigin"), origin), notice,
    el("div", { cls: "prood-business-actions" }, cancel, submit));
  const dialog = el("dialog", { cls: "prood-app-editor", attrs: { "aria-label": title } }, form);
  cancel.addEventListener("click", () => dialog.close());
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("cancel", event => { if (form.inert) event.preventDefault(); });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (form.inert || submit.disabled) return;
    const next = parseBusinessAppOrigin(origin.value.trim(),
      allowLocal ? { nodeEnv: "development", allowHttpLocalhost: true } : undefined);
    if (!next || next === app.origin) {
      notice.textContent = t(allowLocal ? "apps.invalidLocalOrigin" : "apps.invalidOrigin");
      return;
    }
    form.inert = true;
    const result = await changeBusinessAppOrigin(workspaceId, app, next);
    form.inert = false;
    if (result.ok) {
      dialog.close();
      reload();
      return;
    }
    submit.disabled = result.status !== 400;
    notice.textContent = t(result.status === 409 ? "apps.conflict" : result.status === 400 ? "apps.originError" : "apps.saveError");
  });
  root.append(dialog);
  dialog.showModal();
}

export function openAppEditor(root: HTMLElement, workspaceId: WorkspaceId, userId: UserId | undefined,
  { t }: I18nInstance, projects: readonly ProjectDto[], reload: () => void, app?: ManagedApp, allowLocal = false) {
  const title = app ? t("apps.edit") + " · " + app.displayName : t("apps.add");
  const form = el("form", {}, el("h2", { cls: "prood-view-subtitle", text: title }));
  const dialog = el("dialog", { cls: "prood-app-editor", attrs: { "aria-label": title } }, form);
  const name = el("input", { cls: "prood-input", required: true, attrs: { pattern: ".*\\S.*" } });
  const origin = el("input", { cls: "prood-input", type: "url", required: true, placeholder: "https://example.com" });
  const owner = el("select", { cls: "prood-select", required: true });
  if (!app) form.append(el("label", {}, t("apps.name"), name), el("label", {}, t(allowLocal ? "apps.localOrigin" : "apps.origin"), origin),
    el("label", {}, t("apps.member"), owner));
  form.append(el("p", { text: t("apps.guide") }));

  function choices<T extends string>(legend: string, options: Map<T, string>, selected: readonly T[]) {
    const group = el("fieldset", {}, el("legend", { text: legend }));
    // Keep existing grants visible even if the current project list no longer includes them.
    for (const id of selected) if (!options.has(id)) options.set(id, id);
    const boxes = Array.from(options, ([id, label]) => {
      const box = el("input", { type: "checkbox", checked: selected.includes(id), val: id });
      group.append(el("label", {}, box, label));
      return { id, box };
    });
    if (!boxes.length) group.append(t("apps.none"));
    form.append(group);
    return () => boxes.filter(item => item.box.checked).map(item => item.id);
  }
  const projectIds = choices(t("apps.projects"), new Map(projects.filter(p => p.myRole === "admin")
    .map(p => [p.id, p.name + " · " + p.id])), app?.projectIds ?? []);
  const labels = { "task.create": t("apps.createTask"), "task.read": t("apps.readTask"), "task.source-state": t("apps.source"), "task.notify": t("apps.notify") };
  const operations = choices(t("apps.operations"), new Map(BUSINESS_APP_OPERATIONS.map(op => [op, labels[op] + " · " + op])),
    app?.operations ?? []);
  const read = form.querySelector<HTMLInputElement>('input[value="task.read"]')!;
  const notify = form.querySelector<HTMLInputElement>('input[value="task.notify"]')!;
  const syncNotify = () => {
    notify.disabled = !read.checked || !(app?.origin ?? origin.value.trim()).startsWith("https://");
    if (notify.disabled) notify.checked = false;
  };
  read.addEventListener("change", syncNotify);
  origin.addEventListener("input", syncNotify);
  syncNotify();
  const notice = el("div", { attrs: { role: "alert" } });
  const cancel = el("button", { cls: "prood-btn-secondary", text: t("action.cancel"), on: { click: () => dialog.close() } });
  const submit = el("button", { cls: "prood-btn-primary", type: "submit", text: t(app ? "apps.apply" : "apps.add"), disabled: !app });
  form.append(notice, el("div", { cls: "prood-business-actions" }, cancel, submit));
  dialog.addEventListener("close", () => dialog.remove());
  dialog.addEventListener("cancel", event => { if (form.inert) event.preventDefault(); });
  form.addEventListener("submit", async event => {
    event.preventDefault();
    if (form.inert || submit.disabled) return;
    const grants = { projectIds: projectIds(), operations: operations() };
    form.inert = true;
    const result = app ? await updateBusinessAppGrants(workspaceId, app, grants)
      : await registerBusinessApp(workspaceId, { ...grants, displayName: name.value.trim(),
        origin: origin.value.trim(), ownerId: owner.value as UserId });
    form.inert = false;
    if (result.ok) {
      dialog.close();
      reload();
      return;
    }
    submit.disabled = result.status !== 400;
    notice.textContent = t(result.status === 409 ? "apps.conflict" : result.status === 400 ? "apps.invalid" : "apps.saveError");
  });
  root.append(dialog);
  dialog.showModal();
  if (!app) void listWorkspaceMembers(workspaceId).then(result => {
    if (result.ok) for (const member of result.data.members) {
      if (!member.disabledAt) owner.append(new Option(member.displayName + " · " + member.email,
        member.userId, false, member.userId === userId));
    }
    if (owner.options.length) submit.disabled = false;
    else notice.textContent = t("apps.membersError");
  });
}
