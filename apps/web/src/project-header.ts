import type { ProjectDto, UserFavoriteItemDto } from "@prood/contracts";
import {
  MAX_PROJECT_NAME_LENGTH,
  PROJECT_HEALTH_STATUSES,
  type ProjectColor,
  type ProjectHealthStatus,
} from "@prood/domain";
import { updateProject } from "./api.js";
import { copyTextToClipboard } from "./clipboard.js";
import { el, fieldGroup } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { isImeComposing } from "./ime.js";
import { createNavIcon } from "./nav-icons.js";
import { projectMark } from "./project-mark.js";
import { projectColorPicker } from "./project-color-picker.js";
import { holdRender } from "./render-session.js";

interface HeaderOptions {
  project: ProjectDto;
  viewKey: string;
  i18n: I18nInstance;
  canManage: boolean;
  favorite: boolean;
  onFavorite: (currentlyFavorited: boolean) => void;
  onSettings: () => void;
  onSaved: () => void;
}

/** One per workspace shell. Keep the editor mounted through background task refreshes. */
export class ProjectHeader {
  private current: HeaderOptions | null = null;
  private star: HTMLButtonElement | null = null;
  private editor: HTMLDialogElement | null = null;

  reset(): void {
    this.editor?.remove();
    this.editor = null;
    this.current = null;
    this.star = null;
  }

  syncFavorite(favorites: readonly UserFavoriteItemDto[]): void {
    const id = this.current?.project.id;
    this.setFavorite(favorites.some(f => f.targetType === "project" && f.targetId === id));
  }

  private setFavorite(value: boolean): void {
    if (!this.star || !this.current) return;
    const { i18n, project } = this.current;
    const label = i18n.t(value ? "sidebar.favoriteRemove" : "sidebar.favoriteAdd", { name: project.name });
    this.star.title = label;
    this.star.setAttribute("aria-label", label);
    this.star.setAttribute("aria-pressed", String(value));
  }

  render(opts: HeaderOptions): HTMLElement {
    const { project, i18n: { t } } = opts;
    const editable = opts.canManage && !project.archivedAt && !project.deletedAt;
    if (this.current?.project.id !== project.id || !editable) this.reset();
    this.current = opts;
    const star = el("button", {
      cls: "prood-icon-btn",
      attrs: { "data-header-favorite": project.id },
      on: { click: () => opts.onFavorite(star.getAttribute("aria-pressed") === "true") },
    }, createNavIcon("star", 16));
    this.star = star;
    this.setFavorite(opts.favorite);

    const label = t("projectHeader.menu");
    const toggle = el("button", {
      cls: "prood-icon-btn",
      attrs: {
        title: label,
        "aria-label": label,
        "data-project-actions": project.id,
        popovertarget: "prood-project-menu",
      },
    }, createNavIcon("chevron-down"));
    const linkLabel = t("projectHeader.copy");
    const feedback = el("span", { attrs: { role: "status" }, text: linkLabel });
    const copy = async () => {
      // A project link must not share task, filter, or personal view state.
      const url = new URL("/", location.origin);
      url.searchParams.set("workspace", project.workspaceId);
      url.searchParams.set("project", project.id);
      const ok = await copyTextToClipboard(url.href);
      feedback.textContent = t(ok ? "copy.copied" : "copy.failed");
    };
    const menu = el("div", {
      id: "prood-project-menu",
      cls: "prood-project-menu",
      attrs: { popover: "auto", role: "group", "aria-label": label },
      on: {
        beforetoggle: () => { feedback.textContent = linkLabel; },
        keydown: event => event.stopPropagation(),
      },
    },
    el("div", {
      cls: "prood-project-meta-line",
      attrs: { "data-project-kind": project.kind },
      text: [
        t(project.kind === "development" ? "project.kind.development" : "project.kind.general"),
        t(project.visibility === "private" ? "project.visibility.private" : "project.visibility.workspace"),
      ].join(" · "),
    }),
    editable && el("button", {
      attrs: { "data-header-edit": true, "aria-haspopup": "dialog" },
      text: t("projectHeader.edit"),
      on: { click: () => { menu.hidePopover(); this.edit(opts, false); } },
    }),
    el("button", { attrs: { "data-header-copy": true }, on: { click: () => void copy() } }, feedback),
    el("button", {
      attrs: { "data-header-reports": true, "aria-haspopup": "dialog" },
      text: t("planning.reports"),
      on: { click: () => {
        menu.hidePopover();
        void import("./planning.js").then(m => m.reports(project, opts.i18n));
      } },
    }),
    editable && el("button", {
      attrs: { "data-header-portfolios": true, "aria-haspopup": "dialog" },
      text: t("pf.membership"),
      on: { click: () => {
        menu.hidePopover();
        void import("./portfolio-editors.js").then(m => m.membership(project, opts.i18n));
      } },
    }),
    editable && el("button", {
      attrs: { "data-header-request-form": true, "aria-haspopup": "dialog" },
      text: t("planning.form"),
      on: { click: () => {
        menu.hidePopover();
        void import("./planning.js").then(m => m.reports(project, opts.i18n, true));
      } },
    }),
    el("button", {
      attrs: { "data-header-settings": true },
      text: t("projectHeader.settings"),
      on: { click: () => { menu.hidePopover(); opts.onSettings(); } },
    }));
    menu.querySelector("button")?.setAttribute("autofocus", "");
    const status = project.projectStatus;
    const statusText = status ? t(`project.status.${status}`) : t("projectHeader.status");
    const badge = status && el("span", {
      cls: "prood-project-status-badge",
      attrs: { "data-project-status-badge": true, "data-project-status": status },
      text: statusText,
    });
    const header = el("div", {
      cls: "prood-project-header",
      attrs: { "data-project-header": project.id, "data-header-view": opts.viewKey },
    },
      (project.color || project.icon) ? projectMark(project) : null,
      el("h1", { cls: "prood-view-title", attrs: { title: project.name }, text: project.name }),
      toggle,
      menu,
      star,
      editable ? el("button", {
        cls: "prood-header-status",
        attrs: { "data-header-status": true, "aria-haspopup": "dialog", title: t("projectHeader.status") },
        on: { click: () => this.edit(opts, true) },
      }, badge ?? statusText) : badge,
      project.devSettings && el("code", {
        cls: "prood-key-badge",
        attrs: { "data-project-prefix": project.devSettings.prefix },
        text: project.devSettings.prefix,
      }),
    );
    header.addEventListener("pointerdown", event => {
      if (event.button === 0 && (event.target as Element).closest("button")) holdRender(header, "press");
    });
    return header;
  }

