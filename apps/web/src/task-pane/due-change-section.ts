import type { DueChangeRequestDto } from "@prood/contracts";
import { el, fieldGroup } from "../dom.js";
import {
  createDueChangeRequest,
  listDueChangeRequests,
  withdrawDueChangeRequest,
} from "../task-api.js";
import { idempotencyKey, type TaskPaneSectionHost } from "./types.js";

/** Manages H2-P1 due-change request status, submission/withdrawal, and polling. */
export class TaskPaneDueChangeSection {
  private dueChangeRequests: DueChangeRequestDto[] = [];
  private dueChangeLoaded = false;
  private dueChangeSeq = 0;
  private dueChangeFormOpen = false;
  private dueChangeDateDraft = "";
  private dueChangeSubmitting = false;
  private dueChangeWithdrawingId: string | null = null;
  private dueChangeError = "";
  private dueChangePollTimer: ReturnType<typeof setTimeout> | null = null;
  private dueChangeSyncedAppliedOpId: string | null = null;

  constructor(private readonly host: TaskPaneSectionHost) {}

  destroy(): void {
    this.clearPoll();
  }

  clearPoll(): void {
    if (this.dueChangePollTimer !== null) {
      clearTimeout(this.dueChangePollTimer);
      this.dueChangePollTimer = null;
    }
  }

  private statusText(request: DueChangeRequestDto): string {
    const t = this.host.t;
    switch (request.status) {
      case "canceled":
        return t("taskPane.dueChange.status.canceled");
      case "rejected":
        return request.decisionReason === "returned"
          ? t("taskPane.dueChange.status.returned")
          : t("taskPane.dueChange.status.rejected");
      case "expired":
        return t("taskPane.dueChange.status.expired");
      case "notApplied":
        return t("taskPane.dueChange.status.notApplied");
      case "applied":
        return request.calendar.status === "reflected"
          ? t("taskPane.dueChange.status.appliedReflected")
          : t("taskPane.dueChange.status.appliedUnreflected");
      case "approved":
        return t("taskPane.dueChange.status.approved");
      case "pending":
        return t("taskPane.dueChange.status.pending");
    }
  }

  private schedulePollIfNeeded(): void {
    this.clearPoll();
    if (this.host.isDestroyed() || this.host.isDeleted()) return;
    const latest = this.dueChangeRequests[0];
    if (!latest) return;
    const needsPoll =
      latest.status === "pending" ||
      latest.status === "approved" ||
      (latest.status === "applied" && latest.calendar.status !== "reflected");
    if (!needsPoll) return;
    this.dueChangePollTimer = setTimeout(() => {
      this.dueChangePollTimer = null;
      void this.load(true);
    }, 3_000);
  }

