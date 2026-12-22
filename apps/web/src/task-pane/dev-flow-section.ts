import type {
  SimilarTaskItemDto,
  TaskGithubLinkDto,
} from "@prood/contracts";
import type { TaskPublicId } from "@prood/domain";
import { el } from "../dom.js";
import { findSimilarTasks, listTaskGithubLinks } from "../task-api.js";
import type { TaskPaneSectionHost } from "./types.js";

/**
 * Manages GitHub PR/Issue links and Similar Issues suggestions inside TaskPane.
 */
export class TaskPaneDevFlowSection {
  private githubLinks: TaskGithubLinkDto[] = [];
  private similarItems: SimilarTaskItemDto[] = [];
  private loaded = false;
  private loadSeq = 0;

  constructor(private readonly host: TaskPaneSectionHost) {}

  getGithubLinkCount(): number {
    return this.githubLinks.length;
  }

  async load(): Promise<void> {
    if (this.host.isDestroyed() || this.host.isDeleted()) return;
    const seq = ++this.loadSeq;
    const taskId = this.host.opts.taskId;
    const [linksRes, similarRes] = await Promise.all([
      listTaskGithubLinks(taskId),
      findSimilarTasks(taskId, { scope: "project", limit: 5 }),
    ]);
    if (this.host.isDestroyed() || seq !== this.loadSeq) return;
    if (linksRes.ok && Array.isArray(linksRes.data?.links)) {
      this.githubLinks = linksRes.data.links;
    }
    if (similarRes.ok && Array.isArray(similarRes.data?.items)) {
      this.similarItems = similarRes.data.items;
    }
    this.loaded = true;
    this.render();
  }

  render(): void {
    const linksHost = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-github-links]",
    );
    if (linksHost) {
      if (!this.loaded) {
        linksHost.replaceChildren(
          el("span", { cls: "prood-count", text: this.host.t("auth.loading") }),
        );
      } else if (this.githubLinks.length === 0) {
        linksHost.replaceChildren(
          el("p", {
            cls: "prood-muted",
            text: this.host.t("taskPane.devFlow.noGithubLinks"),
          }),
        );
      } else {
        linksHost.replaceChildren(
          ...this.githubLinks.map((link) =>
            el(
              "div",
              {
                cls: "prood-gh-link-row",
                attrs: { "data-task-pane-github-link": `${link.kind}:${link.number}` },
              },
              link.url
                ? el("a", {
                    cls: "prood-link-button",
                    attrs: {
                      href: link.url,
                      target: "_blank",
                      rel: "noopener noreferrer",
                    },
                    text: `${link.repositoryFullName}#${link.number} · ${link.title}`,
                  })
                : el("span", {
                    text: `${link.repositoryFullName}#${link.number} · ${link.title}`,
                  }),
              el("span", { cls: "prood-triage-badge", text: link.state }),
            ),
          ),
        );
      }
    }

    const similarHost = this.host.element.querySelector<HTMLElement>(
      "[data-task-pane-similar-tasks]",
    );
    if (similarHost) {
      if (!this.loaded) {
        similarHost.replaceChildren(
          el("span", { cls: "prood-count", text: this.host.t("auth.loading") }),
        );
      } else if (this.similarItems.length === 0) {
        similarHost.replaceChildren(
          el("p", {
            cls: "prood-muted",
            text: this.host.t("taskPane.devFlow.noSimilarIssues"),
          }),
        );
      } else {
        similarHost.replaceChildren(
          ...this.similarItems.map((item) =>
            el(
              "div",
              {
                cls: "prood-gh-link-row",
                attrs: { "data-task-pane-similar-item": item.task.id },
              },
              el("button", {
                type: "button",
                cls: "prood-link-button",
                text: `${item.task.issueKey ? `${item.task.issueKey} ` : ""}${item.task.title}`,
                on: {
                  click: () =>
                    this.host.opts.onOpenTask(item.task.id as TaskPublicId),
                },
              }),
              el("span", {
                cls: "prood-count",
                text: this.host.t("taskPane.devFlow.similarityScore", {
                  percent: Math.round(item.score * 100),
                }),
              }),
            ),
          ),
        );
      }
    }
    this.host.onSectionMetaChanged?.();
  }
}
