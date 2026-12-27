import type { TaskApprovalDto } from "@prood/contracts";
import type { TaskApprovalId, UserId } from "@prood/domain";
import { el, fieldGroup } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import {
  cancelTaskApproval,
  decideTaskApproval,
  listTaskApprovals,
  loadProjectMembersCached,
  requestTaskApproval,
} from "../task-api.js";
import {
  formatPaneDateTime,
  idempotencyKey,
  type TaskPaneSectionHost,
} from "./types.js";

/** Manages task approval requests, approver selection, decisions, and cancellations. */
export class TaskPaneApprovalsSection {
  private approvals: TaskApprovalDto[] = [];
  private approvalsLoaded = false;
  private approvalsSeq = 0;
  private approvalError = "";
  private approvalNotice = "";
  private pendingSubmission?: { signature: string; key: string };
  private approvalApproverDraft = "";
  private approvalNoteDraft = "";
  private approvalDecisionNotes = new Map<TaskApprovalId, string>();
  private approvalRequesting = false;
  private approvalBusyId: TaskApprovalId | null = null;

  constructor(private readonly host: TaskPaneSectionHost) {}

  getPendingCount(): number {
    return this.approvals.filter((a) => a.status === "pending").length;
  }

  hasUnsavedChanges(): boolean {
    const hasDecisionNote = Array.from(
      this.approvalDecisionNotes.values(),
    ).some((note) => note.trim() !== "");
    return (
      this.approvalNoteDraft.trim() !== "" ||
      this.approvalApproverDraft !== "" ||
      hasDecisionNote
    );
  }

  hasPendingMutation(): boolean {
    return this.approvalRequesting || this.approvalBusyId !== null;
  }

  private approvalStatusLabel(approval: TaskApprovalDto): string {
    return this.host.t(`approval.status.${approval.status}` as MessageKey);
  }

  async load(): Promise<void> {
    if (this.host.isDestroyed() || this.host.isDeleted()) return;
    const seq = ++this.approvalsSeq;
    const res = await listTaskApprovals(this.host.opts.taskId);
    if (
      this.host.isDestroyed() ||
      this.host.isDeleted() ||
      seq !== this.approvalsSeq
    ) {
      return;
    }
    this.approvalsLoaded = true;
    if (res.ok) {
      this.approvals = res.data.approvals;
      const pendingIds = new Set(
        this.approvals
          .filter((approval) => approval.status === "pending")
          .map((approval) => approval.id),
      );
      for (const approvalId of this.approvalDecisionNotes.keys()) {
        if (!pendingIds.has(approvalId)) {
          this.approvalDecisionNotes.delete(approvalId);
        }
      }
    } else {
      this.approvalError = this.host.t("taskPane.approvalsLoadError");
    }
    this.render();
  }

  private canDecideApproval(approval: TaskApprovalDto): boolean {
    if (
      !this.host.canWrite() ||
      this.host.isDeleted() ||
      approval.status !== "pending"
    ) {
      return false;
    }
    const opts = this.host.opts;
    if (
      approval.approverUserId === null ||
      opts.currentUserId === undefined
    ) {
      return true;
    }
    return (
      approval.approverUserId === opts.currentUserId ||
      opts.isWorkspaceAdmin === true
    );
  }

  private canCancelApproval(approval: TaskApprovalDto): boolean {
    if (
      !this.host.canWrite() ||
      this.host.isDeleted() ||
      approval.status !== "pending"
    ) {
      return false;
    }
    const opts = this.host.opts;
    return (
      opts.currentUserId === undefined ||
      approval.requestedBy === opts.currentUserId ||
      opts.isWorkspaceAdmin === true
    );
  }

