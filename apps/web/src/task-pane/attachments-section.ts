import type { AttachmentDto } from "@prood/contracts";
import type { AttachmentId } from "@prood/domain";
import { el } from "../dom.js";
import {
  deleteAttachment,
  listTaskAttachments,
  uploadAttachment,
} from "../task-api.js";
import { idempotencyKey, type TaskPaneSectionHost } from "./types.js";

/** Manages task attachment list, file upload slot, and attachment deletion. */
export class TaskPaneAttachmentsSection {
  private attachments: AttachmentDto[] = [];
  private attachmentsLoaded = false;
  private attachmentsSeq = 0;
  private uploadingAttachment = false;
  private deletingAttachmentIds = new Set<AttachmentId>();
  private attachmentNotice = "";
  private attachmentError = "";

  constructor(private readonly host: TaskPaneSectionHost) {}

  async load(): Promise<void> {
    if (!this.host.getState()) return;
    const seq = ++this.attachmentsSeq;
    const res = await listTaskAttachments(this.host.opts.taskId);
    if (
      this.host.isDestroyed() ||
      !this.host.getState() ||
      seq !== this.attachmentsSeq
    ) {
      return;
    }
    if (res.ok) {
      this.attachmentsLoaded = true;
      this.attachments = res.data.attachments;
    } else if (!this.attachmentsLoaded) {
      this.attachmentsLoaded = true;
      this.attachments = [];
    }
    this.render();
  }

