import type { ProjectDto, TaskDto } from "@prood/contracts";
import { copyTextToClipboard, createCopyControl } from "../clipboard.js";
import { el } from "../dom.js";
import type { MessageKey } from "../i18n/messages.js";
import { isDialogEvent, isImeComposing } from "../ime.js";
import type { TaskPaneOptions, TaskPaneState } from "./types.js";

export interface TaskPaneHeaderHost {
  readonly element: HTMLElement;
  readonly opts: TaskPaneOptions;
  readonly t: (
    key: MessageKey,
    params?: Record<string, string | number>,
  ) => string;
  getProject(): ProjectDto;
  getState(): TaskPaneState | null;
  canWrite(): boolean;
  isDeleted(): boolean;
  isDestroyed(): boolean;
  isDraftDirty(): boolean;
  saveFailed(): boolean;
  isSaving(): boolean;
  isMoving(): boolean;
  isExpanded(): boolean;
  setExpanded(expanded: boolean): void;
  getDeleteArmed(): boolean;
  getConflictVersion(): number | null;
  hasRemoteUpdate(): boolean;
  getNotice(): string;
  getBusyNotice(): string | undefined;
  getError(): string;
  setNotice(message: string): void;
  setError(message: string): void;
  save(complete?: boolean): Promise<boolean>;
  discard(): void;
  reloadLatest(): Promise<void>;
  handleCopy(): void;
  handleDelete(button: HTMLButtonElement): void;
  openPlacementDialog(task: TaskDto): void;
}

/**
 * Manages the sticky TaskPane top bar: completion toggle, prev/next navigation,
 * full-screen expand, overflow menu (with keyboard & Escape handling), close
 * button, dirty/save bar, and status/conflict/error banners.
 */
export class TaskPaneHeaderController {
  private moreMenuOpen = false;
  private moreMenuCleanup: (() => void) | null = null;
  private syncCompletionFn?: () => void;

  constructor(private readonly host: TaskPaneHeaderHost) {}

  syncCompletion(): void {
    this.syncCompletionFn?.();
  }