  private edit(opts: HeaderOptions, focusStatus: boolean): void {
    if (this.editor || this.current !== opts) return;
    const { project, i18n: { t } } = opts;
    const name = el("input", {
      cls: "prood-input",
      id: "prood-header-name",
      val: project.name,
      required: true,
      attrs: { maxlength: MAX_PROJECT_NAME_LENGTH, autofocus: !focusStatus },
    });
    let color: ProjectColor | "" = project.color ?? "";
    const palette = projectColorPicker(t, color, false, value => { color = value; });
    const status = el("select", {
      cls: "prood-select",
      id: "prood-header-status",
      attrs: { autofocus: focusStatus },
    }, ...(["", ...PROJECT_HEALTH_STATUSES] as const).map(value =>
      el("option", {
        val: value,
        selected: (project.projectStatus ?? "") === value,
        text: t(value ? `project.status.${value}` : "project.status.none"),
      }),
    ));
    const error = el("p", { cls: "prood-auth-feedback", attrs: { role: "alert", hidden: true } });
    const save = el("button", { type: "submit", cls: "prood-btn-primary", text: t("action.save") });
    let pending = false;
    let composing = false;
    const cancel = () => {
      if (pending) return;
      dialog.close();
      dialog.remove();
      this.editor = null;
      const trigger = focusStatus ? "[data-header-status]" : "[data-project-actions]";
      this.star?.parentElement?.querySelector<HTMLElement>(trigger)?.focus();
    };
    const cancelButton = el("button", {
      cls: "prood-btn-secondary", text: t("action.cancel"), on: { click: cancel },
    });
    const submit = async () => {
      if (composing || pending || save.disabled || this.editor !== dialog) return;
      const title = name.value.trim();
      if (!title) {
        name.focus();
        error.textContent = t("error.validation");
        error.hidden = false;
        return;
      }
      const projectStatus = (status.value || null) as ProjectHealthStatus | null;
      const newColor = color || null;
      if (title === project.name && projectStatus === project.projectStatus && newColor === project.color) {
        cancel();
        return;
      }
      pending = true;
      name.disabled = palette.disabled = status.disabled = save.disabled = cancelButton.disabled = true;
      const response = await updateProject(project.id, {
        expectedVersion: project.version, name: title, color: newColor, projectStatus,
      });
      if (this.editor !== dialog) return;
      pending = false;
      if (!response.ok) {
        const message = t(response.messageKey as MessageKey);
        error.textContent = response.status === 409
          ? t("error.conflict")
          : message === response.messageKey ? t("error.generic") : message;
        error.hidden = false;
        name.disabled = palette.disabled = status.disabled = cancelButton.disabled = false;
        save.disabled = response.status === 409;
        if (response.status === 409) opts.onSaved();
        return;
      }
      cancel();
      opts.onSaved();
    };
    const dialog = el("dialog", {
      cls: "prood-project-dialog",
      attrs: { "data-project-editor": project.id, "aria-labelledby": "prood-editor-title" },
      on: {
        compositionstart: () => { composing = true; },
        compositionend: () => { composing = false; },
        cancel: event => { event.preventDefault(); cancel(); },
        keydown: event => {
          event.stopPropagation();
          const key = event as KeyboardEvent;
          if (key.key === "Enter" && (composing || isImeComposing(key))) key.preventDefault();
        },
      },
    },
    el("h2", { id: "prood-editor-title", text: t("settings.projectGeneralTitle") }),
    el("form", { on: { submit: event => { event.preventDefault(); void submit(); } } },
      fieldGroup(name.id, t("settings.projectNameLabel"), name),
      palette,
      fieldGroup(status.id, t("settings.projectHealthStatusLabel"), status),
      error,
      el("div", { cls: "prood-actions" }, cancelButton, save),
    ));
    this.editor = dialog;
    document.body.append(dialog);
    dialog.showModal();
  }
}
