import type { ProjectDto, ProjectMemberDto, ProjectSectionDto } from "@prood/contracts";
import type { ProjectMessageId, TaskPublicId, WorkspaceId } from "@prood/domain";
import { el } from "./dom.js";
import type { I18nInstance, MessageKey } from "./i18n/messages.js";
import { renderMarkdownToElement } from "./markdown-render.js";
import { createMessageComposer } from "./project-messages/composer.js";
import type { MessageContext } from "./project-messages/context.js";
import { createMessageDetail } from "./project-messages/message-detail.js";
import { createMessageList } from "./project-messages/message-list.js";
import { canWriteProject } from "./project-permissions.js";
import {
  loadProjectMembersCached,
  peekProjectMembersCached,
} from "./task-api.js";

export interface ProjectMessagesViewOptions {
  i18n: I18nInstance;
  workspaceId: WorkspaceId;
  project: ProjectDto;
  getSections?: () => readonly ProjectSectionDto[];
  onOpenTask: (taskId: TaskPublicId) => void;
  onTaskCreated?: () => void;
  onMessageUrlChange?: (
    messageId: ProjectMessageId | null,
    opts?: { push?: boolean },
  ) => void;
}

export interface ProjectMessagesViewController {
  element: HTMLElement;
  setContext: (ctx: {
    workspaceId: WorkspaceId;
    project: ProjectDto;
    clearMessageUrl?: boolean;
  }) => void;
  setI18n: (i18n: I18nInstance) => void;
  openMessage: (
    messageId: ProjectMessageId,
    opts?: { syncUrl?: boolean },
  ) => void;
  getSelectedMessageId: () => ProjectMessageId | null;
  refresh: () => void;
  destroy: () => void;
}

