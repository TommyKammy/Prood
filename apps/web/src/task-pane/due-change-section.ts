import { submissionKey } from "../submission-key.js";
import type {
  ApprovalUnanswerableReason,
  DueChangeRequestDto,
  TaskChangeSetApprovalDto,
} from "@prood/contracts";
import type { TaskApprovalId } from "@prood/domain";
import { el, fieldGroup } from "../dom.js";
import {
  answerWorkflowApprovalRequest,
  createDueChangeRequest,
  listDueChangeRequests,
  withdrawDueChangeRequest,
} from "../task-api.js";
import type { TaskPaneSectionHost } from "./types.js";

// Answers and withdrawals use durable workflow command IDs, not create receipts.
function idempotencyKey() {
  return globalThis.crypto?.randomUUID?.() ?? `tp_${Date.now()}_${Math.random().toString(36).slice(2)}`;
}

/** Returns whether any visible due-change or change-set approval still requires background polling. */
export function needsDueChangeSectionPoll(
  dueChangeRequests: readonly DueChangeRequestDto[],
  changeSetApprovals: readonly TaskChangeSetApprovalDto[],
): boolean {
  const latestDue = dueChangeRequests[0];
  const needsDuePoll =
    (latestDue !== undefined &&
      latestDue.status === "applied" &&
      latestDue.calendar.status !== "reflected") ||
    dueChangeRequests.some(
      (req) => req.status === "pending" || req.status === "approved",
    );
  const needsCsPoll = changeSetApprovals.some(
    (cs) => cs.status === "pending" || cs.status === "approved",
  );
  return needsDuePoll || needsCsPoll;
}

/** Manages H2-P1/C1 due-change and change-set approval state, actions, and polling. */
export class TaskPaneDueChangeSection {
  private dueChangeRequests: DueChangeRequestDto[] = [];
  private changeSetApprovals: TaskChangeSetApprovalDto[] = [];
  private dueChangeLoaded = false;
  private dueChangeSeq = 0;
  private dueChangeFormOpen = false;
  private dueChangeDateDraft = "";
  private dueChangeInitialDate = "";
  private dueChangeSubmitting = false;
  private dueChangeWithdrawingId: string | null = null;
  private withdrawConfirmOp: DueChangeRequestDto | null = null;
  private answeringRequestId: TaskApprovalId | null = null;
  private pendingFocusSelector: string | null = null;
  private dueChangeError = "";
  private dueChangePollTimer: ReturnType<typeof setTimeout> | null = null;
  private dueChangeSyncedAppliedOpId: string | null = null;

  constructor(private readonly host: TaskPaneSectionHost) {}

  hasUnsavedChanges(): boolean {
    return this.dueChangeFormOpen && this.dueChangeDateDraft !== this.dueChangeInitialDate;
  }

  hasPendingMutation(): boolean {
    return this.dueChangeSubmitting || this.dueChangeWithdrawingId !== null || this.answeringRequestId !== null;
  }

  hasPendingApproval(): boolean {
    return this.dueChangeRequests.some(req => req.status === "pending") ||
      this.changeSetApprovals.some(item => item.status === "pending");
  }

  getActiveCount(): number {
    let dueCount = this.dueChangeRequests.filter(
      (req) => req.status === "pending" || req.status === "approved",
    ).length;
    const latest = this.dueChangeRequests[0];
    if (
      latest &&
      latest.status !== "pending" &&
      latest.status !== "approved" &&
      latest.decisionReason === "returned"
    ) {
      dueCount += 1;
    }
    const csCount = this.changeSetApprovals.filter(
      (item) =>
        item.status === "pending" ||
        item.status === "approved" ||
        item.decisionReason === "returned",
    ).length;
    return dueCount + csCount;
  }