  private renderApprovalCard(approval: TaskApprovalDto): HTMLElement {
    const t = this.host.t;
    const busy = this.approvalBusyId === approval.id;
    const decide = this.canDecideApproval(approval);
    const cancel = this.canCancelApproval(approval);
    let decisionForm: HTMLElement | null = null;
    if (decide) {
      const note = el("input", {
        cls: "prood-input",
        type: "text",
        val: this.approvalDecisionNotes.get(approval.id) ?? "",
        disabled: busy,
        placeholder: t("taskPane.approvalDecisionNote"),
        attrs: {
          "data-task-pane-approval-decision-note": approval.id,
          "aria-label": t("taskPane.approvalDecisionNote"),
        },
      });
      note.value = this.approvalDecisionNotes.get(approval.id) ?? "";
      note.addEventListener("input", () => {
        this.approvalDecisionNotes.set(approval.id, note.value);
      });
      decisionForm = el(
        "div",
        { cls: "prood-approval-decision" },
        note,
        el(
          "div",
          { cls: "prood-workbench-row" },
          el("button", {
            cls: "prood-btn-primary prood-btn-compact",
            text: t("taskPane.approvalApprove"),
            disabled: busy,
            attrs: { "data-task-pane-approval-approve": approval.id },
            on: {
              click: () => void this.decideApproval(approval, "approved"),
            },
          }),
          el("button", {
            cls: "prood-btn-danger prood-btn-compact",
            text: t("taskPane.approvalReject"),
            disabled: busy,
            attrs: { "data-task-pane-approval-reject": approval.id },
            on: {
              click: () => void this.decideApproval(approval, "rejected"),
            },
          }),
        ),
      );
    }
    return el(
      "article",
      {
        cls: "prood-approval-item",
        attrs: {
          "data-task-pane-approval-id": approval.id,
          "data-task-pane-approval-status": approval.status,
        },
      },
      el(
        "div",
        { cls: "prood-comment-head" },
        el("span", {
          cls: `prood-approval-badge is-${approval.status}`,
          text: this.approvalStatusLabel(approval),
        }),
        el("span", {
          cls: "prood-count",
          text: t("taskPane.approvalRequester", {
            name: approval.requestedByDisplayName ?? approval.requestedBy,
          }),
        }),
      ),
      el("p", {
        cls: "prood-count",
        text: approval.approverUserId
          ? t("taskPane.approvalApproverLabel", {
              name: approval.approverDisplayName ?? approval.approverUserId,
            })
          : t("taskPane.approvalAnyApproverLabel"),
      }),
      approval.requestNote
        ? el("p", {
            cls: "prood-comment-body",
            text: t("taskPane.approvalRequestNote", {
              note: approval.requestNote,
            }),
          })
        : null,
      approval.decisionNote
        ? el("p", {
            cls: "prood-comment-body",
            text: t("taskPane.approvalDecisionNoteLabel", {
              note: approval.decisionNote,
            }),
          })
        : null,
      approval.decidedAt && approval.decidedBy
        ? el("p", {
            cls: "prood-count",
            text: t("taskPane.approvalDecided", {
              name: approval.decidedByDisplayName ?? approval.decidedBy,
              date: formatPaneDateTime(this.host.opts.i18n, approval.decidedAt),
            }),
          })
        : null,
      decisionForm,
      cancel
        ? el("button", {
            cls: "prood-btn-secondary prood-btn-compact",
            text: t("taskPane.approvalCancel"),
            disabled: busy,
            attrs: { "data-task-pane-approval-cancel": approval.id },
            on: { click: () => void this.cancelApproval(approval) },
          })
        : null,
    );
  }

