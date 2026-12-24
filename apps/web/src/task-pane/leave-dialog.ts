import { el } from "../dom.js";
import type { I18nInstance, MessageKey } from "../i18n/messages.js";

const actions = {
  close: { save: "taskPane.leave.save", discard: "taskPane.leave.discard", keep: "taskPane.leave.keep" },
  task: { save: "taskPane.leave.saveAndNavigate", discard: "taskPane.leave.discardAndNavigate", keep: "taskPane.leave.keepAndNavigate" },
  history: { save: "taskPane.leave.saveAndLeave", discard: "taskPane.leave.discardAndLeave", keep: "taskPane.leave.keepAndLeave" },
  signout: { save: "taskPane.leave.saveAndSignOut", discard: "taskPane.leave.discardAndSignOut", keep: null },
} as const;
export type TaskPaneLeaveDestination = keyof typeof actions;
export type TaskPaneBusyNotice = "taskPane.leave.busy" | "taskPane.moveBusy";

interface LeaveDialogOptions {
  t: I18nInstance["t"];
  pane: HTMLElement;
  destination: TaskPaneLeaveDestination;
  canSave: boolean;
  canKeepComment: boolean;
  hasComment: boolean;
  hasOtherChanges: boolean;
  previousDraft?: boolean;
  discardComment(): void;
  save(): Promise<boolean>;
  keepComment(): void;
  focusPane(): void;
}

function openTaskPaneLeaveDialog(options: LeaveDialogOptions): {
  result: Promise<boolean>;
  cancel: () => void;
} {
  const { t } = options;
  const labels = actions[options.destination];
  const signOut = options.destination === "signout";
  const document = options.pane.ownerDocument;
  let returnFocus = document.activeElement;
  while (returnFocus?.shadowRoot?.activeElement) {
    returnFocus = returnFocus.shadowRoot.activeElement;
  }
  let resolve: (allowed: boolean) => void;
  const result = new Promise<boolean>((done) => { resolve = done; });
  let saving = false;
  const finish = (allowed: boolean) => {
    if (!dialog.isConnected) return;
    dialog.close();
    dialog.remove();
    if (!allowed) {
      if (returnFocus instanceof HTMLElement && returnFocus.isConnected &&
          returnFocus !== document.body) {
        returnFocus.focus({ preventScroll: true });
      } else {
        options.focusPane();
      }
    }
    resolve(allowed);
  };
  const continueButton = el("button", {
    type: "button", cls: "prood-btn-secondary",
    attrs: { "data-task-pane-leave-continue": true, autofocus: true },
    text: t("taskPane.leave.continue"), on: { click: () => finish(false) },
  });
  const discardButton = el("button", {
    type: "button", cls: "prood-btn-danger",
    attrs: { "data-task-pane-leave-discard": true },
    text: t(options.previousDraft && !signOut ? "taskPane.quick.discardHistory" : labels.discard),
    on: { click: () => { options.discardComment(); finish(true); } },
  });
  const keepButton = labels.keep && options.canKeepComment && !options.hasOtherChanges ? el("button", {
    type: "button", cls: "prood-btn-secondary",
    attrs: { "data-task-pane-leave-keep-comment": true },
    text: t(labels.keep),
    on: { click: () => { options.keepComment(); finish(true); } },
  }) : null;
  const status = el("p", { attrs: { role: "status", "data-task-pane-leave-error": true } });
  const saveButton = options.canSave ? el("button", {
    type: "button", cls: "prood-btn-primary",
    attrs: { "data-task-pane-leave-save": true },
    text: t(labels.save),
    on: { click: async () => {
      if (saving) return;
      saving = true;
      dialog.setAttribute("aria-busy", "true");
      for (const button of dialog.querySelectorAll("button")) button.disabled = true;
      status.textContent = t("taskPane.saving");
      const saved = await options.save().catch(() => false);
      if (!dialog.isConnected) return;
      if (saved) {
        if (options.canKeepComment) options.keepComment();
        finish(true);
        return;
      }
      saving = false;
      dialog.removeAttribute("aria-busy");
      status.textContent = t("taskPane.leave.saveFailed");
      for (const button of dialog.querySelectorAll("button")) button.disabled = false;
      continueButton.focus();
    } },
  }) : null;
  const dialog = el("dialog", {
    cls: "prood-task-pane-leave-dialog",
    attrs: {
      "data-task-pane-leave-dialog": true,
      "aria-labelledby": "task-pane-leave-title",
      "aria-describedby": "task-pane-leave-description",
    },
  },
    el("h2", { attrs: { id: "task-pane-leave-title" }, text: t("taskPane.leave.title") }),
    el("p", { cls: "prood-task-pane-leave-description", attrs: { id: "task-pane-leave-description" },
      text: t(signOut ? "taskPane.leave.signOutDrafts" : options.canKeepComment && options.canSave
        ? "taskPane.leave.saveWithComment"
        : options.hasComment ? "taskPane.leave.comment" : "taskPane.leave.description") }),
    options.previousDraft ? el("p", { text: t("taskPane.quick.historyWarning") }) : null,
    status,
    el("div", { cls: "prood-task-pane-leave-actions" }, continueButton, keepButton, saveButton, discardButton),
  );
  dialog.addEventListener("cancel", (event) => {
    event.preventDefault();
    if (!saving) finish(false);
  });
  options.pane.after(dialog);
  dialog.showModal();
  continueButton.focus();
  return { result, cancel: () => finish(false) };
}

