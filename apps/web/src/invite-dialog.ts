import type { WorkspaceId, WorkspaceRole } from "@prood/domain";
import { createWorkspaceInvitation } from "./admin-api.js";
import { createCopyControl } from "./clipboard.js";
import { el } from "./dom.js";
import { translateApiError, type I18nInstance } from "./i18n/messages.js";

export interface InviteDialogCallbacks {
  getContext: () => {
    workspaceId: WorkspaceId | null;
    role: WorkspaceRole | null;
    i18n: I18nInstance;
  };
  onInvitationCreated?: () => void;
}

/**
 * Lazy-loaded native modal dialog for issuing workspace invitations from the
 * Concept A sidebar without crowding the settings route (`UI-01` / `AC-34`).
 */
export class InviteModalController {
  readonly element: HTMLDialogElement;
  private titleEl: HTMLHeadingElement;
  private closeBtn: HTMLButtonElement;
  private emailLabelEl: HTMLSpanElement;
  private emailInput: HTMLInputElement;
  private roleLabelEl: HTMLSpanElement;
  private roleSelect: HTMLSelectElement;
  private submitBtn: HTMLButtonElement;
  private errorEl: HTMLParagraphElement;
  private resultEl: HTMLDivElement;
  private submitting = false;
  private requestSeq = 0;
  private callbacks: InviteDialogCallbacks;

