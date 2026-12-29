import type { ProjectDto } from "@prood/contracts";
import { openAppEditor, openOriginEditor } from "./business-app-editor.js";
import type { UserId, WorkspaceId } from "@prood/domain";
import { retryDeliveries, changeBusinessAppStatus, listBusinessApps, type ManagedApp } from "../admin-api.js";
import { el } from "../dom.js";
import type { I18nInstance } from "../i18n/messages.js";
import { settingsRow } from "./row.js";

export function renderBusinessApps(workspaceId: WorkspaceId, userId: UserId | undefined, i18n: I18nInstance, projects: readonly ProjectDto[] = []) {
  const { t } = i18n;
  const button = (text: string, click: () => void) => el("button", {
    cls: "prood-btn-secondary", attrs: { type: "button" }, text, on: { click },
  });
  const refresh = button(t("complete.refresh"), () => void load());
  const list = el("div", { cls: "prood-business-apps" });
  const notice = el("div", { attrs: { role: "status" } });
  const available = projects.filter(p => p.workspaceId === workspaceId && !p.deletedAt && !p.archivedAt);
  let allowLocal = false;
  const edit = (app?: ManagedApp) =>
    openAppEditor(root, workspaceId, userId, i18n, available, () => void load(), app, allowLocal);
  const add = button(t("apps.add"), () => edit());
  const root = el("div", {}, settingsRow(t("apps.title"), t("apps.help"), add, refresh), notice, list);

  async function load(change?: { app: ManagedApp; status: ManagedApp["status"] }) {
    add.disabled = refresh.disabled = true;
    list.replaceChildren();
    notice.textContent = t("admin.loading");
    const failed = change && !(await changeBusinessAppStatus(workspaceId, change.app, change.status)).ok;
    const result = await listBusinessApps(workspaceId);
    add.disabled = refresh.disabled = false;
    notice.textContent = failed ? t("apps.failed") : "";
    if (!result.ok) {
      list.textContent = t("apps.error");
      return;
    }
    allowLocal = result.data.allowHttpLocalhost === true;
    if (!result.data.apps.length) list.textContent = t("apps.empty");
    for (const app of result.data.apps) list.append(card(app));
  }

  function card(app: ManagedApp) {
    const active = app.status === "active";
    const detail = el("dl");
    function field(label: string, text: string) {
      detail.append(el("dt", { text: label }), el("dd", { text }));
    }
    field(t("apps.owner"), app.ownerId);
    field(t("apps.projects"), app.projectIds.map(id => available.find(p => p.id === id)?.name ?? id).join(", ") || t("apps.none"));
    field(t("apps.operations"), app.operations.join(", ") || t("apps.none"));
    field(t("apps.last"), app.lastUsedAt ? new Date(app.lastUsedAt).toLocaleString(i18n.getLocale()) : t("apps.unknown"));
    field(t("apps.count"), String(app.failures24h));
    const actions = el("div", { cls: "prood-business-actions" });
    const prompt = el("div");
    function ask(trigger: HTMLButtonElement, message: string, label: string, proceed: () => void) {
      const cancel = button(t("action.cancel"), () => {
        prompt.replaceChildren();
        trigger.focus();
      });
      prompt.replaceChildren(el("p", { text: message }), cancel, button(label, proceed));
      cancel.focus();
    }
    if (active && app.failedDeliveries) {
      field(t("apps.deliveryFailures"), String(app.failedDeliveries));
      const retry = button(t("apps.retry"), () => ask(retry, t("apps.retryHelp"), t("apps.retry"), async () => {
        prompt.replaceChildren();
        retry.disabled = true;
        const result = await retryDeliveries(workspaceId, app);
        await load();
        if (!result.ok) notice.textContent = t("apps.failed");
      }));
      actions.append(retry);
    }
    const toggle = button(t(active ? "apps.stop" : "apps.resume"), () =>
      ask(toggle, t(active ? "apps.stopHelp" : "apps.resumeHelp"), t("apps.confirm"), () =>
        void load({ app, status: active ? "suspended" : "active" })));
    actions.append(button(t("apps.edit"), () => edit(app)),
      button(t("apps.changeOrigin"), () => openOriginEditor(root, workspaceId, i18n, app, () => void load(), allowLocal)), toggle);
    if (!active) {
      const remove = button(t("apps.remove"), () =>
        ask(remove, t("apps.removeHelp"), t("apps.removeConfirm"), () => void load({ app, status: "deleted" })));
      actions.append(remove);
    }
    if (active && userId) {
      const rotate = button(t("apps.rotate"), () =>
        ask(rotate, t("apps.rotateHelp"), t("apps.cli"), () => {
          prompt.replaceChildren(el("p", { text: t("apps.path") }), el("code", {
            text: `prood admin business-app-secret ${workspaceId} ${app.id} ${app.version} --actor-id ${userId} --out /absolute/path/to/new-file`,
          }));
        }));
      actions.append(rotate);
    }
    return el("article", {},
      el("h3", { cls: "prood-view-subtitle", text: app.displayName + " · " + t(active ? "apps.active" : "apps.suspended") }),
      el("div", { cls: "prood-count", text: app.origin + " · " + app.id }), detail, actions, prompt);
  }
  void load();
  return root;
}