  async load(silent = false): Promise<void> {
    if (this.host.isDestroyed() || this.host.isDeleted()) {
      this.clearPoll();
      return;
    }
    const state = this.host.getState();
    const workspaceId =
      state?.task.workspaceId ?? this.host.getProject().workspaceId;
    const seq = ++this.dueChangeSeq;
    const res = await listDueChangeRequests(this.host.opts.taskId, workspaceId);
    if (
      this.host.isDestroyed() ||
      this.host.isDeleted() ||
      seq !== this.dueChangeSeq
    ) {
      return;
    }
    const wasLoaded = this.dueChangeLoaded;
    const prevLatest = this.dueChangeRequests[0] ?? null;
    const prevSnapshot = JSON.stringify(this.dueChangeRequests);
    this.dueChangeLoaded = true;
    if (res.ok) {
      this.dueChangeRequests = res.data.items;
      this.dueChangeError = "";
    } else if (!silent) {
      this.dueChangeError = this.host.t("taskPane.dueChange.loadError");
    }
    const nextSnapshot = JSON.stringify(this.dueChangeRequests);
    if (!silent || !wasLoaded || nextSnapshot !== prevSnapshot) {
      this.render();
    }
    const latest = this.dueChangeRequests[0];
    const currentState = this.host.getState();
    if (res.ok && latest?.status === "applied") {
      if (!wasLoaded) {
        // Initial pane open already fetched the authoritative task state, so
        // do not re-fetch for an already-historical applied request.
        this.dueChangeSyncedAppliedOpId = latest.operationId;
      } else if (
        this.dueChangeSyncedAppliedOpId !== latest.operationId &&
        (prevLatest?.operationId !== latest.operationId ||
          prevLatest.status !== "applied") &&
        currentState &&
        !this.host.isDraftDirty() &&
        currentState.task.dueOn !== latest.requestedDueOn
      ) {
        this.dueChangeSyncedAppliedOpId = latest.operationId;
        void this.host.syncFromServer();
      }
    }
    this.schedulePollIfNeeded();
  }

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-due-change]");
    if (!hostEl) return;
    const t = this.host.t;
    const deleted = this.host.isDeleted();
    const canWrite = this.host.canWrite();
    const state = this.host.getState();
    const nodes: Array<Node | null> = [
      el("h2", {
        cls: "prood-view-subtitle",
        text: t("taskPane.dueChange.region"),
      }),
    ];
    if (this.dueChangeError) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-due-change-error": true },
          text: this.dueChangeError,
        }),
      );
    }
    const latest = this.dueChangeRequests[0] ?? null;
    if (!this.dueChangeLoaded) {
      nodes.push(el("p", { cls: "prood-count", text: t("auth.loading") }));
    } else if (!latest) {
      nodes.push(
        el("p", {
          cls: "prood-count",
          text: t("taskPane.dueChange.empty"),
        }),
      );
    } else {
      nodes.push(
        el("p", {
          cls: "prood-due-change-status",
          attrs: {
            "data-due-change-status": latest.status,
            ...(latest.decisionReason
              ? { "data-due-change-reason": latest.decisionReason }
              : {}),
          },
          text: this.statusText(latest),
        }),
        el("p", {
          cls: "prood-count",
          text: t("taskPane.dueChange.dates", {
            previous: latest.previousDueOn ?? "—",
            requested: latest.requestedDueOn,
          }),
        }),
      );
      const canWithdraw =
        !deleted &&
        this.host.opts.currentUserId != null &&
        this.host.opts.currentUserId === latest.requesterUserId &&
        (latest.status === "pending" || latest.status === "approved");
      if (canWithdraw) {
        nodes.push(
          el(
            "div",
            { cls: "prood-task-pane-row" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.dueChangeWithdrawingId !== null,
              attrs: { "data-due-change-withdraw": latest.operationId },
              text: t("taskPane.dueChange.withdraw"),
              on: {
                click: () => void this.submitWithdraw(latest),
              },
            }),
          ),
        );
      }
    }

    if (canWrite && !deleted) {
      if (!this.dueChangeFormOpen) {
        const isReturned =
          latest?.status === "rejected" && latest.decisionReason === "returned";
        nodes.push(
          el(
            "div",
            { cls: "prood-task-pane-row" },
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              attrs: {
                "data-due-change-open": true,
                ...(isReturned ? { "data-due-change-resubmit": true } : {}),
              },
              text: t(
                isReturned
                  ? "taskPane.dueChange.resubmitButton"
                  : "taskPane.dueChange.requestButton",
              ),
              on: {
                click: () => {
                  this.dueChangeFormOpen = true;
                  this.dueChangeError = "";
                  if (!this.dueChangeDateDraft) {
                    this.dueChangeDateDraft =
                      (isReturned ? latest?.requestedDueOn : null) ??
                      state?.task.dueOn ??
                      "";
                  }
                  this.render();
                },
              },
            }),
          ),
        );
      } else {
        const inputId = "prood-task-pane-due-change-date";
        const dateInput = el("input", {
          id: inputId,
          type: "date",
          cls: "prood-input",
          val: this.dueChangeDateDraft,
          disabled: this.dueChangeSubmitting,
          attrs: { "data-due-change-date": true, required: true },
          on: {
            input: (event) => {
              this.dueChangeDateDraft = (
                event.currentTarget as HTMLInputElement
              ).value;
            },
          },
        });
        const form = el(
          "form",
          {
            cls: "prood-due-change-form",
            attrs: { "data-due-change-form": true },
            on: {
              submit: (event) => {
                event.preventDefault();
                void this.submitRequest(dateInput.value);
              },
            },
          },
          fieldGroup(inputId, t("taskPane.dueChange.newDueDate"), dateInput),
          el(
            "div",
            { cls: "prood-task-pane-row" },
            el("button", {
              type: "submit",
              cls: "prood-btn-primary prood-btn-compact",
              disabled: this.dueChangeSubmitting,
              attrs: { "data-due-change-submit": true },
              text: t("taskPane.dueChange.submit"),
            }),
            el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.dueChangeSubmitting,
              attrs: { "data-due-change-cancel": true },
              text: t("taskPane.dueChange.cancel"),
              on: {
                click: () => {
                  this.dueChangeFormOpen = false;
                  this.dueChangeError = "";
                  this.render();
                },
              },
            }),
          ),
        );
        nodes.push(form);
      }
    }

    hostEl.replaceChildren(...nodes.filter((node): node is Node => node !== null));
  }

  private async submitRequest(requestedDueOn: string): Promise<void> {
    if (
      !this.host.canWrite() ||
      this.host.isDeleted() ||
      this.dueChangeSubmitting
    ) {
      return;
    }
    const trimmed = requestedDueOn.trim();
    if (!trimmed) {
      this.dueChangeError = this.host.t("taskPane.dueChange.submitError");
      this.render();
      return;
    }
    const workspaceId =
      this.host.getState()?.task.workspaceId ?? this.host.getProject().workspaceId;
    this.dueChangeSubmitting = true;
    this.dueChangeError = "";
    this.render();
    const key = idempotencyKey();
    const res = await createDueChangeRequest(this.host.opts.taskId, workspaceId, {
      requestedDueOn: trimmed,
      ...(key ? { idempotencyKey: key } : {}),
    });
    if (this.host.isDestroyed()) return;
    this.dueChangeSubmitting = false;
    if (!res.ok) {
      this.dueChangeError = this.host.t("taskPane.dueChange.submitError");
      this.render();
      return;
    }
    this.dueChangeFormOpen = false;
    this.dueChangeDateDraft = "";
    this.dueChangeRequests = [
      res.data.request,
      ...this.dueChangeRequests.filter(
        (item) => item.operationId !== res.data.request.operationId,
      ),
    ];
    this.dueChangeLoaded = true;
    this.render();
    void this.load();
  }

  private async submitWithdraw(request: DueChangeRequestDto): Promise<void> {
    if (this.host.isDeleted() || this.dueChangeWithdrawingId !== null) return;
    const workspaceId =
      this.host.getState()?.task.workspaceId ?? this.host.getProject().workspaceId;
    this.dueChangeWithdrawingId = request.operationId;
    this.dueChangeError = "";
    this.render();
    const key = idempotencyKey();
    const res = await withdrawDueChangeRequest(request.operationId, workspaceId, {
      ...(key ? { idempotencyKey: key } : {}),
    });
    if (this.host.isDestroyed()) return;
    this.dueChangeWithdrawingId = null;
    if (!res.ok) {
      this.dueChangeError = this.host.t("taskPane.dueChange.withdrawError");
      this.render();
      return;
    }
    this.dueChangeRequests = this.dueChangeRequests.map((item) =>
      item.operationId === res.data.request.operationId
        ? res.data.request
        : item,
    );
    this.render();
    void this.load();
  }
}
