import type { AttachmentDto } from "@prood/contracts";
import type { AttachmentId } from "@prood/domain";
import type { AttachmentPreviewModalHandle } from "../attachment-preview-modal.js";
import { el } from "../dom.js";
import {
  deleteAttachment,
  listTaskAttachments,
  restoreAttachment,
  uploadAttachment,
} from "../task-api.js";
import { idempotencyKey, type TaskPaneSectionHost } from "./types.js";

/** Manages task attachment list, file upload slot, and attachment deletion. */
export class TaskPaneAttachmentsSection {
  private attachments: AttachmentDto[] = [];
  private attachmentsLoaded = false;
  private attachmentsSeq = 0;
  private uploadingAttachment = false;
  private editorUploads = 0;
  private deletingAttachmentIds = new Set<AttachmentId>();
  private lastDeletedAttachment: {
    id: AttachmentId;
    filename: string;
    version: number;
  } | null = null;
  private restoringAttachment = false;
  private attachmentNotice = "";
  private attachmentError = "";
  private activePreview: AttachmentPreviewModalHandle | null = null;
  private previewOpenSeq = 0;
  private readonly onExternalRefresh = (ev: Event): void => {
    const taskId = (ev as CustomEvent<{ taskId?: string }>).detail?.taskId;
    if (taskId && taskId === this.host.opts.taskId && !this.host.isDestroyed()) {
      void this.load();
    }
  };

  constructor(private readonly host: TaskPaneSectionHost) {
    if (typeof window !== "undefined") {
      window.addEventListener("prood:task-attachments-refresh", this.onExternalRefresh);
    }
  }

  destroy(): void {
    this.previewOpenSeq += 1;
    this.activePreview?.close();
    this.activePreview = null;
    if (typeof window !== "undefined") {
      window.removeEventListener("prood:task-attachments-refresh", this.onExternalRefresh);
    }
  }

  hasPendingMutation(): boolean {
    return this.uploadingAttachment || this.editorUploads > 0 ||
      this.deletingAttachmentIds.size > 0 || this.restoringAttachment;
  }

  readonly uploadFromEditor: typeof uploadAttachment = async (input) => {
    this.editorUploads += 1;
    try {
      return await uploadAttachment(input);
    } finally {
      this.editorUploads -= 1;
      if (!this.host.isDestroyed()) this.host.onMutationSettled?.();
    }
  };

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

  getCount(): number {
    return this.attachments.length;
  }

