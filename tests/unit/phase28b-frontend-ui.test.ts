// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TaskPublicId, WorkspaceId } from "@prood/domain";
import {
  renderMarkdownToElement,
  toggleMarkdownChecklistLine,
} from "../../apps/web/src/markdown-render.js";
import {
  applyMarkdownLinePrefix,
  applyMarkdownWrap,
  createMarkdownToolbar,
} from "../../apps/web/src/task-pane/markdown-toolbar.js";
import {
  ReactionBarView,
  TaskReactionsStore,
} from "../../apps/web/src/task-pane/reactions-bar.js";

const t = (key: string, params?: Record<string, string | number>) =>
  params ? `${key}:${JSON.stringify(params)}` : key;

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Phase 28 PR-B frontend DOM & UX", () => {
  it("terminates on empty ATX headings and caps deep blockquotes", () => {
    const emptyHeading = renderMarkdownToElement("# \n##   \n###");
    expect(emptyHeading.querySelectorAll("h3, h4, h5").length).toBe(3);

    const deepQuote = renderMarkdownToElement(">".repeat(60) + " nested");
    expect(deepQuote.querySelectorAll("blockquote").length).toBeLessThanOrEqual(16);
    expect(deepQuote.textContent).toContain("nested");
  });

  it("escapes XSS, filters links/images, renders bold+italic/underscore, and ignores bare emails", () => {
    const md = [
      "Raw <script>alert(1)</script> and <img src=x onerror=alert(2)>",
      "Safe [docs](https://example.com) and relative [rel](/tasks/1) and unsafe [bad](javascript:alert(3))",
      "Valid ![ok](/api/v1/attachments/att_01j8test000000000000000000) and blocked ![ext](https://evil.example/a.png)",
      "Emph ***both*** __underbold__ _underitalic_ snake_case_token",
      "Email bob@alice.com and ping @alice",
    ].join("\n\n");

    const el = renderMarkdownToElement(md, {
      resolveMentionTitle: (id) => (id === "alice" ? "Alice Smith" : undefined),
    });

    expect(el.querySelectorAll("script")).toHaveLength(0);
    expect(el.textContent).toContain("<script>alert(1)</script>");
    expect(el.querySelectorAll("img")).toHaveLength(1);
    expect(el.querySelector("img")?.getAttribute("src")).toBe(
      "/api/v1/attachments/att_01j8test000000000000000000",
    );
    expect(el.textContent).toContain("![ext](https://evil.example/a.png)");

    const links = Array.from(el.querySelectorAll("a"));
    expect(links).toHaveLength(2);
    expect(links[0]?.getAttribute("target")).toBe("_blank");
    expect(links[0]?.getAttribute("rel")).toBe("noopener noreferrer");
    expect(links[1]?.getAttribute("target")).toBeNull();
    expect(el.textContent).toContain("[bad](javascript:alert(3))");

    expect(el.querySelector("strong em")?.textContent).toBe("both");
    expect(el.textContent).toContain("snake_case_token");
    expect(el.querySelectorAll("em").length).toBeGreaterThanOrEqual(2);

    const mentions = Array.from(el.querySelectorAll("[data-md-mention]"));
    expect(mentions).toHaveLength(1);
    expect(mentions[0]?.getAttribute("data-md-mention")).toBe("alice");
    expect(mentions[0]?.getAttribute("title")).toBe("Alice Smith");
  });

  it("handles markdown-toolbar prefix at offset 0 of leading newline and disables formatting in Preview", () => {
    const ta = document.createElement("textarea");
    ta.value = "\nsecond";
    ta.setSelectionRange(0, 0);
    applyMarkdownLinePrefix(ta, "- [ ] ");
    expect(ta.value).toBe("- [ ] \nsecond");

    ta.value = "hello";
    ta.setSelectionRange(0, 5);
    applyMarkdownWrap(ta, "**", "**", "bold");
    expect(ta.value).toBe("**hello**");

    let isPreview = false;
    const toolbar = createMarkdownToolbar({
      textarea: ta,
      t,
      getWorkspaceId: () => "wks_test" as WorkspaceId,
      getTaskId: () => "tsk_test" as TaskPublicId,
      dataPrefix: "ut-md",
      preview: {
        isPreview: () => isPreview,
        onToggle: () => {
          isPreview = !isPreview;
        },
      },
    });
    const boldBtn = toolbar.querySelector<HTMLButtonElement>("[data-ut-md-bold]")!;
    const previewBtn = toolbar.querySelector<HTMLButtonElement>("[data-ut-md-preview]")!;
    expect(boldBtn.disabled).toBe(false);
    previewBtn.click();
    expect(boldBtn.disabled).toBe(true);
    previewBtn.click();
    expect(boldBtn.disabled).toBe(false);
  });

  it("guards reactions against stale loadSeq races, non-detaching outside dismiss, Escape propagation, retry, and Viewer read-only", async () => {
    let resolveSlowGet!: (res: Response) => void;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        return Promise.resolve(
          new Response(
            JSON.stringify({
              contractVersion: 1,
              taskId: "tsk_1",
              emoji: "thumbs_up",
              reacted: true,
              reactions: [
                {
                  emoji: "thumbs_up",
                  count: 1,
                  reactedByMe: true,
                  sampleUsers: [{ id: "usr_1", displayName: "Alice" }],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return new Promise<Response>((resolve) => {
        resolveSlowGet = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const store = new TaskReactionsStore({
      taskId: "tsk_1" as TaskPublicId,
      getWorkspaceId: () => "wks_1" as WorkspaceId,
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      t,
    });
    const bar = new ReactionBarView({
      store,
      canWrite: () => true,
      t,
    });
    const siblingBtn = document.createElement("button");
    document.body.append(bar.element, siblingBtn);

    // Start slow GET, then run authoritative POST before GET resolves.
    const slowLoad = store.load();
    await store.toggleTaskReaction("thumbs_up");
    expect(store.getTaskReactions()).toHaveLength(1);
    resolveSlowGet(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          taskId: "tsk_1",
          taskReactions: [],
          commentReactions: {},
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await slowLoad;
    // Stale GET must NOT wipe authoritative mutation result.
    expect(store.getTaskReactions()).toHaveLength(1);

    // Open picker, click outside -> picker closes without detaching sibling button
    bar.element.querySelector<HTMLButtonElement>("[data-reaction-add]")!.click();
    expect(bar.element.querySelector("[data-reaction-picker]")).not.toBeNull();
    siblingBtn.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    expect(bar.element.querySelector("[data-reaction-picker]")).toBeNull();
    expect(siblingBtn.isConnected).toBe(true);

    // Open picker, press Escape -> picker closes and stops propagation
    const addBtn = bar.element.querySelector<HTMLButtonElement>("[data-reaction-add]")!;
    addBtn.click();
    const esc = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    let propagated = false;
    document.body.addEventListener("keydown", () => {
      propagated = true;
    }, { once: true });
    document.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(true);
    expect(propagated).toBe(false);
    expect(bar.element.querySelector("[data-reaction-picker]")).toBeNull();

    // Viewer read-only renders span badges with no + button
    const viewerBar = new ReactionBarView({
      store,
      canWrite: () => false,
      t,
    });
    expect(viewerBar.element.querySelector("span[data-reaction-chip='thumbs_up']")).not.toBeNull();
    expect(viewerBar.element.querySelector("[data-reaction-add]")).toBeNull();

    bar.destroy();
    viewerBar.destroy();
    bar.element.remove();
    siblingBtn.remove();
  });

  it("preserves backslashes before non-escapable characters while unescaping ASCII punctuation", () => {
    const el = renderMarkdownToElement(
      "Path C:\\Users\\alice and LaTeX \\alpha and escaped \\*star\\* and \\\\slash\\\\ and \\@mention",
    );
    expect(el.textContent).toBe(
      "Path C:\\Users\\alice and LaTeX \\alpha and escaped *star* and \\slash\\ and @mention",
    );
  });

  it("renders nested unordered, ordered, and checklist hierarchies and toggles nested checklists", () => {
    const md = [
      "- Parent",
      "  - Child",
      "    - Grandchild",
      "  1. Ordered child",
      "- Sibling",
      "",
      "- [ ] Top check",
      "  - [ ] Nested check",
    ].join("\n");
    const el = renderMarkdownToElement(md);
    const rootLists = Array.from(el.children).filter(
      (n) => n.tagName === "UL" || n.tagName === "OL",
    );
    expect(rootLists).toHaveLength(2);
    const firstList = rootLists[0]!;
    const topItems = Array.from(firstList.children);
    expect(topItems).toHaveLength(2);
    expect(topItems[0]!.firstChild?.textContent).toBe("Parent");
    expect(topItems[1]!.textContent).toBe("Sibling");

    const nestedUl = topItems[0]!.querySelector(":scope > ul");
    expect(nestedUl).not.toBeNull();
    expect(nestedUl!.querySelector(":scope > li > ul > li")?.textContent).toBe(
      "Grandchild",
    );
    const nestedOl = topItems[0]!.querySelector(":scope > ol");
    expect(nestedOl).not.toBeNull();
    expect(nestedOl!.textContent).toBe("Ordered child");

    const checkList = rootLists[1]!;
    expect(checkList.querySelector(":scope > li > ul > li input[type='checkbox']")).not.toBeNull();
    const toggled = toggleMarkdownChecklistLine(md, 7, true);
    expect(toggled).toContain("  - [x] Nested check");
  });

  it("preserves unrelated reaction scopes when a mutation resolves during a pending load", async () => {
    let resolveSlowGet!: (res: Response) => void;
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        const isComment = url.includes("/comments/cmt_1/");
        return Promise.resolve(
          new Response(
            JSON.stringify({
              contractVersion: 1,
              taskId: "tsk_1",
              emoji: isComment ? "heart" : "thumbs_up",
              reacted: true,
              reactions: [
                {
                  emoji: isComment ? "heart" : "thumbs_up",
                  count: 1,
                  reactedByMe: true,
                  sampleUsers: [{ id: "usr_1", displayName: "Alice" }],
                },
              ],
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }
      return new Promise<Response>((resolve) => {
        resolveSlowGet = resolve;
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    const store = new TaskReactionsStore({
      taskId: "tsk_1" as TaskPublicId,
      getWorkspaceId: () => "wks_1" as WorkspaceId,
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      t,
    });

    const slowLoad = store.load();
    await store.toggleTaskReaction("thumbs_up");
    await store.toggleCommentReaction("cmt_1" as any, "heart");
    expect(store.isLoaded()).toBe(false);
    resolveSlowGet(
      new Response(
        JSON.stringify({
          contractVersion: 1,
          taskId: "tsk_1",
          taskReactions: [],
          commentReactions: {
            cmt_1: [],
            cmt_2: [
              {
                emoji: "rocket",
                count: 2,
                reactedByMe: false,
                sampleUsers: [{ id: "usr_2", displayName: "Bob" }],
              },
            ],
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    await slowLoad;
    expect(store.isLoaded()).toBe(true);

    // Mutated scopes keep their authoritative mutation results.
    expect(store.getTaskReactions().map((r) => r.emoji)).toEqual(["thumbs_up"]);
    expect(store.getCommentReactions("cmt_1" as any).map((r) => r.emoji)).toEqual([
      "heart",
    ]);
    // Unrelated scope still receives the pending GET response!
    expect(store.getCommentReactions("cmt_2" as any).map((r) => r.emoji)).toEqual([
      "rocket",
    ]);
  });

  it("renders GFM pipe tables with alignment classes, inline Markdown, escaped pipes, and zero inline styles", () => {
    const md = [
      "| Left | Center | Right |",
      "| :--- | :----: | ----: |",
      "| **bold** | `a|b` | a \\| b |",
      "| <script>alert(1)</script> |",
    ].join("\n");
    const el = renderMarkdownToElement(md);
    const wrap = el.querySelector(".prood-md-table-wrap");
    expect(wrap).not.toBeNull();
    const table = wrap!.querySelector("table.prood-md-table");
    expect(table).not.toBeNull();
    expect(table!.querySelectorAll("[style]")).toHaveLength(0);
    expect(table!.querySelectorAll("script")).toHaveLength(0);

    const headers = Array.from(table!.querySelectorAll("thead th"));
    expect(headers.map((h) => h.textContent)).toEqual(["Left", "Center", "Right"]);
    expect(headers[0]!.classList.contains("prood-md-align-left")).toBe(true);
    expect(headers[1]!.classList.contains("prood-md-align-center")).toBe(true);
    expect(headers[2]!.classList.contains("prood-md-align-right")).toBe(true);

    const rows = Array.from(table!.querySelectorAll("tbody tr"));
    expect(rows).toHaveLength(2);
    const row0 = Array.from(rows[0]!.querySelectorAll("td"));
    expect(row0[0]!.querySelector("strong")?.textContent).toBe("bold");
    expect(row0[1]!.querySelector("code")?.textContent).toBe("a|b");
    expect(row0[2]!.textContent).toBe("a | b");

    // Short row padded to header column count; XSS kept as literal text.
    const row1 = Array.from(rows[1]!.querySelectorAll("td"));
    expect(row1).toHaveLength(3);
    expect(row1[0]!.textContent).toBe("<script>alert(1)</script>");
    expect(row1[1]!.textContent).toBe("");
  });

  it("does not steal focus when inserting upload Markdown into a hidden textarea", async () => {
    const { insertMarkdownTextAtCursor } = await import(
      "../../apps/web/src/task-pane/markdown-toolbar.js"
    );
    const wrap = document.createElement("div");
    wrap.hidden = true;
    const ta = document.createElement("textarea");
    ta.value = "hello ";
    ta.setSelectionRange(6, 6);
    wrap.append(ta);
    const other = document.createElement("button");
    document.body.append(wrap, other);
    other.focus();

    insertMarkdownTextAtCursor(ta, "![img](/api/v1/attachments/att_1)");
    expect(ta.value).toBe("hello ![img](/api/v1/attachments/att_1)");
    expect(document.activeElement).toBe(other);

    wrap.remove();
    other.remove();
  });

  it("syncs external textarea input events (e.g. completed upload) into the mounted rich editor without echoing editor edits", async () => {
    const setMarkdown = vi.fn();
    let capturedOnChange: ((md: string) => void) | undefined;
    vi.doMock("@prood/feature-knowledge/browser/markdown-editor", () => ({
      mountMarkdownEditor: (opts: {
        markdown: string;
        onChange?: (md: string) => void;
      }) => {
        capturedOnChange = opts.onChange;
        return {
          getMarkdown: () => opts.markdown,
          setMarkdown,
          focus: vi.fn(),
          setReadonly: vi.fn(),
          setTheme: vi.fn(),
          destroy: vi.fn(),
        };
      },
    }));
    vi.resetModules();
    const { TaskDescriptionSectionController } = await import(
      "../../apps/web/src/task-pane/description-section.js"
    );
    const ta = document.createElement("textarea");
    ta.id = "desc-sync-ut";
    ta.value = "initial";
    const ctrl = new TaskDescriptionSectionController({
      textarea: ta,
      t,
      getLocale: () => "en",
      getWorkspaceId: () => "wks_1" as WorkspaceId,
      getProjectId: () => "prj_1" as any,
      getTaskId: () => "tsk_1" as TaskPublicId,
      isReadOnly: () => false,
      isDestroyed: () => false,
    });
    document.body.append(ctrl.element);

    // Click preview to mount the lazy rich editor.
    ctrl.element.querySelector<HTMLElement>("[data-task-desc-preview]")!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(capturedOnChange).toBeDefined();

    // Editor-originated change updates textarea and dispatches input without echoing setMarkdown.
    capturedOnChange!("from editor");
    expect(ta.value).toBe("from editor");
    expect(setMarkdown).not.toHaveBeenCalled();

    // External upload completion updates textarea and dispatches input -> synced into editor!
    ta.value = "from editor\n![img](/api/v1/attachments/att_42)";
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    expect(setMarkdown).toHaveBeenCalledTimes(1);
    expect(setMarkdown).toHaveBeenCalledWith(
      "from editor\n![img](/api/v1/attachments/att_42)",
    );

    ctrl.destroy();
    ctrl.element.remove();
    vi.doUnmock("@prood/feature-knowledge/browser/markdown-editor");
    vi.resetModules();
  });

  it("preserves literal newlines in multi-line Markdown paragraphs", () => {
    const el = renderMarkdownToElement("Line 1\nLine 2");
    expect(el.textContent).toBe("Line 1\nLine 2");
    expect(el.querySelectorAll("br")).toHaveLength(0);
  });

  it("skips inline code spans and escapes when matching closing emphasis delimiters", () => {
    const el = renderMarkdownToElement(
      "**Use `a**b` here** and *keep `x*y` ok* and ~~cut `p~~q` end~~",
    );
    const strong = el.querySelector("strong");
    expect(strong).not.toBeNull();
    expect(strong!.querySelector("code")?.textContent).toBe("a**b");
    expect(strong!.textContent).toBe("Use a**b here");

    const em = el.querySelector("em");
    expect(em).not.toBeNull();
    expect(em!.querySelector("code")?.textContent).toBe("x*y");
    expect(em!.textContent).toBe("keep x*y ok");

    const del = el.querySelector("del");
    expect(del).not.toBeNull();
    expect(del!.querySelector("code")?.textContent).toBe("p~~q");
    expect(del!.textContent).toBe("cut p~~q end");
  });

  it("normalizes tilde-fenced code blocks to backtick fences for Nobita import without corrupting content", async () => {
    const { normalizeTildeFencesForEditor } = await import(
      "../../packages/features/knowledge/browser/markdown-editor.js"
    );
    const input = [
      "~~~js",
      'const s = "**literal**";',
      "~~~",
      "",
      "~~~md",
      "```",
      "nested backticks",
      "```",
      "~~~",
    ].join("\n");
    const normalized = normalizeTildeFencesForEditor(input);
    expect(normalized).toBe(
      [
        "```js",
        'const s = "**literal**";',
        "```",
        "",
        "````md",
        "```",
        "nested backticks",
        "```",
        "````",
      ].join("\n"),
    );
  });

  it("shows retry button on initial load failure and recovers on click", async () => {
    let calls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        calls += 1;
        if (calls === 1) {
          return Promise.resolve(new Response("{}", { status: 500 }));
        }
        return Promise.resolve(
          new Response(
            JSON.stringify({
              contractVersion: 1,
              taskId: "tsk_1",
              taskReactions: [],
              commentReactions: {},
            }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          ),
        );
      }),
    );

    const store = new TaskReactionsStore({
      taskId: "tsk_1" as TaskPublicId,
      getWorkspaceId: () => "wks_1" as WorkspaceId,
      canWrite: () => true,
      isDeleted: () => false,
      isDestroyed: () => false,
      t,
    });
    const bar = new ReactionBarView({
      store,
      canWrite: () => true,
      t,
    });
    await store.load();
    const retryBtn = bar.element.querySelector<HTMLButtonElement>("[data-reaction-retry]");
    expect(retryBtn).not.toBeNull();
    retryBtn!.click();
    await new Promise((r) => setTimeout(r, 0));
    expect(bar.element.querySelector("[data-reaction-retry]")).toBeNull();
    expect(store.isLoaded()).toBe(true);
    bar.destroy();
  });
});
