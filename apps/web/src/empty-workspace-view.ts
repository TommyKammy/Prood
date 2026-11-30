import { createWorkspace } from "./admin-api.js";
import { alertBanner, el, fieldGroup } from "./dom.js";
import type { I18nInstance } from "./i18n/messages.js";
import { translateApiError } from "./i18n/messages.js";

export interface EmptyWorkspaceViewOptions {
  canCreateWorkspace?: boolean;
  onWorkspaceCreated?: () => void;
}

/**
 * Zero-membership empty state. Kept in its own lazy chunk because it is only
 * shown to authenticated users without workspace access.
 */
export function renderEmptyWorkspaceView(
  i18n: I18nInstance,
  options: EmptyWorkspaceViewOptions = {},
): HTMLElement[] {
  const { t, formatTaskCount } = i18n;
  const workspaceSection = el(
    "section",
    {
      cls: "prood-workspaces",
      attrs: { "aria-label": t("aria.workspaces") },
    },
    el("h2", { cls: "prood-section-heading", text: t("auth.workspacesHeading") }),
    el("p", { cls: "prood-count", text: t("auth.noWorkspaces") }),
  );

  if (options.canCreateWorkspace) {
    const nameId = "prood-create-workspace-name";
    const slugId = "prood-create-workspace-slug";
    const feedback = el("div");
    let busy = false;
    let error = "";
    let notice = "";

    const nameInput = el("input", {
      id: nameId,
      type: "text",
      required: true,
      cls: "prood-input",
      placeholder: t("workspace.namePlaceholder"),
      attrs: {
        name: "name",
        maxlength: 200,
        "data-create-workspace-name": true,
      },
    });
    const slugInput = el("input", {
      id: slugId,
      type: "text",
      cls: "prood-input prood-mono",
      placeholder: "my-workspace",
      attrs: {
        name: "slug",
        maxlength: 64,
        "data-create-workspace-slug": true,
      },
    });
    const submit = el("button", {
      type: "submit",
      cls: "prood-btn-primary",
      attrs: { "data-create-workspace-submit": true },
      text: t("workspace.create"),
    });

    const renderFeedback = (): void => {
      feedback.textContent = "";
      const banner = alertBanner(error, notice);
      if (banner) {
        banner.setAttribute("data-create-workspace-feedback", "");
        feedback.append(banner);
      }
    };

    const form = el(
      "form",
      {
        cls: "prood-settings-form",
        attrs: { "data-create-workspace-form": true },
        on: {
          submit: (event) => {
            event.preventDefault();
            if (busy) return;
            const name = nameInput.value.trim();
            if (!name) {
              error = i18n.t("error.validation");
              notice = "";
              renderFeedback();
              return;
            }
            const slug = slugInput.value.trim();
            busy = true;
            error = "";
            notice = "";
            renderFeedback();
            submit.disabled = true;
            submit.textContent = t("workspace.creating");
            void createWorkspace({ name, ...(slug ? { slug } : {}) }).then(
              (res) => {
                busy = false;
                submit.disabled = false;
                submit.textContent = t("workspace.create");
                if (!res.ok) {
                  error = translateApiError(i18n, res.messageKey);
                  renderFeedback();
                  return;
                }
                notice = t("workspace.created", { name: res.data.workspace.name });
                form.reset();
                renderFeedback();
                options.onWorkspaceCreated?.();
              },
            );
          },
        },
      },
      fieldGroup(nameId, t("workspace.nameLabel"), nameInput),
      fieldGroup(
        slugId,
        t("workspace.slugLabel"),
        slugInput,
        "prood-field",
        el("span", { cls: "prood-count", text: t("workspace.slugHelp") }),
      ),
      feedback,
      submit,
    );

    workspaceSection.append(
      el("h3", { cls: "prood-view-subtitle", text: t("workspace.createTitle") }),
      el("p", { cls: "prood-count", text: t("workspace.createHelp") }),
      form,
    );
  }

  return [
    workspaceSection,
    el("p", { cls: "prood-count", text: formatTaskCount(0) }),
    el(
      "section",
      { cls: "prood-empty" },
      el("h1", { text: t("empty.tasks.title") }),
      el("p", { text: t("empty.tasks.description") }),
    ),
  ];
}