export function renderProjectMessagesView(
  options: ProjectMessagesViewOptions,
): ProjectMessagesViewController {
  let i18n = options.i18n;
  let currentLocale = i18n.getLocale();
  let workspaceId = options.workspaceId;
  let project = options.project;
  let lastCanWrite = canWriteProject(project) && !project.archivedAt;
  let members: ProjectMemberDto[] = [];
  let destroyed = false;
  let noticeText = "";
  let actionError = "";
  const t = (key: MessageKey, params?: Record<string, string | number>) =>
    i18n.t(key, params);
  const canWrite = () => canWriteProject(project) && !project.archivedAt;

  const root = el("section", {
    cls: "prood-messages-view",
    attrs: { "data-testid": "project-messages-view" },
  });
  const toolbarHost = el("div", { cls: "prood-messages-toolbar-host" });
  const feedbackHost = el("div", { cls: "prood-messages-feedback" });
  const composerHost = el("div", { cls: "prood-messages-composer-host" });
  const splitHost = el("div", { cls: "prood-messages-split" });
  const listPane = el("div", { cls: "prood-messages-list-pane" });
  const detailPane = el("div", { cls: "prood-messages-detail-pane" });
  splitHost.append(listPane, detailPane);
  root.append(toolbarHost, feedbackHost, composerHost, splitHost);

  const renderFeedback = (): void => {
    const nodes: Node[] = [];
    if (actionError) {
      nodes.push(
        el("div", {
          cls: "prood-messages-banner is-error",
          attrs: { role: "alert", "data-messages-error": "true" },
          text: actionError,
        }),
      );
    }
    if (noticeText) {
      nodes.push(
        el("div", {
          cls: "prood-messages-banner is-notice",
          attrs: { role: "status", "data-messages-notice": "true" },
          text: noticeText,
        }),
      );
    }
    if (project.archivedAt) {
      nodes.push(
        el("div", {
          cls: "prood-messages-banner is-muted",
          text: t("messages.archivedReadOnly"),
        }),
      );
    }
    feedbackHost.replaceChildren(...nodes);
  };

  const resolveMentionTitle = (handle: string): string | undefined => {
    const lower = handle.toLowerCase();
    for (const m of members) {
      const email = m.email.toLowerCase();
      const local = email.includes("@") ? email.slice(0, email.indexOf("@")) : email;
      const compact = m.displayName.toLowerCase().replace(/\s+/g, "");
      const dotted = m.displayName.toLowerCase().trim().replace(/\s+/g, ".");
      if (lower === email || lower === local || lower === compact || lower === dotted) {
        return m.displayName;
      }
    }
    return undefined;
  };

  const buildMarkdownBox = (body: string): HTMLElement =>
    renderMarkdownToElement(body, {
      readonly: true,
      className: "prood-md prood-messages-md",
      resolveMentionTitle,
    });

  const feedback = {
    clear() {
      actionError = "";
      noticeText = "";
      renderFeedback();
    },
    error(text: string) {
      actionError = text;
      renderFeedback();
    },
    notice(text: string) {
      noticeText = text;
      renderFeedback();
    },
  };

  // Keep the toolbar mounted across navigation so search and IME state survive.
  const list = createMessageList({
    toolbarHost,
    listPane,
    t,
    get i18n() { return i18n; },
    canWrite,
    getProjectId: () => project.id,
    getSelectedId: () => session.detail.getSelectedId(),
    onSelect: (id) => session.detail.selectRow(id),
    onFirst: (id) => session.detail.selectFirst(id),
    onNew: () => session.composer.toggle(),
  });

  // A → B → A must never reuse A's pending writes, drafts or detail reads.
  const createSession = () => {
    const projectId = project.id;
    const context: MessageContext = {
      projectId,
      get i18n() { return i18n; },
      t,
      canWrite,
      getMembers: () => members,
      buildMarkdownBox,
      feedback,
    };
    const detail = createMessageDetail(context, detailPane, list, options);
    const composer = createMessageComposer(context, composerHost, detail.getSelectedId, (message, previousId) => {
      list.upsert(message);
      list.invalidateStaleLoads();
      detail.onCreated(message, previousId);
      list.render();
    });

    const cached = peekProjectMembersCached(projectId);
    members = cached?.members ?? [];
    if (!cached) {
      void loadProjectMembersCached(projectId).then((loaded) => {
        if (destroyed || session.detail !== detail) return;
        members = loaded;
        detail.refreshAssignees();
      });
    }
    return {
      detail,
      composer,
      destroy() {
        composer.destroy();
        detail.destroy();
      },
    };
  };
  let session = createSession();

  const render = () => {
    list.syncToolbar();
    renderFeedback();
    session.composer.render();
    list.render();
    session.detail.render();
  };
  const refresh = (messageId?: string | null) => {
    if (destroyed) return;
    void list.refresh();
    session.detail.refresh(messageId);
  };
  const onRefreshEvent = (ev: Event) => {
    if (destroyed) return;
    const detail = (ev as CustomEvent<{ projectId?: string | null; messageId?: string | null }>).detail;
    if (detail?.projectId && detail.projectId !== project.id) return;
    refresh(detail?.messageId);
  };
  if (typeof window !== "undefined") {
    window.addEventListener("prood:project-messages-refresh", onRefreshEvent);
  }

  render();
  void list.load();

  return {
    element: root,
    setContext(ctx) {
      if (destroyed) return;
      const nextCanWrite = canWriteProject(ctx.project) && !ctx.project.archivedAt;
      const projectChanged =
        ctx.workspaceId !== workspaceId || ctx.project.id !== project.id;
      const permChanged =
        nextCanWrite !== lastCanWrite ||
        ctx.project.archivedAt !== project.archivedAt;
      if (!projectChanged && !permChanged) return;

      workspaceId = ctx.workspaceId;
      project = ctx.project;
      lastCanWrite = nextCanWrite;

      if (projectChanged) {
        session.destroy();
        list.reset();
        actionError = "";
        noticeText = "";
        session = createSession();
        if (ctx.clearMessageUrl !== false) options.onMessageUrlChange?.(null);
      }
      render();
      if (projectChanged) void list.load();
    },
    setI18n(nextI18n) {
      if (destroyed) return;
      const nextLocale = nextI18n.getLocale();
      i18n = nextI18n;
      if (nextLocale === currentLocale) return;
      currentLocale = nextLocale;
      render();
    },
    openMessage(messageId, opts) {
      if (!destroyed) session.detail.select(messageId, opts);
    },
    getSelectedMessageId: () => session.detail.getSelectedId(),
    refresh: () => refresh(),
    destroy() {
      destroyed = true;
      list.destroy();
      session.destroy();
      if (typeof window !== "undefined") {
        window.removeEventListener("prood:project-messages-refresh", onRefreshEvent);
      }
    },
  };
}
