import { el } from "./dom.js";
import { changeTaskWorker, taskWorker, type WorkerDetail } from "./api.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
export function workerReason(t: I18nInstance["t"], reason: string) {
  return t(("worker." + reason) as MessageKey);
}
export function workerPanel(
  ws: string,
  id: string,
  i18n: I18nInstance,
  editable: () => boolean,
  prepare: () => Promise<boolean>,
  settled: () => void,
) {
  const { t } = i18n;
  const root = el("section", { cls: "prood-worker", attrs: { "data-worker-panel": true, hidden: true } });
  let seq = 0,
    busy = false;
  let draft = "",
    draftFor = "";
  const date = (value: string) => i18n.formatDate(value, { dateStyle: "medium", timeStyle: "short" });
  const line = (text: string) => el("div", { text });
  const notice = (text: string) => el("div", { cls: "prood-worker-notice", attrs: { role: "status" }, text });
  const link = (url: string) =>
    el("a", { text: url, attrs: { href: url, target: "_blank", rel: "noopener noreferrer" } });
  function button(text: string, action: string, click: () => void) {
    return el("button", {
      text,
      cls: ["assign", "answer"].includes(action)
        ? "prood-btn-primary"
        : action === "refresh"
          ? "prood-icon-btn"
          : "prood-btn-secondary",
      attrs: { "data-worker-action": action },
      on: { click },
    });
  }
  const refresh = () => button(t("worker.refresh"), "refresh", () => void load(true));
  async function load(focus = false) {
    if (busy) return;
    const n = ++seq;
    const res = await taskWorker(ws, id);
    if (n !== seq || !root.isConnected) return;
    const previous = root.querySelector("select")?.value;
    const focused = root.querySelector("textarea");
    const selection =
      focused && document.activeElement === focused
        ? ([focused.selectionStart, focused.selectionEnd] as const)
        : null;
    const previousDraft = draftFor;
    root.replaceChildren();
    if (!res.ok || !Array.isArray(res.data.items) || !Array.isArray(res.data.duties)) {
      root.hidden = !res.ok && res.status === 404;
      if (!root.hidden) root.append(notice(t("worker.error")), refresh());
      return;
    }
    render(res.data);
    const chooser = root.querySelector("select");
    if (chooser && previous && Array.from(chooser.options).some((option) => option.value === previous)) {
      chooser.value = previous;
      chooser.dispatchEvent(new Event("change"));
    }
    if (!focus && selection && draftFor === previousDraft) {
      const field = root.querySelector("textarea");
      field?.focus({ preventScroll: true });
      field?.setSelectionRange(...selection);
    }
    if (focus) {
      root.querySelector<HTMLElement>("[data-worker-action=refresh]")?.focus();
      document
        .querySelectorAll("[data-worker-filter]")
        .forEach((node) => node.dispatchEvent(new Event("worker-refresh")));
    }
  }
  function render(data: WorkerDetail) {
    let confirm = false;
    const { current: c, items, duties } = data;
    if (
      !data.canEdit ||
      !c ||
      (c.state !== "waiting" && c.state !== "review") ||
      draftFor !== c.assignmentId + ":" + c.claimId
    ) {
      draft = "";
      draftFor = "";
    }
    root.hidden = !c && !items.length && !duties.length && !data.needsPerson;
    if (root.hidden) return;
    const row = el("div", { cls: "prood-worker-row" }, el("strong", { text: t("worker.title") }));
    const update = refresh();
    update.textContent = "↻";
    update.setAttribute("aria-label", t("worker.refresh"));
    update.title = t("worker.refresh");
    row.append(update);
    root.append(row);
    const error = el("div", { attrs: { role: "alert" } });
    const controls = el("div", { cls: "prood-worker-row" });
    if (c) {
      row.insertBefore(el("span", { cls: "prood-badge", text: t(("worker." + c.state) as MessageKey) }), update);
      root.append(line(c.worker + " · " + c.duty));
      if (c.expiresAt) root.append(line(t("worker.lease") + " · " + date(c.expiresAt)));
      if (c.reviewAt) root.append(line(t("worker.reviewAt") + " · " + date(c.reviewAt)));
      if (c.state === "waiting" && c.reason) root.append(line(workerReason(t, c.reason)));
      if (c.attention) root.append(notice(workerReason(t, c.attention)));
      if (c.releaseNote) root.append(line(c.releaseNote));
      if (c.revisionReason) root.append(line(t("worker.reason") + " · " + c.revisionReason));
      if (c.answer) root.append(line(t("worker.answerText") + " · " + c.answer));
    }
    for (const item of items) {
      const open = c?.assignmentId === item.assignmentId;
      const details = el(
        "details",
        { attrs: { open, "data-worker-result": true } },
        el("summary", {
          text:
            (item.returnReason ? t("worker.sentBackResult") : open ? t("worker.result") : t("worker.history")) +
            " · " +
            date(item.submittedAt) +
            " · " +
            t("worker.base") +
            " " +
            item.baseVersion,
        }),
      );
      if (item.changed) details.append(notice(t("worker.stale")));
      details.append(el("p", { text: item.summary }));
      for (const url of item.links) details.append(link(url));
      for (const a of item.artifacts) {
        details.append(
          link(a.url),
          line(t("worker.version") + " " + a.version),
          el("code", { text: "SHA-256 " + a.sha256 }),
        );
        const v = a.acceptance;
        if (v)
          details.append(
            line(t("worker.reported") + " · " + date(v.acceptedAt) + " · " + v.version),
            v.versionMatches ? line(t("worker.match")) : notice(t("worker.mismatch")),
          );
      }
      if (item.returnReason) details.append(line(t("worker.reason") + " · " + item.returnReason));
      root.append(details);
    }
    root.append(controls, error);
    if (!editable() || !data.canEdit) return;
    async function act(action: string, extra: object = {}) {
      if (busy || !editable()) return;
      busy = true;
      seq++;
      root.setAttribute("aria-busy", "true");
      for (const b of root.querySelectorAll("button,select,textarea")) b.setAttribute("disabled", "");
      try {
        if (!(await prepare()) || !root.isConnected || !editable()) {
          error.textContent = t("worker.failed");
          return;
        }
        const res = await changeTaskWorker(ws, id, {
          action,
          ...(c && action !== "assign" ? { assignmentId: c.assignmentId } : {}),
          ...extra,
        });
        if (!res.ok) {
          error.textContent = t("worker.failed");
          return;
        }
        draft = "";
        confirm = false;
        if (!root.isConnected)
          document
            .querySelectorAll("[data-worker-filter]")
            .forEach((node) => node.dispatchEvent(new Event("worker-refresh")));
      } finally {
        busy = false;
        settled();
        root.removeAttribute("aria-busy");
        for (const b of root.querySelectorAll("button,select,textarea")) b.removeAttribute("disabled");
      }
      await load(true);
    }
    if (data.needsPerson) controls.append(line(t("worker.needsPerson")));
    if (!c || c.state === "returned") {
      if (!duties.length) return;
      const select = el(
        "select",
        { cls: "prood-select", attrs: { "aria-label": t("worker.choose") } },
        el("option", { val: "", text: t("worker.choose") }),
        ...duties.map((d) => el("option", { val: d.id, text: d.worker + " · " + d.name })),
      );
      const assign = button(t("worker.assign"), "assign", () => {
        if (select.value) void act("assign", { dutyId: select.value, expectedVersion: data.taskVersion });
      });
      assign.disabled = true;
      select.onchange = () => {
        assign.disabled = !select.value;
      };
      controls.append(select, assign);
      return;
    }
    if (c.state === "waiting" || c.state === "review") {
      const wait = c.state === "waiting";
      const key = c.assignmentId + ":" + c.claimId;
      if (draftFor !== key) {
        draftFor = key;
        draft = "";
      }
      const label = t(wait ? "worker.answerText" : "worker.reason");
      const field = el("textarea", {
        cls: "prood-input",
        placeholder: label,
        val: draft,
        attrs: { "aria-label": label, rows: 2, maxlength: 2000 },
      });
      field.oninput = () => {
        draft = field.value;
      };
      if (!wait && c.attention) controls.append(notice(t("worker.fallback")));
      controls.append(
        field,
        button(t(wait ? "worker.answer" : "worker.sendBack"), wait ? "answer" : "sendBack", () => {
          if (!field.value.trim()) {
            field.focus();
            error.textContent = label;
            return;
          }
          void (wait
            ? act("answer", { claimId: c.claimId, answer: field.value })
            : act("sendBack", { reason: field.value }));
        }),
      );
    }
    const take = button(t("worker.takeBack"), "takeBack", () => {
      if (!confirm) {
        confirm = true;
        take.textContent = t("worker.confirm");
        return;
      }
      void act("takeBack");
    });
    controls.append(take);
  }
  return { root, load, hasUnsavedChanges: () => !!draft.trim(), hasPendingMutation: () => busy };
}