  constructor(callbacks: InviteDialogCallbacks) {
    this.callbacks = callbacks;
    this.titleEl = el("h1", {
      id: "prood-invite-dialog-title",
      cls: "prood-view-subtitle",
    });
    this.closeBtn = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact",
      attrs: { "data-invite-close": true },
      on: { click: () => this.close() },
    });

    this.emailLabelEl = el("span", { cls: "prood-label" });
    this.emailInput = el("input", {
      id: "prood-invite-email",
      type: "email",
      cls: "prood-input",
      attrs: {
        required: true,
        autofocus: true,
        "data-invite-email": true,
      },
      on: {
        input: () => this.syncSubmitState(),
      },
    });

    this.roleLabelEl = el("span", { cls: "prood-label" });
    this.roleSelect = el("select", {
      id: "prood-invite-role",
      cls: "prood-select",
      attrs: { "data-invite-role": true },
    });

    this.submitBtn = el("button", {
      type: "submit",
      cls: "prood-btn-primary",
      attrs: { "data-invite-submit": true },
    });

    this.errorEl = el("p", {
      cls: "prood-auth-feedback",
      attrs: { role: "alert", "data-invite-error": true, hidden: true },
    });
    this.resultEl = el("div", {
      cls: "prood-invite-result",
      attrs: { role: "status", "data-invite-result": true, hidden: true },
    });

    const dialog = el(
      "dialog",
      {
        cls: "prood-invite-dialog",
        attrs: {
          closedby: "any",
          "aria-labelledby": "prood-invite-dialog-title",
          "data-invite-dialog": true,
        },
        on: {
          close: () => {
            dialog.returnValue = "";
            if (dialog.open) return;
            this.requestSeq += 1;
            this.submitting = false;
            this.syncSubmitState();
          },
        },
      },
      el("div", { cls: "prood-dialog-head" }, this.titleEl, this.closeBtn),
      el(
        "form",
        {
          cls: "prood-invite-modal-form",
          attrs: { "data-invite-form": true },
          on: {
            submit: (event) => {
              event.preventDefault();
              void this.submit();
            },
          },
        },
        el("label", { cls: "prood-field" }, this.emailLabelEl, this.emailInput),
        el("label", { cls: "prood-field" }, this.roleLabelEl, this.roleSelect),
        el("div", { cls: "prood-invite-actions" }, this.submitBtn),
      ),
      this.errorEl,
      this.resultEl,
    );

    if (
      typeof HTMLDialogElement !== "undefined" &&
      !("closedBy" in HTMLDialogElement.prototype)
    ) {
      let pressedOutside = false;
      const isOutside = (e: MouseEvent) => {
        const r = dialog.getBoundingClientRect();
        return (
          r.width > 0 &&
          (e.clientX < r.left ||
            e.clientX > r.right ||
            e.clientY < r.top ||
            e.clientY > r.bottom)
        );
      };
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = isOutside(e);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && isOutside(e)) this.close();
        pressedOutside = false;
      });
    }

    this.element = dialog;
    this.syncLabels();
  }

  private syncSubmitState(): void {
    const { role, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const canSubmit =
      role === "admin" &&
      !this.submitting &&
      this.emailInput.value.trim().length > 0;
    this.submitBtn.disabled = !canSubmit;
    this.submitBtn.textContent = this.submitting
      ? t("inviteModal.submitting")
      : t("inviteModal.submit");
  }

  syncLabels(): void {
    const { i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const currentRole =
      (this.roleSelect.value as WorkspaceRole | "") || "member";
    this.titleEl.textContent = t("inviteModal.title");
    this.closeBtn.textContent = t("action.close");
    this.emailLabelEl.textContent = t("inviteModal.emailLabel");
    this.emailInput.placeholder = t("inviteModal.emailPlaceholder");
    this.roleLabelEl.textContent = t("inviteModal.roleLabel");

    const roles: WorkspaceRole[] = ["member", "viewer", "admin"];
    this.roleSelect.innerHTML = "";
    for (const role of roles) {
      this.roleSelect.appendChild(
        el("option", {
          val: role,
          selected: role === currentRole,
          text: t(`role.${role}`),
        }),
      );
    }
    this.syncSubmitState();
  }

  open(): void {
    const { role } = this.callbacks.getContext();
    if (role !== "admin") return;
    this.errorEl.textContent = "";
    this.errorEl.hidden = true;
    this.syncLabels();
    if (!this.element.open) {
      if (typeof this.element.showModal === "function") {
        this.element.showModal();
      } else {
        this.element.setAttribute("open", "");
      }
    }
    this.emailInput.focus();
  }

  close(): void {
    this.requestSeq += 1;
    this.submitting = false;
    this.syncSubmitState();
    if (typeof this.element.close === "function") {
      this.element.close();
    } else {
      this.element.removeAttribute("open");
      this.element.returnValue = "";
    }
  }

  reset(): void {
    this.requestSeq += 1;
    this.submitting = false;
    this.emailInput.value = "";
    this.roleSelect.value = "member";
    this.errorEl.textContent = "";
    this.errorEl.hidden = true;
    this.resultEl.innerHTML = "";
    this.resultEl.hidden = true;
    this.syncLabels();
    if (this.element.open) {
      this.close();
    }
  }

  destroy(): void {
    this.reset();
    this.element.remove();
  }

  async submit(): Promise<void> {
    const { workspaceId, role, i18n } = this.callbacks.getContext();
    const { t } = i18n;
    const email = this.emailInput.value.trim();
    const targetRole = (this.roleSelect.value as WorkspaceRole) || "member";
    if (!workspaceId || role !== "admin" || !email || this.submitting) {
      return;
    }

    const seq = (this.requestSeq += 1);
    this.submitting = true;
    this.errorEl.textContent = "";
    this.errorEl.hidden = true;
    this.resultEl.innerHTML = "";
    this.resultEl.hidden = true;
    this.syncSubmitState();

    const res = await createWorkspaceInvitation(workspaceId, {
      email,
      role: targetRole,
    });
    const latest = this.callbacks.getContext();
    if (
      seq !== this.requestSeq ||
      latest.workspaceId !== workspaceId ||
      latest.role !== "admin"
    ) {
      return;
    }

    this.submitting = false;
    this.syncSubmitState();
    if (!res.ok) {
      this.errorEl.textContent = translateApiError(latest.i18n, res.messageKey);
      this.errorEl.hidden = false;
      return;
    }

    const token = res.data.token;
    const origin =
      typeof window !== "undefined" && window.location?.origin
        ? window.location.origin
        : "";
    const acceptUrl = `${origin}/invite?token=${encodeURIComponent(token)}`;
    const tokenCode = el("code", {
      id: "prood-invite-token-code",
      cls: "prood-mono",
      attrs: { "data-invite-token-value": true },
      text: token,
    });
    const linkCode = el("code", {
      id: "prood-invite-link-code",
      cls: "prood-mono",
      attrs: { "data-invite-link-value": true },
      text: acceptUrl,
    });

    this.emailInput.value = "";
    this.syncSubmitState();
    this.resultEl.innerHTML = "";
    this.resultEl.append(
      el("p", {
        cls: "prood-count",
        text: latest.i18n.t("inviteModal.createdNotice", { email }),
      }),
      el(
        "div",
        { cls: "prood-search-item-meta" },
        tokenCode,
        createCopyControl({
          targetId: tokenCode.id,
          buttonText: t("inviteModal.copyToken"),
          screenReaderSuffix: token,
          copyKind: "id",
        }),
      ),
      el(
        "div",
        { cls: "prood-search-item-meta" },
        linkCode,
        createCopyControl({
          targetId: linkCode.id,
          buttonText: t("inviteModal.copyLink"),
          screenReaderSuffix: acceptUrl,
          copyKind: "id",
        }),
      ),
    );
    this.resultEl.hidden = false;
    this.callbacks.onInvitationCreated?.();
  }
}
