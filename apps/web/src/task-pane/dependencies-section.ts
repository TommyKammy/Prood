import type { TaskDependencyDto, TaskDependencyType } from "@prood/contracts";
import type { TaskDependencyId, TaskPublicId } from "@prood/domain";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import {
  createTaskDependency,
  deleteTaskDependency,
  listTaskDependencies,
} from "../task-api.js";
import type { TaskPaneSectionHost } from "./types.js";

/** Manages task blocker / blocking dependency lists and add/remove actions. */
export class TaskPaneDependenciesSection {
  private depBlockers: TaskDependencyDto[] = [];
  private depBlocking: TaskDependencyDto[] = [];
  private depsLoaded = false;
  private depsSeq = 0;
  private depError = "";
  private addingDep = false;
  private removingDepIds = new Set<TaskDependencyId>();

  constructor(
    private readonly host: TaskPaneSectionHost,
    private readonly flushTask: () => Promise<boolean> | null,
  ) {}

  hasPendingMutation() { return this.addingDep || this.removingDepIds.size > 0; }

  hasDeps(): boolean {
    return this.depBlockers.length > 0 || this.depBlocking.length > 0;
  }

  mentionsTask(taskId: TaskPublicId): boolean {
    return (
      this.depBlockers.some(
        (dep) =>
          dep.blockerTaskId === taskId || dep.blockedTaskId === taskId,
      ) ||
      this.depBlocking.some(
        (dep) =>
          dep.blockerTaskId === taskId || dep.blockedTaskId === taskId,
      )
    );
  }

  async load(): Promise<void> {
    if (this.host.isDestroyed() || this.host.isDeleted()) return;
    const seq = ++this.depsSeq;
    const res = await listTaskDependencies(this.host.opts.taskId);
    if (this.host.isDestroyed() || seq !== this.depsSeq) return;
    if (!res.ok) {
      this.depBlockers = [];
      this.depBlocking = [];
      this.depsLoaded = true;
      this.render();
      return;
    }
    this.depsLoaded = true;
    this.depBlockers = res.data.blockers;
    this.depBlocking = res.data.blocking;
    this.render();
  }

  related() {
    return [
      ...this.depBlockers.map(d => ({ id: d.blockerTaskId, title: d.blockerTitle, completed: d.blockerCompleted, before: true })),
      ...this.depBlocking.map(d => ({ id: d.blockedTaskId, title: d.blockedTitle, completed: d.blockedCompleted, before: false })),
    ];
  }

  getBlockerCount(): number {
    return this.depBlockers.filter(d => !d.blockerCompleted).length;
  }