  destroy(): void {
    this.clearPoll();
    this.withdrawConfirmOp = null;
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
        return request.cancellationSource === "workflow_canceled"
          ? t("taskPane.dueChange.status.workflowCanceled")
          : t("taskPane.dueChange.status.canceled");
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

  private changeSetStatusText(request: TaskChangeSetApprovalDto): string {
    const t = this.host.t;
    switch (request.status) {
      case "canceled":
        return request.cancellationSource === "workflow_canceled"
          ? t("taskPane.changeSet.status.workflowCanceled")
          : t("taskPane.changeSet.status.canceled");
      case "rejected":
        return request.decisionReason === "returned"
          ? t("taskPane.changeSet.status.returned")
          : t("taskPane.changeSet.status.rejected");
      case "expired":
        return t("taskPane.changeSet.status.expired");
      case "notApplied":
        return t("taskPane.changeSet.status.notApplied");
      case "applied":
        return t("taskPane.changeSet.status.applied");
      case "approved":
        return t("taskPane.changeSet.status.approved");
      case "pending":
        return t("taskPane.changeSet.status.pending");
    }
  }

  private schedulePollIfNeeded(): void {
    this.clearPoll();
    if (this.host.isDestroyed() || this.host.isDeleted()) return;
    if (
      !needsDueChangeSectionPoll(
        this.dueChangeRequests,
        this.changeSetApprovals,
      )
    ) {
      return;
    }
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
    const prevSnapshot = JSON.stringify({
      items: this.dueChangeRequests,
      changeSets: this.changeSetApprovals,
    });
    this.dueChangeLoaded = true;
    if (res.ok) {
      this.dueChangeRequests = res.data.items;
      this.changeSetApprovals = res.data.changeSets ?? [];
      this.dueChangeError = "";
    } else if (!silent) {
      this.dueChangeError = this.host.t("taskPane.dueChange.loadError");
    }
    const nextSnapshot = JSON.stringify({
      items: this.dueChangeRequests,
      changeSets: this.changeSetApprovals,
    });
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

  private renderReasonNode(
    reason: ApprovalUnanswerableReason | null | undefined,
    id: string,
  ): HTMLElement | null {
    if (!reason) return null;
    return el("p", {
      cls: "prood-approval-reason",
      attrs: {
        id,
        role: "note",
        "data-approval-unanswerable-reason": reason,
      },
      text: this.host.t(`approval.unanswerable.${reason}` as never),
    });
  }

  private renderWorkflowAnswerButtons(input: {
    requestId: TaskApprovalId | null;
    canAnswer?: boolean;
    unanswerableReason?: ApprovalUnanswerableReason | null;
    onBehalfOfUserId?: DueChangeRequestDto["onBehalfOfUserId"];
    reasonId: string;
    focusSelectorAfterAnswer: string;
  }): HTMLElement | null {
    const t = this.host.t;
    const {
      requestId,
      canAnswer,
      unanswerableReason,
      onBehalfOfUserId,
      reasonId,
      focusSelectorAfterAnswer,
    } = input;
    if (!requestId) return null;
    if (!canAnswer && !unanswerableReason) return null;
    const disabled =
      !canAnswer ||
      this.answeringRequestId !== null ||
      this.dueChangeSubmitting ||
      this.dueChangeWithdrawingId !== null;
    return el(
      "div",
      { cls: "prood-task-pane-row" },
      el("button", {
        type: "button",
        cls: "prood-btn-primary prood-btn-compact",
        disabled,
        text: t("workbench.inbox.approvalApprove"),
        attrs: {
          "data-task-pane-workflow-approve": requestId,
          ...(unanswerableReason ? { "aria-describedby": reasonId } : {}),
        },
        on: {
          click: () =>
            void this.submitWorkflowAnswer(
              requestId,
              "approve",
              onBehalfOfUserId,
              focusSelectorAfterAnswer,
            ),
        },
      }),
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled,
        text: t("workbench.inbox.approvalReturn"),
        attrs: {
          "data-task-pane-workflow-return": requestId,
          ...(unanswerableReason ? { "aria-describedby": reasonId } : {}),
        },
        on: {
          click: () =>
            void this.submitWorkflowAnswer(
              requestId,
              "return",
              onBehalfOfUserId,
              focusSelectorAfterAnswer,
            ),
        },
      }),
      el("button", {
        type: "button",
        cls: "prood-btn-secondary prood-btn-compact",
        disabled,
        text: t("workbench.inbox.approvalReject"),
        attrs: {
          "data-task-pane-workflow-reject": requestId,
          ...(unanswerableReason ? { "aria-describedby": reasonId } : {}),
        },
        on: {
          click: () =>
            void this.submitWorkflowAnswer(
              requestId,
              "reject",
              onBehalfOfUserId,
              focusSelectorAfterAnswer,
            ),
        },
      }),
    );
  }

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-due-change]");
    if (!hostEl) return;
    const prevActive = document.activeElement;
    let preserveSelector: string | null = null;
    if (
      !this.pendingFocusSelector &&
      !this.withdrawConfirmOp &&
      prevActive instanceof HTMLElement &&
      hostEl.contains(prevActive)
    ) {
      if (prevActive.hasAttribute("data-due-change-status")) {
        preserveSelector = "[data-due-change-status]";
      } else {
        const attrName = prevActive
          .getAttributeNames()
          .find(
            (name) =>
              name.startsWith("data-due-change-") ||
              name.startsWith("data-change-set-") ||
              name.startsWith("data-task-pane-workflow-"),
          );
        if (attrName) {
          const val = prevActive.getAttribute(attrName);
          preserveSelector = val
            ? `[${attrName}="${val}"]`
            : `[${attrName}]`;
        }
      }
    }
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
          attrs: {
            role: "alert",
            tabindex: "-1",
            "data-task-pane-due-change-error": true,
          },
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
          attrs: { tabindex: "-1", "data-due-change-empty": true },
          text: t("taskPane.dueChange.empty"),
        }),
      );
    } else {
      const contentVersion = latest.subjectContentVersion ?? 1;
      const reasonId = `prood-task-pane-due-reason-${latest.operationId}`;
      nodes.push(
        el("p", {
          cls: "prood-due-change-status",
          attrs: {
            tabindex: "-1",
            "data-due-change-status": latest.status,
            ...(latest.decisionReason
              ? { "data-due-change-reason": latest.decisionReason }
              : {}),
            ...(latest.cancellationSource
              ? { "data-due-change-cancellation-source": latest.cancellationSource }
              : {}),
          },
          text: this.statusText(latest),
        }),
        el(
          "div",
          { cls: "prood-approval-meta" },
          el("span", {
            cls: "prood-badge",
            attrs: { "data-due-change-purpose": "task.dueChange" },
            text: t("approval.purpose.dueChange"),
          }),
          el("span", {
            cls: "prood-count prood-mono",
            attrs: {
              "data-due-change-subject-version": contentVersion,
              "data-due-change-content-version": `v${contentVersion}`,
            },
            text: t("approval.contentVersion", { version: contentVersion }),
          }),
        ),
        el("p", {
          cls: "prood-count",
          text: t("taskPane.dueChange.dates", {
            previous: latest.previousDueOn ?? "—",
            requested: latest.requestedDueOn,
          }),
        }),
        this.renderReasonNode(latest.unanswerableReason, reasonId),
        this.renderWorkflowAnswerButtons({
          requestId: latest.approvalRequestId,
          canAnswer: latest.canAnswer,
          unanswerableReason: latest.unanswerableReason,
          onBehalfOfUserId: latest.onBehalfOfUserId,
          reasonId,
          focusSelectorAfterAnswer: "[data-due-change-status]",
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
                click: () => {
                  this.withdrawConfirmOp = latest;
                  this.render();
                },
              },
            }),
          ),
        );
      }
    }

    if (this.withdrawConfirmOp) {
      const targetOp = this.withdrawConfirmOp;
      const dialogTitleId = "prood-due-change-withdraw-dialog-title";
      const dialog = el(
        "dialog",
        {
          cls: "prood-invite-dialog",
          attrs: {
            "aria-labelledby": dialogTitleId,
            "data-due-change-withdraw-dialog": targetOp.operationId,
          },
          on: {
            cancel: (event) => {
              event.preventDefault();
              this.withdrawConfirmOp = null;
              this.pendingFocusSelector = `[data-due-change-withdraw="${targetOp.operationId}"]`;
              this.render();
            },
          },
        },
        el("h3", {
          id: dialogTitleId,
          cls: "prood-view-subtitle",
          text: t("taskPane.dueChange.withdrawConfirmTitle"),
        }),
        el("p", {
          cls: "prood-count",
          text: t("taskPane.dueChange.withdrawConfirmBody"),
        }),
        el(
          "div",
          { cls: "prood-task-pane-row" },
          el("button", {
            type: "button",
            cls: "prood-btn-danger prood-btn-compact",
            disabled: this.dueChangeWithdrawingId !== null,
            attrs: { "data-due-change-withdraw-confirm": targetOp.operationId },
            text: t("taskPane.dueChange.withdrawConfirmAction"),
            on: {
              click: () => {
                this.withdrawConfirmOp = null;
                void this.submitWithdraw(targetOp);
              },
            },
          }),
          el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            disabled: this.dueChangeWithdrawingId !== null,
            attrs: { "data-due-change-withdraw-cancel": targetOp.operationId },
            text: t("taskPane.dueChange.withdrawCancelAction"),
            on: {
              click: () => {
                this.withdrawConfirmOp = null;
                this.pendingFocusSelector = `[data-due-change-withdraw="${targetOp.operationId}"]`;
                this.render();
              },
            },
          }),
        ),
      );
      nodes.push(dialog);
    }

    if (this.changeSetApprovals.length > 0) {
      nodes.push(
        el(
          "div",
          {
            cls: "prood-task-pane-change-sets",
            attrs: { "data-task-pane-change-set-approvals": true },
          },
          el("h3", {
            cls: "prood-view-subtitle",
            text: t("taskPane.changeSet.region"),
          }),
          ...this.changeSetApprovals.map((cs) => {
            const csReasonId = `prood-task-pane-cs-reason-${cs.operationId}`;
            const csStatusSel = `[data-change-set-status="${cs.operationId}"]`;
            return el(
              "article",
              {
                cls: "prood-approval-item",
                attrs: {
                  "data-task-pane-change-set": cs.operationId,
                  ...(cs.immutableSnapshotRef
                    ? { "data-change-set-snapshot-ref": cs.immutableSnapshotRef }
                    : {}),
                },
              },
              el(
                "div",
                { cls: "prood-comment-head" },
                el("span", {
                  cls: `prood-approval-badge is-${cs.status}`,
                  attrs: {
                    tabindex: "-1",
                    "data-change-set-status": cs.operationId,
                    "data-change-set-status-value": cs.status,
                    ...(cs.cancellationSource
                      ? {
                          "data-change-set-cancellation-source":
                            cs.cancellationSource,
                        }
                      : {}),
                  },
                  text: this.changeSetStatusText(cs),
                }),
                el("span", {
                  cls: "prood-count",
                  text: t("taskPane.changeSet.summary", { count: cs.targetCount }),
                }),
              ),
              el(
                "div",
                { cls: "prood-approval-meta" },
                el("span", {
                  cls: "prood-badge",
                  attrs: { "data-change-set-purpose": "agent.taskChangeSet" },
                  text: t("approval.purpose.changeSet"),
                }),
                cs.immutableSnapshotRef
                  ? el("span", {
                      cls: "prood-count prood-mono",
                      attrs: {
                        "data-change-set-content-version":
                          cs.immutableSnapshotRef,
                      },
                      text: t("approval.snapshotRef", {
                        ref: cs.immutableSnapshotRef,
                      }),
                    })
                  : null,
                el("span", {
                  cls: "prood-count prood-mono",
                  attrs: {
                    "data-change-set-subject-version": cs.subjectContentVersion,
                  },
                  text: t("approval.contentVersion", {
                    version: cs.subjectContentVersion,
                  }),
                }),
              ),
              cs.agent
                ? el("p", {
                    cls: "prood-count",
                    text: t("taskPane.changeSet.agent", { agent: cs.agent }),
                  })
                : null,
              this.renderReasonNode(cs.unanswerableReason, csReasonId),
              this.renderWorkflowAnswerButtons({
                requestId: cs.approvalRequestId,
                canAnswer: cs.canAnswer,
                unanswerableReason: cs.unanswerableReason,
                onBehalfOfUserId: cs.onBehalfOfUserId,
                reasonId: csReasonId,
                focusSelectorAfterAnswer: csStatusSel,
              }),
            );
          }),
        ),
      );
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
                  this.pendingFocusSelector = "[data-due-change-date]";
                  if (!this.dueChangeDateDraft) {
                    this.dueChangeDateDraft =
                      (isReturned ? latest?.requestedDueOn : null) ??
                      state?.task.dueOn ??
                      "";
                  }
                  this.dueChangeInitialDate = this.dueChangeDateDraft;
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
              keydown: (event) => {
                if ((event as KeyboardEvent).key === "Escape" && !this.hasUnsavedChanges()) {
                  event.preventDefault();
                  if (this.hasPendingMutation()) return;
                  this.dueChangeFormOpen = false;
                  this.dueChangeError = "";
                  this.pendingFocusSelector = "[data-due-change-open]";
                  this.render();
                }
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
                  this.pendingFocusSelector = "[data-due-change-open]";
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
    // Reveal actionable requests on arrival but respect a collapse during polling.
    const needsAction = needsDueChangeSectionPoll(this.dueChangeRequests, this.changeSetApprovals) ||
      latest?.decisionReason === "returned" ||
      this.changeSetApprovals.some((item) => item.decisionReason === "returned");
    if (this.dueChangeError || (needsAction && !hostEl.hasAttribute("data-needs-action"))) {
      hostEl.closest("details")?.setAttribute("open", "");
    }
    hostEl.toggleAttribute("data-needs-action", needsAction);
    this.host.onSectionMetaChanged?.();
    const openDialog = hostEl.querySelector<HTMLDialogElement>(
      "dialog[data-due-change-withdraw-dialog]",
    );
    if (openDialog) {
      if (typeof openDialog.showModal === "function") {
        if (!openDialog.open) openDialog.showModal();
      } else {
        openDialog.setAttribute("open", "");
      }
      openDialog
        .querySelector<HTMLButtonElement>("[data-due-change-withdraw-cancel]")
        ?.focus();
      return;
    }
    const focusTarget = this.pendingFocusSelector ?? preserveSelector;
    this.pendingFocusSelector = null;
    if (focusTarget) {
      hostEl.querySelector<HTMLElement>(focusTarget)?.focus();
    }
  }

  private async submitWorkflowAnswer(
    requestId: TaskApprovalId,
    answer: "approve" | "reject" | "return",
    onBehalfOfUserId: DueChangeRequestDto["onBehalfOfUserId"],
    focusSelectorAfterAnswer: string,
  ): Promise<void> {
    if (this.answeringRequestId !== null) return;
    const workspaceId =
      this.host.getState()?.task.workspaceId ?? this.host.getProject().workspaceId;
    this.answeringRequestId = requestId;
    this.dueChangeError = "";
    this.render();
    const key = idempotencyKey() ?? `tp_${Date.now()}`;
    const res = await answerWorkflowApprovalRequest(requestId, workspaceId, {
      answer,
      requestKey: key,
      ...(onBehalfOfUserId ? { onBehalfOfUserId } : {}),
    });
    if (this.host.isDestroyed()) return;
    this.answeringRequestId = null;
    this.host.onMutationSettled?.();
    if (!res.ok) {
      this.dueChangeError = this.host.t(
        (res.messageKey as never) ?? "error.generic",
      );
      this.pendingFocusSelector = "[data-task-pane-due-change-error]";
      this.render();
      return;
    }
    this.pendingFocusSelector = focusSelectorAfterAnswer;
    await this.load();
    void this.host.syncFromServer();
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
      this.pendingFocusSelector = "[data-due-change-date]";
      this.render();
      return;
    }
    const workspaceId =
      this.host.getState()?.task.workspaceId ?? this.host.getProject().workspaceId;
    this.dueChangeSubmitting = true;
    this.dueChangeError = "";
    this.render();
    // Keep the operation identity when the response was lost.
    const submission = submissionKey("due-change",
      [this.host.opts.currentUserId, workspaceId, this.host.opts.taskId, trimmed]);
    if (this.host.isDestroyed()) return;
    const res = await createDueChangeRequest(this.host.opts.taskId, workspaceId, {
      requestedDueOn: trimmed,
      idempotencyKey: submission.key,
    });
    submission.settle(res);
    if (this.host.isDestroyed()) return;
    this.dueChangeSubmitting = false;
    this.host.onMutationSettled?.();
    if (!res.ok) {
      this.dueChangeError = this.host.t("taskPane.dueChange.submitError");
      this.pendingFocusSelector = "[data-task-pane-due-change-error]";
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
    this.pendingFocusSelector = "[data-due-change-status]";
    this.render();
    await this.load();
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
    this.host.onMutationSettled?.();
    if (!res.ok) {
      this.dueChangeError = this.host.t("taskPane.dueChange.withdrawError");
      this.pendingFocusSelector = "[data-task-pane-due-change-error]";
      this.render();
      return;
    }
    this.dueChangeRequests = this.dueChangeRequests.map((item) =>
      item.operationId === res.data.request.operationId
        ? res.data.request
        : item,
    );
    this.pendingFocusSelector = "[data-due-change-status]";
    this.render();
    await this.load();
  }
}