  closeButton(): HTMLButtonElement {
    return el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-task-pane-icon-btn",
      attrs: {
        "data-task-pane-close": true,
        "aria-label": this.host.t("taskPane.close"),
      },
      text: "✕",
      on: {
        click: () => this.host.opts.onClose(),
      },
    });
  }

  updateNavigation(): void {
    for (const button of this.host.element.querySelectorAll<HTMLButtonElement>(
      "[data-task-pane-step]",
    )) {
      button.disabled = !this.host.opts.getAdjacentTask?.(
        Number(button.dataset.taskPaneStep),
      );
    }
    const position = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-position]",
    );
    if (position) this.syncPosition(position);
  }

  private syncPosition(element: HTMLElement): void {
    const position = this.host.opts.getNavigationPosition?.();
    element.hidden = !position;
    if (!position) return;
    element.textContent = `${position.current} / ${position.total}`;
    element.setAttribute("aria-label", this.host.t("taskPane.position", position));
  }

  private stepButton(direction: -1 | 1): HTMLButtonElement | null {
    if (!this.host.opts.getAdjacentTask) return null;
    const label = this.host.t(
      direction === -1 ? "taskPane.previousTask" : "taskPane.nextTask",
    );
    return el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-task-pane-icon-btn",
      attrs: {
        "data-task-pane-step": direction,
        "aria-label": label,
        title: label,
      },
      text: direction === -1 ? "↑" : "↓",
      disabled: !this.host.opts.getAdjacentTask(direction),
      on: {
        click: () => {
          const id = this.host.opts.getAdjacentTask?.(direction);
          if (id) this.host.opts.onOpenTask(id);
        },
      },
    });
  }

  versionEl(): HTMLElement {
    return el("span", {
      cls: "prood-badge",
      attrs: { "data-task-pane-version": true },
      text: this.host.t("taskPane.version", {
        version: this.host.getState()?.baseVersion ?? 0,
      }),
    });
  }

  private banner(
    attr: string,
    text: string,
    withReload: boolean,
  ): HTMLElement {
    const node = el("div", {
      cls: "prood-task-pane-banner",
      attrs: {
        "data-task-pane-banner": attr,
        ...(attr === "remote"
          ? { "data-task-pane-remote-update": "true" }
          : {}),
      },
      text,
    });
    if (withReload) {
      node.appendChild(
        el("button", {
          cls: "prood-btn-secondary prood-btn-compact",
          attrs: { "data-task-pane-reload-latest": true },
          text: this.host.t("taskPane.reloadLatest"),
          on: { click: () => void this.host.reloadLatest() },
        }),
      );
    }
    return node;
  }

  renderBanners(): void {
    if (typeof document === "undefined") return;
    const hostEl = this.host.element.querySelector("[data-task-pane-banners]");
    if (!hostEl) return;
    const banners: HTMLElement[] = [];
    const deleted = this.host.isDeleted();
    const conflictVersion = this.host.getConflictVersion();
    const remoteUpdate = this.host.hasRemoteUpdate();
    const error = this.host.getError();

    if (deleted) {
      banners.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-task-pane-deleted": true },
          text: this.host.t("taskPane.deleted"),
        }),
      );
    }
    if (!deleted && conflictVersion !== null) {
      banners.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert", "data-task-pane-conflict": true },
          text: this.host.t("taskPane.conflict", { version: conflictVersion }),
        }),
      );
      banners.push(this.banner("conflict-reload", "", true));
    } else if (!deleted && remoteUpdate) {
      banners.push(
        this.banner("remote", this.host.t("taskPane.remoteUpdate"), true),
      );
    }
    for (const notice of [this.host.getNotice(), this.host.getBusyNotice()]) {
      if (!notice) continue;
      banners.push(
        el("p", {
          cls: "prood-status-banner",
          attrs: { role: "status" },
          text: notice,
        }),
      );
    }
    if (error) {
      banners.push(
        el("p", {
          cls: "prood-auth-feedback",
          attrs: { role: "alert" },
          text: error,
        }),
      );
    }
    hostEl.replaceChildren(...banners);
  }

  syncVersion(): void {
    const badge = this.host.element.querySelector("[data-task-pane-version]");
    const state = this.host.getState();
    if (badge && state) badge.textContent = this.host.t("taskPane.version", { version: state.baseVersion });
  }

  syncDirtyBar(): void {
    const dirty = this.host.isDraftDirty();
    const showRecovery = dirty && this.host.saveFailed();
    const retry = this.host.element.querySelector<HTMLButtonElement>("[data-task-pane-save]");
    if (retry) {
      retry.hidden = this.host.getConflictVersion() !== null;
      retry.disabled = this.host.isSaving() || this.host.isMoving() || this.host.isDeleted() || !this.host.canWrite();
      retry.textContent = this.host.t(this.host.isSaving() ? "taskPane.saving" : "workbench.retry");
    }
    const canWrite = this.host.canWrite();
    const deleted = this.host.isDeleted();
    const dirtyBar = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-dirty-bar]",
    );
    if (dirtyBar) {
      dirtyBar.hidden = !showRecovery || !canWrite || deleted;
      dirtyBar.setAttribute("data-dirty", dirty ? "true" : "false");
    }
    const indicator = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-dirty-indicator]",
    );
    if (indicator) indicator.hidden = !showRecovery;
    const discardBtn = this.host.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-discard]",
    );
    if (discardBtn) {
      discardBtn.hidden = !showRecovery || !canWrite || deleted;
    }
  }

  private handleOverflowCopy(
    value: string,
    successKey: "taskPane.idCopied" | "taskPane.branchCopied",
  ): void {
    this.closeMoreMenu();
    void copyTextToClipboard(value).then((ok) => {
      if (this.host.isDestroyed()) return;
      if (ok) {
        this.host.setError("");
        this.host.setNotice(this.host.t(successKey));
      } else {
        this.host.setNotice("");
        this.host.setError(this.host.t("copy.failed"));
      }
      this.renderBanners();
    });
  }

  closeMoreMenu(refocusTrigger = false): void {
    const cleanup = this.moreMenuCleanup;
    this.moreMenuCleanup = null;
    cleanup?.();
    if (!this.moreMenuOpen) return;
    this.moreMenuOpen = false;
    const menu = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-more-menu]",
    );
    const trigger = this.host.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-more]",
    );
    if (menu) menu.hidden = true;
    if (trigger) {
      trigger.setAttribute("aria-expanded", "false");
      if (refocusTrigger) trigger.focus();
    }
  }

  private openMoreMenu(): void {
    if (this.host.isDestroyed() || this.moreMenuOpen) return;
    const menu = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-more-menu]",
    );
    const trigger = this.host.element.querySelector<HTMLButtonElement>(
      "[data-task-pane-more]",
    );
    if (!menu || !trigger) return;
    const compareButton = menu.querySelector<HTMLButtonElement>(
      "[data-task-pane-more-compare]",
    );
    if (compareButton) {
      compareButton.hidden = !this.host.opts.canCompare?.() || this.host.isExpanded();
      compareButton.textContent = this.host.t(
        this.host.opts.isComparing?.() ? "taskPane.stopComparing" : "taskPane.compare",
      );
    }
    this.moreMenuOpen = true;
    menu.hidden = false;
    trigger.setAttribute("aria-expanded", "true");
    const getItems = (): HTMLButtonElement[] =>
      Array.from(
        menu.querySelectorAll<HTMLButtonElement>(
          '[role="menuitem"]:not([disabled], [hidden])',
        ),
      );
    const initialItems = getItems();
    initialItems[0]?.focus();
    if (typeof document !== "undefined") {
      const anchor = trigger.closest(".prood-popover-anchor");
      const onPointerDown = (event: Event) => {
        const target = event.target as Node | null;
        if (target && anchor?.contains(target)) return;
        this.closeMoreMenu();
      };
      const onMenuKeyDown = (event: Event) => {
        const keyboard = event as KeyboardEvent;
        if (isImeComposing(keyboard)) return;
        const items = getItems();
        if (items.length === 0) return;
        const activeIdx = items.indexOf(
          document.activeElement as HTMLButtonElement,
        );
        if (keyboard.key === "ArrowDown") {
          keyboard.preventDefault();
          const nextIdx = activeIdx >= 0 ? (activeIdx + 1) % items.length : 0;
          items[nextIdx]?.focus();
        } else if (keyboard.key === "ArrowUp") {
          keyboard.preventDefault();
          const nextIdx = activeIdx > 0 ? activeIdx - 1 : items.length - 1;
          items[nextIdx]?.focus();
        } else if (keyboard.key === "Home") {
          keyboard.preventDefault();
          items[0]?.focus();
        } else if (keyboard.key === "End") {
          keyboard.preventDefault();
          items[items.length - 1]?.focus();
        } else if (keyboard.key === "Tab") {
          this.closeMoreMenu(false);
        }
      };
      const onKeyDown = (event: Event) => {
        const keyboard = event as KeyboardEvent;
        if (
          keyboard.key === "Escape" &&
          !isImeComposing(keyboard) &&
          !isDialogEvent(keyboard, menu)
        ) {
          keyboard.preventDefault();
          keyboard.stopPropagation();
          this.closeMoreMenu(true);
        }
      };
      menu.addEventListener("keydown", onMenuKeyDown);
      document.addEventListener("pointerdown", onPointerDown);
      document.addEventListener("keydown", onKeyDown, true);
      this.moreMenuCleanup = () => {
        menu.removeEventListener("keydown", onMenuKeyDown);
        document.removeEventListener("pointerdown", onPointerDown);
        document.removeEventListener("keydown", onKeyDown, true);
      };
    }
  }

  renderTopBar(input: {
    task: TaskDto;
    title: HTMLTextAreaElement;
    status: HTMLSelectElement;
    readOnly: boolean;
    fieldsLocked: boolean;
    isDoneStatus: (statusId: string) => boolean;
    isEffectivelyComplete: () => boolean;
    getCurrentStatusValue: () => string;
    hasCopyAction: boolean;
    hasMoveForm: boolean;
    hasDeleteAction: boolean;
  }): HTMLElement {
    const {
      task,
      title,
      status,
      readOnly,
      fieldsLocked,
      isDoneStatus,
      isEffectivelyComplete,
      getCurrentStatusValue,
      hasCopyAction,
      hasMoveForm,
      hasDeleteAction,
    } = input;
    const t = this.host.t;

    const completeToggle = el("button", {
      cls: "prood-btn-secondary prood-btn-compact prood-complete-pill",
      disabled: fieldsLocked || this.host.isSaving(),
      attrs: {
        "data-task-pane-complete-toggle": true,
        "data-completion-id": task.id,
      },
      on: {
        click: () => {
          if (
            this.host.isMoving() ||
            this.host.isSaving() ||
            this.host.isDeleted() ||
            !this.host.canWrite()
          ) {
            return;
          }
          if (task.approvalStatus === "pending") {
            const group = this.host.element.querySelector<HTMLDetailsElement>(
              '[data-pane-group="requests"]',
            );
            if (group) {
              group.open = true;
              group.querySelector("summary")?.focus();
            }
            return;
          }
          void this.host.save(!isEffectivelyComplete());
        },
      },
    });
    this.syncCompletionFn = () => {
      const done = isEffectivelyComplete();
      const approval = task.approvalStatus === "pending";
      const label = t(approval ? "complete.approval" : done ? "taskPane.markIncomplete" : "taskPane.markComplete");
      const reopen =
        done && isDoneStatus(getCurrentStatusValue()) && !approval
          ? [...this.host.getProject().statuses]
              .sort((a, b) => a.position - b.position)
              .find((s) => s.category !== "done")
          : null;
      completeToggle.title = reopen
        ? t("complete.backTo", { name: reopen.name })
        : label;
      completeToggle.setAttribute("aria-label", completeToggle.title);
      completeToggle.setAttribute("aria-pressed", String(done));
      completeToggle.textContent =
        done && !approval
          ? t("filter.completionCompleted")
          : label;
      completeToggle.classList.toggle("is-done", done);
      completeToggle.classList.toggle("is-completed", done);
      completeToggle.disabled =
        this.host.isMoving() ||
        this.host.isSaving() ||
        this.host.isDeleted() ||
        !this.host.canWrite();
    };
    this.syncCompletionFn();

    const canWrite = this.host.canWrite();
    const showRecovery = this.host.isDraftDirty() && this.host.saveFailed();
    const discardButton = canWrite
      ? el("button", {
          type: "button",
          cls: "prood-btn-secondary prood-btn-compact",
          disabled: fieldsLocked,
          attrs: {
            "data-task-pane-discard": true,
            ...(showRecovery && !readOnly ? {} : { hidden: true }),
          },
          text: t("taskPane.discard"),
          on: { click: () => this.host.discard() },
        })
      : null;

    const saveButton = canWrite
      ? el("button", {
          type: "button",
          cls: "prood-btn-primary prood-btn-compact",
          disabled: fieldsLocked || this.host.isSaving(),
          attrs: { "data-task-pane-save": true, hidden: this.host.getConflictVersion() !== null },
          text:
            this.host.isSaving() && !this.host.isMoving()
              ? t("taskPane.saving")
              : t("workbench.retry"),
          on: { click: () => void this.host.save() },
        })
      : null;

    const dirtyBar = el(
      "div",
      {
        cls: "prood-task-pane-dirty-bar",
        attrs: {
          "data-task-pane-dirty-bar": true,
          hidden: !showRecovery || readOnly,
          "data-dirty": String(this.host.isDraftDirty()),
        },
      },
      el("span", {
        cls: "prood-task-pane-dirty-label",
        attrs: {
          "data-task-pane-dirty-indicator": true,
          ...(showRecovery ? {} : { hidden: true }),
        },
        text: t("taskPane.autoSaveFailed"),
      }),
      el("div", { cls: "prood-task-pane-row" }, discardButton, saveButton),
    );

    const expanded = this.host.isExpanded();
    const expandButton = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-task-pane-icon-btn",
      attrs: {
        "data-task-pane-expand": true,
        "aria-pressed": expanded ? "true" : "false",
        "aria-label": t(expanded ? "taskPane.collapse" : "taskPane.expand"),
        title: t(expanded ? "taskPane.collapse" : "taskPane.expand"),
      },
      text: expanded ? "⤡" : "⤢",
      on: {
        click: () => {
          const nextExpanded = !this.host.isExpanded();
          this.host.setExpanded(nextExpanded);
          this.host.element.classList.toggle("is-expanded", nextExpanded);
          expandButton.setAttribute(
            "aria-pressed",
            nextExpanded ? "true" : "false",
          );
          const nextLabel = t(
            nextExpanded ? "taskPane.collapse" : "taskPane.expand",
          );
          expandButton.setAttribute("aria-label", nextLabel);
          expandButton.setAttribute("title", nextLabel);
          expandButton.textContent = nextExpanded ? "⤡" : "⤢";
        },
      },
    });

    const moreMenuItems: Array<HTMLElement | null> = [
      el(
        "div",
        { cls: "prood-task-pane-ids", attrs: { role: "presentation" } },
        el("code", {
          id: "prood-task-pane-public-id",
          cls: "prood-mono",
          attrs: { "data-task-pane-public-id": task.id },
          text: task.id,
        }),
        this.versionEl(),
      ),
      el("button", {
        type: "button",
        cls: "prood-popover-item",
        attrs: { role: "menuitem", "data-task-pane-more-copy-id": true },
        text: t("taskPane.copyPublicId"),
        on: {
          click: () => this.handleOverflowCopy(task.id, "taskPane.idCopied"),
        },
      }),
      task.branchName
        ? el("button", {
            type: "button",
            cls: "prood-popover-item",
            attrs: {
              role: "menuitem",
              "data-task-pane-more-copy-branch": true,
            },
            text: t("taskPane.copyBranch"),
            on: {
              click: () => {
                if (task.branchName) {
                  this.handleOverflowCopy(
                    task.branchName,
                    "taskPane.branchCopied",
                  );
                } else {
                  this.closeMoreMenu();
                }
              },
            },
          })
        : null,
      hasCopyAction
        ? el("button", {
            type: "button",
            cls: "prood-popover-item",
            attrs: { role: "menuitem", "data-task-pane-more-copy": true },
            text: t("taskPane.copy"),
            on: {
              click: () => {
                this.closeMoreMenu();
                void this.host.handleCopy();
              },
            },
          })
        : null,
      hasMoveForm && !task.parentTaskId
        ? el("button", {
            cls: "prood-popover-item",
            attrs: { role: "menuitem", "data-task-pane-place": true },
            text: t("placement.addTo"),
            disabled: fieldsLocked,
            on: {
              click: () => {
                this.closeMoreMenu();
                this.host.openPlacementDialog(task);
              },
            },
          })
        : null,
      hasMoveForm
        ? el("button", {
            type: "button",
            cls: "prood-popover-item",
            attrs: { role: "menuitem", "data-task-pane-more-move": true },
            text: t("taskPane.moveTo"),
            on: {
              click: () => {
                this.closeMoreMenu();
                const selectEl = this.host.element.querySelector<HTMLSelectElement>(
                  "[data-task-pane-move-project]",
                );
                selectEl?.closest("details")?.setAttribute("open", "");
                selectEl?.scrollIntoView?.({ block: "nearest" });
                selectEl?.focus();
              },
            },
          })
        : null,
      this.host.opts.onToggleCompare
        ? el("button", {
            type: "button",
            cls: "prood-popover-item",
            attrs: { role: "menuitem", "data-task-pane-more-compare": true, hidden: true },
            on: {
              click: () => {
                this.closeMoreMenu(true);
                this.host.opts.onToggleCompare?.();
              },
            },
          })
        : null,
      hasDeleteAction
        ? el("button", {
            type: "button",
            cls: "prood-popover-item is-danger",
            attrs: { role: "menuitem", "data-task-pane-more-delete": true },
            text: t("taskPane.delete"),
            on: {
              click: () => {
                this.closeMoreMenu();
                const btn = this.host.element.querySelector<HTMLButtonElement>(
                  "[data-task-pane-delete]",
                );
                btn?.closest("details")?.setAttribute("open", "");
                btn?.scrollIntoView?.({ block: "nearest" });
                btn?.focus();
                if (btn && !this.host.getDeleteArmed()) {
                  this.host.handleDelete(btn);
                }
              },
            },
          })
        : null,
    ];

    const moreTrigger = el("button", {
      type: "button",
      cls: "prood-btn-secondary prood-btn-compact prood-task-pane-icon-btn",
      attrs: {
        "data-task-pane-more": true,
        "aria-haspopup": "menu",
        "aria-expanded": "false",
        "aria-label": t("taskPane.moreActions"),
        title: t("taskPane.moreActions"),
      },
      text: "⋯",
      on: {
        click: (event) => {
          event.stopPropagation();
          if (this.moreMenuOpen) {
            this.closeMoreMenu();
          } else {
            this.openMoreMenu();
          }
        },
      },
    });
    const moreAnchor = el(
      "div",
      { cls: "prood-popover-anchor" },
      moreTrigger,
      el(
        "div",
        {
          cls: "prood-task-pane-more-menu",
          attrs: {
            role: "menu",
            "data-task-pane-more-menu": true,
            hidden: true,
          },
        },
        ...moreMenuItems.filter((node): node is HTMLElement => node !== null),
      ),
    );

    const heading = el(
      "h2",
      {
        cls: "prood-pane-name",
        attrs: {
          "data-task-pane-heading": true,
          tabindex: "-1",
          "aria-label": title.value,
        },
      },
      title,
    );
    title.setAttribute("aria-label", t("taskPane.title"));
    title.addEventListener("input", () =>
      heading.setAttribute("aria-label", title.value),
    );
    status.setAttribute("aria-label", t("taskPane.status"));
    const position = el("span", {
      cls: "prood-task-pane-position",
      attrs: { "data-task-pane-position": true },
    });
    this.syncPosition(position);

    const issueKey = task.issueKey
      ? el(
          "span",
          { cls: "prood-id-cell" },
          el("code", {
            id: "prood-task-pane-key",
            cls: "prood-key-badge",
            attrs: { "data-task-pane-key": task.issueKey },
            text: task.issueKey,
          }),
          createCopyControl({
            targetId: "prood-task-pane-key",
            buttonText: t("action.copyKey"),
            screenReaderSuffix: task.issueKey,
            copyKind: "key",
          }),
        )
      : null;
    const toolbar = el(
      "div",
      { cls: "prood-task-pane-head" },
      el(
        "div",
        { cls: "prood-task-pane-context" },
        el("span", {
          cls: "prood-task-pane-project",
          text: this.host.getProject().name,
          attrs: { title: this.host.getProject().name },
        }),
        issueKey,
      ),
      el(
        "div",
        { cls: "prood-task-pane-head-right" },
        this.stepButton(-1),
        this.stepButton(1),
        moreAnchor,
        expandButton,
        this.closeButton(),
      ),
    );

    return el(
      "header",
      { cls: "prood-pane-top" },
      toolbar,
      heading,
      el(
        "div",
        { cls: "prood-task-pane-head-state" },
        completeToggle,
        status,
        position,
      ),
      dirtyBar,
    );
  }

  destroy(): void {
    this.closeMoreMenu();
  }
}