  getCount(): number {
    return this.depBlockers.length + this.depBlocking.length;
  }

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-deps]");
    if (!hostEl) return;
    this.host.onSectionMetaChanged?.();
    const t = this.host.t;
    const canWrite = this.host.canWrite();
    const deleted = this.host.isDeleted();
    const nodes: Array<Node | null> = [];
    if (this.depError) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-dep-error": true },
          text: this.depError,
        }),
      );
    }
    const renderDepList = (
      label: string,
      items: readonly TaskDependencyDto[],
      kind: "blocker" | "blocked",
    ) => {
      if (items.length === 0) return;
      nodes.push(el("p", { cls: "prood-count", text: label }));
      const list = el("ul", { cls: "prood-dep-list" });
      for (const dep of items) {
        const otherId = kind === "blocker" ? dep.blockerTaskId : dep.blockedTaskId;
        const otherKey =
          kind === "blocker" ? dep.blockerIssueKey : dep.blockedIssueKey;
        const otherTitle =
          kind === "blocker" ? dep.blockerTitle : dep.blockedTitle;
        const text = otherKey
          ? `${otherKey} ${otherTitle ?? otherId}`
          : (otherTitle ?? otherId);
        const li = el(
          "li",
          { cls: "prood-dep-item", attrs: { "data-task-pane-dep-id": dep.id } },
          el("button", {
            type: "button",
            cls: "prood-link-btn",
            text,
            on: { click: () => (this.host.opts.onOpenRelated ?? this.host.opts.onOpenTask)(otherId) },
          }),
          canWrite && !deleted
            ? el("button", {
                type: "button",
                cls: "prood-btn-secondary prood-btn-compact",
                disabled: this.removingDepIds.has(dep.id),
                attrs: {
                  "data-task-pane-dep-remove": dep.id,
                  "aria-label": t("taskPane.removeDependency"),
                },
                text: "×",
                on: {
                  click: () => void this.handleRemoveDependency(dep.id),
                },
              })
            : null,
        );
        list.append(li);
      }
      nodes.push(list);
    };

    if (
      this.depsLoaded &&
      this.depBlockers.length === 0 &&
      this.depBlocking.length === 0
    ) {
      nodes.push(el("p", { cls: "prood-count", text: t("taskPane.noDependencies") }));
    } else {
      renderDepList(t("taskPane.blockedBy"), this.depBlockers, "blocker");
      renderDepList(t("taskPane.blocks"), this.depBlocking, "blocked");
    }

    if (canWrite && !deleted) {
      const candidates = (this.host.opts.getTasks?.() ?? []).filter(
        (candidate) => candidate.id !== this.host.opts.taskId,
      );
      if (candidates.length > 0) {
        const typeSelect = el(
          "select",
          {
            cls: "prood-select",
            attrs: { "data-task-pane-dep-type": true },
          },
          el("option", { val: "blocked_by", text: t("taskPane.blockedBy") }),
          el("option", { val: "blocks", text: t("taskPane.blocks") }),
        );
        const targetSelect = el(
          "select",
          {
            cls: "prood-select",
            attrs: {
              "data-task-pane-dep-target": true,
              "aria-label": t("taskPane.dependencyTarget"),
            },
          },
          ...candidates.map((candidate) =>
            el("option", {
              val: candidate.id,
              text: candidate.issueKey
                ? `${candidate.issueKey} ${candidate.title}`
                : candidate.title,
            }),
          ),
        );
        const addBtn = el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: this.addingDep,
          attrs: { "data-task-pane-dep-add": true },
          text: t("taskPane.addDependency"),
          on: {
            click: () => {
              const targetTaskId = targetSelect.value as TaskPublicId;
              const type = typeSelect.value as TaskDependencyType;
              if (targetTaskId) {
                void this.handleAddDependency(targetTaskId, type);
              }
            },
          },
        });
        nodes.push(
          el(
            "details",
            { attrs: { open: hostEl.querySelector("details")?.open || this.addingDep } },
            el("summary", {
              text: t("taskPane.dependencies"),
              attrs: { "aria-label": t("taskPane.addDependency") },
            }),
            el("div", { cls: "prood-dep-add-row" }, typeSelect, targetSelect, addBtn),
          ),
        );
      }
    }

    hostEl.replaceChildren(...nodes.filter((n): n is Node => n !== null));
  }

  private async handleAddDependency(
    targetTaskId: TaskPublicId,
    type: TaskDependencyType,
  ): Promise<void> {
    if (!this.host.canWrite() || this.host.isDeleted() || this.addingDep) return;
    await this.mutateDependency(null, expectedVersion =>
      createTaskDependency(this.host.opts.taskId, { expectedVersion, targetTaskId, type }),
    );
  }

  private async handleRemoveDependency(dependencyId: TaskDependencyId): Promise<void> {
    if (!this.host.canWrite() || this.host.isDeleted() || this.removingDepIds.has(dependencyId)) return;
    await this.mutateDependency(dependencyId, expectedVersion =>
      deleteTaskDependency(this.host.opts.taskId, dependencyId, expectedVersion),
    );
  }

  private async mutateDependency(
    removing: TaskDependencyId | null,
    send: (expectedVersion: number) => Promise<{ ok: true } | { ok: false; messageKey: string }>,
  ): Promise<void> {
    if (removing) this.removingDepIds.add(removing);
    else this.addingDep = true;
    this.depError = "";
    this.render();
    try {
      // An in-flight autosave can advance the anchor version. Never retry a conflict
      // with a version obtained by reloading someone else's edits.
      const pending = this.flushTask();
      if (pending && !await pending) return;
      if (this.host.isDestroyed() || this.host.isDeleted() || !this.host.canWrite() || this.host.isMoving()) return;
      const version = this.host.getState()?.baseVersion;
      if (version === undefined) return;
      const res = await send(version);
      if (this.host.isDestroyed()) return;
      if (!res.ok) {
        const translated = this.host.t(res.messageKey as MessageKey);
        this.depError = translated === res.messageKey ? this.host.t("error.generic") : translated;
        return;
      }
      await this.load();
    } finally {
      if (removing) this.removingDepIds.delete(removing);
      else this.addingDep = false;
      if (!this.host.isDestroyed()) {
        this.host.onMutationSettled?.();
        this.render();
      }
    }
  }
}