  private renderApprovalForm(): HTMLElement {
    const t = this.host.t;
    const select = el("select", {
      id: "prood-task-pane-approval-approver",
      cls: "prood-select",
      attrs: {
        "data-task-pane-approval-approver": true,
        "aria-label": t("taskPane.approvalApprover"),
      },
    });
    select.append(
      el("option", {
        val: "",
        text: t("taskPane.approvalAnyApprover"),
        selected: this.approvalApproverDraft === "",
      }),
    );
    select.value = this.approvalApproverDraft;
    select.addEventListener("change", () => {
      this.approvalApproverDraft = select.value;
    });
    const projectId = this.host.getProject().id;
    void loadProjectMembersCached(projectId).then((members) => {
      if (
        this.host.isDestroyed() ||
        select !==
          this.host.element.querySelector("[data-task-pane-approval-approver]")
      ) {
        return;
      }
      const options: HTMLOptionElement[] = [
        el("option", {
          val: "",
          text: t("taskPane.approvalAnyApprover"),
          selected: this.approvalApproverDraft === "",
        }),
      ];
      for (const member of members) {
        if (
          member.effectiveRole !== "admin" &&
          member.effectiveRole !== "member"
        ) {
          continue;
        }
        options.push(
          el("option", {
            val: member.userId,
            text: `${member.displayName} (${member.email})`,
            selected: member.userId === this.approvalApproverDraft,
          }),
        );
      }
      if (
        this.approvalApproverDraft !== "" &&
        !options.some((option) => option.value === this.approvalApproverDraft)
      ) {
        options.push(
          el("option", {
            val: this.approvalApproverDraft,
            text: this.approvalApproverDraft,
            selected: true,
          }),
        );
      }
      select.replaceChildren(...options);
      select.value = this.approvalApproverDraft;
    });
    const note = el("textarea", {
      cls: "prood-input",
      val: this.approvalNoteDraft,
      disabled: this.approvalRequesting,
      placeholder: t("taskPane.approvalNote"),
      attrs: {
        rows: 2,
        "data-task-pane-approval-note": true,
        "aria-label": t("taskPane.approvalNote"),
      },
    });
    note.value = this.approvalNoteDraft;
    note.addEventListener("input", () => {
      this.approvalNoteDraft = note.value;
    });
    const submit = el("button", {
      type: "submit",
      cls: "prood-btn-primary prood-btn-compact",
      text: this.approvalRequesting
        ? t("taskPane.approvalRequesting")
        : t("taskPane.approvalRequest"),
      disabled: this.approvalRequesting,
      attrs: { "data-task-pane-approval-request-submit": true },
    });
    return el(
      "form",
      {
        cls: "prood-approval-request",
        attrs: { "data-task-pane-approval-request": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            void this.submitApprovalRequest();
          },
        },
      },
      fieldGroup(
        "prood-task-pane-approval-approver",
        t("taskPane.approvalApprover"),
        select,
      ),
      note,
      submit,
    );
  }

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-approvals]");
    if (!hostEl) return;
    const t = this.host.t;
    const nodes: Array<Node | null> = [];
    if (this.approvalError) {
      nodes.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-approvals-error": true },
          text: this.approvalError,
        }),
      );
    }
    if (this.approvalNotice) {
      nodes.push(
        el("p", {
          cls: "prood-notice",
          attrs: { "data-task-pane-approvals-notice": true },
          text: this.approvalNotice,
        }),
      );
    }
    if (!this.approvalsLoaded) {
      nodes.push(el("p", { cls: "prood-count", text: t("auth.loading") }));
    } else if (this.approvals.length === 0) {
      nodes.push(
        el("p", { cls: "prood-count", text: t("taskPane.approvalsEmpty") }),
      );
    } else {
      for (const approval of this.approvals) {
        nodes.push(this.renderApprovalCard(approval));
      }
    }
    if (this.host.canWrite() && !this.host.isDeleted()) {
      nodes.push(this.renderApprovalForm());
    }
    hostEl.replaceChildren(...nodes.filter((node): node is Node => node !== null));
    const pending = this.approvals.some((item) => item.status === "pending");
    if (this.approvalError || (pending && !hostEl.hasAttribute("data-needs-action"))) {
      hostEl.closest("details")?.setAttribute("open", "");
    }
    hostEl.toggleAttribute("data-needs-action", pending);
    this.host.onSectionMetaChanged?.();
  }

  private async submitApprovalRequest(): Promise<void> {
    if (
      !this.host.canWrite() ||
      this.host.isDeleted() ||
      this.approvalRequesting
    ) {
      return;
    }
    const approverSelect = this.host.element.querySelector<HTMLSelectElement>(
      "[data-task-pane-approval-approver]",
    );
    const noteInput = this.host.element.querySelector<HTMLTextAreaElement>(
      "[data-task-pane-approval-note]",
    );
    const approverDraft = approverSelect?.value ?? this.approvalApproverDraft;
    const noteDraft = noteInput?.value ?? this.approvalNoteDraft;
    this.approvalRequesting = true;
    this.approvalError = "";
    this.approvalNotice = "";
    this.render();
    const payload = {
      approverUserId: approverDraft ? (approverDraft as UserId) : null,
      ...(noteDraft.trim() !== "" ? { note: noteDraft.trim() } : {}),
    };
    const signature = JSON.stringify([this.host.opts.taskId, payload]);
    if (this.pendingSubmission?.signature !== signature) {
      this.pendingSubmission = {
        signature,
        key: idempotencyKey() ?? `approval_${Date.now()}_${Math.random().toString(36).slice(2)}`,
      };
    }
    const res = await requestTaskApproval(this.host.opts.taskId, {
      ...payload, idempotencyKey: this.pendingSubmission.key,
    });
    if (this.host.isDestroyed()) return;
    this.approvalRequesting = false;
    this.host.onMutationSettled?.();
    if (!res.ok) {
      this.approvalError = this.host.t("taskPane.approvalRequestError");
      this.render();
      return;
    }
    this.pendingSubmission = undefined;
    this.approvalApproverDraft = "";
    this.approvalNoteDraft = "";
    this.approvalNotice = this.host.t("taskPane.approvalRequested");
    void this.load();
    this.host.refreshTimeline();
  }

  private async decideApproval(
    approval: TaskApprovalDto,
    decision: "approved" | "rejected",
  ): Promise<void> {
    if (
      this.approvalBusyId !== null ||
      !this.canDecideApproval(approval)
    ) {
      return;
    }
    const noteInput = this.host.element.querySelector<HTMLInputElement>(
      `[data-task-pane-approval-decision-note="${approval.id}"]`,
    );
    const note = (
      noteInput?.value ??
      this.approvalDecisionNotes.get(approval.id) ??
      ""
    ).trim();
    this.approvalBusyId = approval.id;
    this.approvalError = "";
    this.approvalNotice = "";
    this.render();
    const res = await decideTaskApproval(this.host.opts.taskId, approval.id, {
      decision,
      ...(note !== "" ? { note } : {}),
      expectedVersion: approval.version,
    });
    if (this.host.isDestroyed()) return;
    this.approvalBusyId = null;
    this.host.onMutationSettled?.();
    if (!res.ok) {
      if (res.status === 409) {
        this.approvalError = this.host.t("taskPane.approvalConflict");
        this.render();
        void this.load();
      } else {
        this.approvalError = this.host.t("taskPane.approvalDecideError");
        this.render();
      }
      return;
    }
    this.approvalDecisionNotes.delete(approval.id);
    void this.load();
    this.host.refreshTimeline();
  }

  private async cancelApproval(approval: TaskApprovalDto): Promise<void> {
    if (
      this.approvalBusyId !== null ||
      !this.canCancelApproval(approval)
    ) {
      return;
    }
    this.approvalBusyId = approval.id;
    this.approvalError = "";
    this.approvalNotice = "";
    this.render();
    const res = await cancelTaskApproval(
      this.host.opts.taskId,
      approval.id,
      approval.version,
    );
    if (this.host.isDestroyed()) return;
    this.approvalBusyId = null;
    this.host.onMutationSettled?.();
    if (!res.ok) {
      this.approvalError =
        res.status === 409
          ? this.host.t("taskPane.approvalConflict")
          : this.host.t("taskPane.approvalCancelError");
      this.render();
      if (res.status === 409) void this.load();
      return;
    }
    this.approvalDecisionNotes.delete(approval.id);
    void this.load();
    this.host.refreshTimeline();
  }
}