  renderUploadSlot(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector(
      "[data-task-pane-attachment-upload]",
    );
    if (!hostEl) return;
    if (!this.host.canWrite() || this.host.isDeleted()) {
      hostEl.replaceChildren();
      return;
    }
    const t = this.host.t;
    const fileInput = el("input", {
      type: "file",
      disabled: this.uploadingAttachment || this.host.isDeleted(),
      attrs: {
        "data-task-pane-attachment-input": true,
        "aria-label": t("taskPane.uploadAttachment"),
      },
    });
    fileInput.addEventListener("change", () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      fileInput.value = "";
      void this.handleAttachmentUpload(file);
    });
    hostEl.replaceChildren(
      el(
        "div",
        { cls: "prood-attachment-upload" },
        el(
          "label",
          { cls: "prood-pane-file", attrs: { title: t("taskPane.uploadAttachment") } },
          fileInput,
          el("span", { text: "＋ " + t("taskPane.attach") }),
        ),
        this.uploadingAttachment
          ? el("span", {
              cls: "prood-count",
              text: t("taskPane.uploadingAttachment"),
            })
          : null,
      ),
    );
  }

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-attachments]");
    if (!hostEl) return;
    const t = this.host.t;
    const canWrite = this.host.canWrite();
    const deleted = this.host.isDeleted();
    const children: Array<Node | null> = [];
    if (this.attachmentNotice) {
      children.push(
        el("p", {
          cls: "prood-notice",
          attrs: { "data-task-pane-attachment-notice": true },
          text: this.attachmentNotice,
        }),
      );
    }
    if (this.attachmentError) {
      children.push(
        el("p", {
          cls: "prood-error",
          attrs: { role: "alert", "data-task-pane-attachment-error": true },
          text: this.attachmentError,
        }),
      );
    }
    if (!this.attachmentsLoaded) {
      hostEl.replaceChildren(...children.filter((n): n is Node => n !== null));
      return;
    }
    if (this.attachments.length === 0) {
      children.push(
        el("p", { cls: "prood-count", text: t("taskPane.attachmentsEmpty") }),
      );
      hostEl.replaceChildren(...children.filter((n): n is Node => n !== null));
      return;
    }
    for (const attachment of this.attachments) {
      const thumb = attachment.isInlineImage
        ? el("img", {
            cls: "prood-attachment-thumb",
            attrs: {
              src: attachment.url,
              alt: attachment.filename,
              loading: "lazy",
              "data-attachment-image": attachment.id,
            },
          })
        : null;
      const downloadLink = el("a", {
        cls: "prood-btn-secondary prood-btn-compact",
        attrs: {
          href: attachment.url,
          download: attachment.filename,
          "data-attachment-download": attachment.id,
        },
        text: t("taskPane.attachmentDownload"),
      });
      const removeButton =
        canWrite && !deleted
          ? el("button", {
              type: "button",
              cls: "prood-btn-danger prood-btn-compact",
              disabled: this.deletingAttachmentIds.has(attachment.id),
              attrs: { "data-attachment-delete": attachment.id },
              text: t("taskPane.attachmentDelete"),
              on: { click: () => void this.handleAttachmentDelete(attachment) },
            })
          : null;
      children.push(
        el(
          "div",
          {
            cls: "prood-attachment-item",
            attrs: { "data-attachment-id": attachment.id },
          },
          thumb,
          el(
            "div",
            { cls: "prood-attachment-meta" },
            el("span", {
              cls: "prood-attachment-name",
              text: attachment.filename,
            }),
            el(
              "div",
              { cls: "prood-attachment-actions" },
              downloadLink,
              removeButton,
            ),
          ),
        ),
      );
    }
    hostEl.replaceChildren(...children.filter((n): n is Node => n !== null));
  }

  private async handleAttachmentUpload(file: File): Promise<void> {
    const state = this.host.getState();
    if (
      !state ||
      this.uploadingAttachment ||
      !this.host.canWrite() ||
      this.host.isDeleted()
    ) {
      return;
    }
    const t = this.host.t;
    this.uploadingAttachment = true;
    this.attachmentError = "";
    this.attachmentNotice = "";
    this.render();
    this.renderUploadSlot();

    const uploadKey =
      idempotencyKey() ??
      `${Date.now()}-${Math.random().toString(36).slice(2)}`;

    const res = await uploadAttachment({
      workspaceId: state.task.workspaceId,
      ownerType: "task",
      ownerId: state.task.id,
      file,
      idempotencyKey: uploadKey,
    });
    if (this.host.isDestroyed()) return;
    this.uploadingAttachment = false;
    if (!res.ok) {
      this.attachmentError =
        res.code === "UNSUPPORTED_MEDIA_TYPE"
          ? t("taskPane.attachmentUnsupported")
          : res.code === "PAYLOAD_TOO_LARGE"
            ? t("taskPane.attachmentTooLarge")
            : t("taskPane.attachmentError");
      this.render();
      this.renderUploadSlot();
      return;
    }
    // Invalidate any earlier in-flight initial list GET so a stale snapshot
    // cannot overwrite the newly uploaded attachment, then reconcile with server.
    this.attachmentsSeq += 1;
    this.attachmentNotice = t("taskPane.attachmentUploaded");
    this.attachmentsLoaded = true;
    this.attachments = [
      ...this.attachments.filter((item) => item.id !== res.data.attachment.id),
      res.data.attachment,
    ];
    this.render();
    this.renderUploadSlot();
    void this.load();
  }

  private async handleAttachmentDelete(attachment: AttachmentDto): Promise<void> {
    if (
      !this.host.canWrite() ||
      this.host.isDeleted() ||
      this.deletingAttachmentIds.has(attachment.id)
    ) {
      return;
    }
    this.deletingAttachmentIds.add(attachment.id);
    this.attachmentError = "";
    this.attachmentNotice = "";
    this.render();
    try {
      const res = await deleteAttachment(
        attachment.id,
        attachment.version,
        idempotencyKey(),
      );
      this.deletingAttachmentIds.delete(attachment.id);
      if (this.host.isDestroyed()) return;
      if (!res.ok) {
        this.attachmentError = this.host.t("taskPane.attachmentError");
        this.render();
        return;
      }
      this.attachmentsSeq += 1;
      this.attachmentNotice = this.host.t("taskPane.attachmentDeleted");
      this.attachments = this.attachments.filter(
        (item) => item.id !== attachment.id,
      );
      this.render();
      void this.load();
    } finally {
      if (
        this.deletingAttachmentIds.delete(attachment.id) &&
        !this.host.isDestroyed()
      ) {
        this.render();
      }
    }
  }
}
