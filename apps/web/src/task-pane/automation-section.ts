import { el } from "../dom.js";
import { formatPaneDateTime, type TaskPaneSectionHost } from "./types.js";

interface TaskAutomationEntry {
  event: string;
  task: string | null;
  rule: string | null;
  revision: number | null;
  at: string;
  reason: string | null;
  decision: "keep" | "undo" | null;
  diagnostic?: { category: string; safeNextAction: string };
}

/** Shows automation rule executions applied to the open task (UX-177). */
export class TaskPaneAutomationSection {
  private entries: TaskAutomationEntry[] = [];
  private loaded = false;
  private loading = false;
  private seq = 0;
  private expanded = false;

  constructor(private readonly host: TaskPaneSectionHost) {}

  async load(): Promise<void> {
    if (this.host.isDestroyed() || this.host.isDeleted()) return;
    const project = this.host.getProject();
    const taskId = this.host.opts.taskId;
    const mySeq = ++this.seq;
    this.loading = true;
    try {
      const res = await fetch(
        `/api/v1/projects/${encodeURIComponent(project.id)}/automation/_`,
        {
          method: "POST",
          credentials: "same-origin",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ op: "history", task: taskId }),
        },
      );
      if (this.host.isDestroyed() || mySeq !== this.seq) return;
      if (!res.ok) {
        this.loading = false;
        this.loaded = true;
        this.entries = [];
        this.render();
        return;
      }
      const data = (await res.json()) as { entries?: TaskAutomationEntry[] };
      this.entries = Array.isArray(data.entries)
        ? data.entries.filter((e) => e.rule !== null).slice(0, 12)
        : [];
      this.loaded = true;
      this.loading = false;
      this.render();
    } catch {
      if (this.host.isDestroyed() || mySeq !== this.seq) return;
      this.loading = false;
      this.loaded = true;
      this.entries = [];
      this.render();
    }
  }

  render(): void {
    const slot = this.host.element.querySelector("[data-task-pane-automation]");
    if (!slot) return;
    const existingDetails = slot.querySelector("details");
    if (existingDetails) {
      this.expanded = existingDetails.open;
    }
    const t = this.host.t;
    const project = this.host.getProject();
    const count = this.entries.length;
    const summaryText = count > 0
      ? t("taskPane.automation.summaryCount", { count })
      : t("taskPane.automation.summary");
    const details = el("details", {
      cls: "prood-task-automation",
      attrs: {
        "data-testid": "task-pane-automation",
        ...(this.expanded ? { open: true } : {}),
      },
    });
    details.addEventListener("toggle", () => {
      this.expanded = details.open;
    });
    details.append(el("summary", { text: summaryText }));

    const body = el("div", { cls: "prood-task-automation-body" });
    if (this.loading && !this.loaded) {
      body.append(el("p", { cls: "prood-muted", text: t("taskPane.automation.loading") }));
    } else if (count === 0) {
      body.append(el("p", { cls: "prood-muted", text: t("taskPane.automation.empty") }));
    } else {
      const list = el("ul", { cls: "prood-task-automation-list" });
      for (const entry of this.entries) {
        const badgeKind =
          entry.event === "automation.applied"
            ? "ok"
            : entry.event === "automation.denied"
              ? "danger"
              : "neutral";
        const item = el("li", { cls: "prood-task-automation-item" });
        const head = el("div", { cls: "prood-task-automation-head" });
        head.append(
          el("span", {
            cls: `prood-automation-badge prood-automation-badge-${badgeKind}`,
            text: entry.event.replace("automation.", ""),
          }),
          el("strong", {
            text: `${entry.rule ?? "—"}${entry.revision !== null ? ` r${entry.revision}` : ""}`,
          }),
          el("time", {
            cls: "prood-muted",
            attrs: { datetime: entry.at },
            text: formatPaneDateTime(this.host.opts.i18n, entry.at),
          }),
        );
        item.append(head);
        if (entry.reason || entry.decision) {
          const parts = [
            entry.reason ? entry.reason : "",
            entry.decision ? entry.decision : "",
          ].filter(Boolean);
          item.append(el("p", { cls: "prood-muted", text: parts.join(" · ") }));
        }
        list.append(item);
      }
      body.append(list);
    }

    const studioUrl = `/?workspace=${encodeURIComponent(project.workspaceId)}&project=${encodeURIComponent(project.id)}&view=automation`;
    body.append(
      el("a", {
        cls: "prood-task-automation-link",
        attrs: {
          href: studioUrl,
          "data-testid": "task-pane-automation-studio-link",
        },
        text: t("taskPane.automation.openStudio"),
      }),
    );

    details.append(body);
    slot.replaceChildren(details);
  }
}