  render(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-attachments]");
    if (!hostEl) return;
    this.host.onSectionMetaChanged?.();
    const t = this.host.t;
    const canWrite = this.host.canWrite();
    const deleted = this.host.isDeleted();
    const children: Array<Node | null> = [];
    if (this.attachmentNotice) {
      const undoBtn =
        this.lastDeletedAttachment && canWrite && !deleted
          ? el("button", {
              type: "button",
              cls: "prood-btn-secondary prood-btn-compact",
              disabled: this.restoringAttachment,
              attrs: { "data-attachment-undo": this.lastDeletedAttachment.id },
              text: t("taskPane.attachmentUndo"),
              on: { click: () => void this.handleAttachmentUndo() },
            })
          : null;
      children.push(
        el(
          "div",
          {
            cls: "prood-notice prood-attachment-notice",
            attrs: {
              role: "status",
              "aria-live": "polite",
              "data-task-pane-attachment-notice": true,
            },
          },
          el("span", { text: this.attachmentNotice }),
          undoBtn,
        ),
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
      const isPdf = attachment.mimeType === "application/pdf";
      const canPreview = attachment.isInlineImage || isPdf;
      const thumb = attachment.isInlineImage
        ? el(
            "button",
            {
              type: "button",
              cls: "prood-attachment-thumb-btn",
              attrs: {
                "data-attachment-preview-thumb": attachment.id,
                "aria-label": `${t("taskPane.attachmentPreview")}: ${attachment.filename}`,
              },
              on: {
                click: (ev) =>
                  void this.openPreview(
                    attachment,
                    ev.currentTarget as HTMLElement | null,
                  ),
              },
            },
            el("img", {
              cls: "prood-attachment-thumb",
              attrs: {
                src: attachment.url,
                alt: attachment.filename,
                loading: "lazy",
                "data-attachment-image": attachment.id,
              },
            }),
          )
        : null;
      const previewBtn = canPreview
        ? el("button", {
            type: "button",
            cls: "prood-btn-secondary prood-btn-compact",
            attrs: { "data-attachment-preview": attachment.id },
            text: t("taskPane.attachmentPreview"),
            on: {
              click: (ev) =>
                void this.openPreview(
                  attachment,
                  ev.currentTarget as HTMLElement | null,
                ),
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
              previewBtn,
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
    this.lastDeletedAttachment = null;
    this.attachmentError = "";
    this.attachmentNotice = "";
    try {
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
      if (!res.ok) {
        this.attachmentError =
          res.code === "UNSUPPORTED_MEDIA_TYPE"
            ? t("taskPane.attachmentUnsupported")
            : res.code === "PAYLOAD_TOO_LARGE"
              ? t("taskPane.attachmentTooLarge")
              : t("taskPane.attachmentError");
        return;
      }
      // Invalidate any earlier initial GET before reconciling with the server.
      this.attachmentsSeq += 1;
      this.attachmentNotice = t("taskPane.attachmentUploaded");
      this.attachmentsLoaded = true;
      this.attachments = [
        ...this.attachments.filter((item) => item.id !== res.data.attachment.id),
        res.data.attachment,
      ];
      this.dispatchFilesRefresh();
      void this.load();
    } catch {
      if (!this.host.isDestroyed()) this.attachmentError = t("taskPane.attachmentError");
    } finally {
      this.uploadingAttachment = false;
      if (!this.host.isDestroyed()) {
        this.host.onMutationSettled?.();
        this.render();
        this.renderUploadSlot();
      }
    }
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
    try {
      this.render();
      const res = await deleteAttachment(
        attachment.id,
        attachment.version,
        idempotencyKey(),
      );
      if (this.host.isDestroyed()) return;
      if (!res.ok) {
        this.attachmentError = this.host.t("taskPane.attachmentError");
        return;
      }
      this.attachmentsSeq += 1;
      this.lastDeletedAttachment = {
        id: res.data.attachmentId,
        filename: attachment.filename,
        version: res.data.version,
      };
      this.attachmentNotice = this.host.t("taskPane.attachmentDeleted");
      this.attachments = this.attachments.filter(
        (item) => item.id !== attachment.id,
      );
      this.dispatchFilesRefresh();
      void this.load();
    } catch {
      if (!this.host.isDestroyed()) this.attachmentError = this.host.t("taskPane.attachmentError");
    } finally {
      this.deletingAttachmentIds.delete(attachment.id);
      if (!this.host.isDestroyed()) {
        this.host.onMutationSettled?.();
        this.render();
      }
    }
  }

  private async handleAttachmentUndo(): Promise<void> {
    const target = this.lastDeletedAttachment;
    if (
      !target ||
      !this.host.canWrite() ||
      this.host.isDeleted() ||
      this.restoringAttachment
    ) {
      return;
    }
    this.restoringAttachment = true;
    this.attachmentError = "";
    try {
      this.render();
      const res = await restoreAttachment(
        target.id,
        target.version,
        idempotencyKey(),
      );
      if (this.host.isDestroyed()) return;
      if (!res.ok) {
        this.attachmentError = this.host.t("taskPane.attachmentError");
        return;
      }
      this.attachmentsSeq += 1;
      this.lastDeletedAttachment = null;
      this.attachmentNotice = this.host.t("taskPane.attachmentRestored");
      this.attachments = [
        ...this.attachments.filter((item) => item.id !== res.data.attachment.id),
        res.data.attachment,
      ];
      this.dispatchFilesRefresh();
      void this.load();
    } catch {
      if (!this.host.isDestroyed()) this.attachmentError = this.host.t("taskPane.attachmentError");
    } finally {
      this.restoringAttachment = false;
      if (!this.host.isDestroyed()) {
        this.host.onMutationSettled?.();
        this.render();
      }
    }
  }

  private dispatchFilesRefresh(): void {
    if (typeof window === "undefined") return;
    try {
      window.dispatchEvent(new CustomEvent("prood:files-refresh"));
    } catch {
      // Ignore in restricted synthetic DOM environments.
    }
  }

  private async openPreview(
    attachment: AttachmentDto,
    opener: HTMLElement | null,
  ): Promise<void> {
    const seq = ++this.previewOpenSeq;
    this.activePreview?.close();
    this.activePreview = null;
    const previewable = this.attachments.filter(
      (item) => item.isInlineImage || item.mimeType === "application/pdf",
    );
    const initialIndex = previewable.findIndex((item) => item.id === attachment.id);
    const mod = await import("../attachment-preview-modal.js");
    if (this.host.isDestroyed() || seq !== this.previewOpenSeq) return;
    this.activePreview = mod.openAttachmentPreviewModal({
      items: (initialIndex >= 0 ? previewable : [attachment]).map((att) => ({
        attachment: att,
      })),
      initialIndex: Math.max(0, initialIndex),
      i18n: this.host.opts.i18n,
      opener,
    });
  }
}