interface DraftSection {
  hasUnsavedChanges(): boolean;
  hasPendingMutation(): boolean;
}

interface SaveableSection extends DraftSection {
  saveDraftForLeave(): Promise<boolean>;
}

interface LeaveGuardOptions {
  pane: HTMLElement;
  t: I18nInstance["t"];
  form: SaveableSection;
  saveableSections: SaveableSection[];
  explicitActions: DraftSection[];
  pendingMutations: Pick<DraftSection, "hasPendingMutation">[];
  discardComment?: () => void;
  comments: DraftSection & {
    hasEditedCommentDraft(): boolean;
    prepareKeepDraft(): (() => void) | null;
  };
  isComposing(): boolean;
  canWrite(): boolean;
  canSave(): boolean;
  renderBanners(): void;
  focusPane(): void;
}

export class TaskPaneLeaveGuard {
  private dialog: ReturnType<typeof openTaskPaneLeaveDialog> | null = null;
  private busyNotice: TaskPaneBusyNotice | null = null;
  private readonly saveable: SaveableSection[];
  private readonly sections: DraftSection[];

  constructor(private readonly options: LeaveGuardOptions) {
    this.saveable = [options.form, ...options.saveableSections];
    this.sections = [...this.saveable, ...options.explicitActions, options.comments];
  }

  destroy(): void {
    this.busyNotice = null;
    this.dialog?.cancel();
  }

  hasUnsavedChanges(): boolean {
    return this.sections.some((section) => section.hasUnsavedChanges());
  }

  blocksNavigation(): boolean {
    return this.hasUnsavedChanges() || this.hasPendingMutation() || this.options.isComposing();
  }

  hasPendingMutation(): boolean {
    return this.sections.some((section) => section.hasPendingMutation()) ||
      this.options.pendingMutations.some((operation) => operation.hasPendingMutation());
  }

  getMoveBlockReason(): MessageKey | null {
    const { comments, saveableSections, explicitActions, isComposing } = this.options;
    if (this.hasPendingMutation() || isComposing()) return "taskPane.moveBusy";
    if (comments.hasUnsavedChanges()) return "taskPane.moveCommentDraft";
    if ([...saveableSections, ...explicitActions].some((section) => section.hasUnsavedChanges())) {
      return "taskPane.moveSectionDraft";
    }
    return null;
  }

  getBusyNotice(): string | undefined {
    if (this.busyNotice) return this.options.t(this.busyNotice);
  }

  notifyBusy(key: TaskPaneBusyNotice = "taskPane.leave.busy"): void {
    this.busyNotice = key;
    this.options.renderBanners();
  }

  onMutationSettled(): void {
    if (!this.busyNotice || this.hasPendingMutation() || this.options.isComposing()) return;
    this.busyNotice = null;
    this.options.renderBanners();
  }

  canSuspend(): boolean {
    const { saveableSections, explicitActions, comments, isComposing } = this.options;
    return !this.dialog && !isComposing() && !this.hasPendingMutation() &&
      ![...saveableSections, ...explicitActions].some(section => section.hasUnsavedChanges()) &&
      (!comments.hasUnsavedChanges() || comments.prepareKeepDraft() !== null);
  }

  canChangeView(): boolean {
    if (this.dialog || this.options.isComposing()) return false;
    if (this.hasPendingMutation()) {
      this.notifyBusy();
      return false;
    }
    return true;
  }

  confirm(destination: TaskPaneLeaveDestination, previousDraft = false): Promise<boolean> | null {
    const options = this.options;
    if (!this.canChangeView()) return Promise.resolve(false);
    if (!previousDraft && !this.hasUnsavedChanges()) return null;

    const saveableChanges = this.saveable.some((section) => section.hasUnsavedChanges());
    const explicitActions = options.explicitActions.some((section) => section.hasUnsavedChanges()) ||
      options.comments.hasEditedCommentDraft();
    const hasComment = options.comments.hasUnsavedChanges();
    // Session drafts are cleared only after sign-out succeeds.
    const keepComment = destination === "signout" ? null : options.comments.prepareKeepDraft();
    const canKeepComment = keepComment !== null;
    const dialog = openTaskPaneLeaveDialog({
      t: options.t,
      pane: options.pane,
      destination,
      previousDraft,
      discardComment: () => { if (destination !== "signout") options.discardComment?.(); },
      canSave: !previousDraft && options.canWrite() && options.canSave() &&
        saveableChanges && !explicitActions && (!hasComment || canKeepComment),
      canKeepComment: !previousDraft && canKeepComment,
      hasComment,
      hasOtherChanges: saveableChanges || explicitActions,
      save: () => this.saveChanges(),
      keepComment: () => keepComment?.(),
      focusPane: () => options.focusPane(),
    });
    this.dialog = dialog;
    return dialog.result.finally(() => { this.dialog = null; });
  }

  private async saveChanges(): Promise<boolean> {
    for (const section of this.saveable) {
      if (!this.options.canWrite()) return false;
      if (section.hasUnsavedChanges() && !await section.saveDraftForLeave()) return false;
    }
    return this.options.canWrite();
  }
}
