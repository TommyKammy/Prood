import type { ProjectMemberDto } from "@prood/contracts";
import { el } from "../dom.js";
import { getTheme } from "../theme.js";
import type { TaskPaneSectionHost } from "./types.js";

type EditorModule = typeof import("@prood/feature-knowledge/browser/markdown-editor");
type Editor = ReturnType<EditorModule["mountMarkdownEditor"]>;

/** TimelineKit owns submission, permissions and drafts. Nobita edits its Markdown value. */
export function mountCommentEditor(options: {
  host: TaskPaneSectionHost;
  editing?: boolean;
  textarea: HTMLTextAreaElement;
  toolbar: HTMLElement;
  signal: AbortSignal;
  getMembers: () => ProjectMemberDto[];
  resetPreview: () => void;
  closeMentions: () => void;
}) {
  const { host, textarea, toolbar, signal } = options;
  const t = host.t;
  const mode = options.editing ? "data-comment-edit-mode" : "data-comment-mode";
  const modes = el("div", { cls: "prood-comment-modes prood-desc-mode-group" });
  const rich = el("button", { type: "button", cls: "prood-desc-mode-btn", text: t("desc.modeRich"), attrs: { [mode]: "rich" } });
  const raw = el("button", { type: "button", cls: "prood-desc-mode-btn", text: t("desc.modeMarkdown"), attrs: { [mode]: "markdown" } });
  modes.append(rich, raw);
  const preview = el("button", { type: "button", attrs: {
    [options.editing ? "data-comment-edit-start" : "data-comment-start"]: true,
  } });
  const mount = el("div", { attrs: {
    [options.editing ? "data-comment-edit-editor" : "data-comment-editor"]: true, hidden: true,
  } });
  const row = el("div", { cls: "prood-comment-head" }, preview, modes);
  toolbar.before(row, mount);

  let editor: Editor | null = null;
  let loading = false;
  let markdown = false;
  let composing = false;
  let generation = 0;
  const locked = () => signal.aborted || host.isDestroyed() || host.isDeleted() ||
    !host.canWrite() || textarea.readOnly || textarea.disabled;
  const reset = () => {
    generation++;
    editor?.destroy();
    editor = null;
    loading = false;
    mount.replaceChildren();
    mount.hidden = true;
  };
  const sync = () => {
    if (signal.aborted) return;
    const disabled = locked();
    if (rich.textContent !== t("desc.modeRich")) rich.textContent = t("desc.modeRich");
    if (raw.textContent !== t("desc.modeMarkdown")) raw.textContent = t("desc.modeMarkdown");
    preview.disabled = rich.disabled = raw.disabled = disabled;
    if (editor) {
      editor.setReadonly(disabled);
      editor.setMarkdown(textarea.value);
    }
    if (!markdown) {
      const label = loading ? t("desc.loadingEditor") : textarea.value || textarea.placeholder;
      if (preview.textContent !== label) preview.textContent = label;
    }
    preview.hidden = markdown || !!editor;
    toolbar.hidden = !markdown;
    if (!markdown) textarea.hidden = true;
    rich.setAttribute("aria-pressed", String(!markdown));
    raw.setAttribute("aria-pressed", String(markdown));
    rich.classList.toggle("is-active", !markdown);
    raw.classList.toggle("is-active", markdown);
  };
  const useMarkdown = (focus: boolean) => {
    if (composing) return;
    reset();
    markdown = true;
    textarea.hidden = false;
    sync();
    if (focus) textarea.focus();
  };
  const activate = async (focus = true) => {
    if (locked() || loading || composing) return;
    if (editor) return editor.focus();
    options.resetPreview();
    options.closeMentions();
    markdown = false;
    loading = true;
    const token = ++generation;
    sync();
    if (focus) preview.focus({ preventScroll: true });
    try {
      const mod = await import("@prood/feature-knowledge/browser/markdown-editor");
      if (signal.aborted || token !== generation) return;
      loading = false;
      if (locked() || !mount.isConnected) { sync(); return; }
      const shouldFocus = preview.matches(":focus") || rich.matches(":focus");
      mount.hidden = false;
      editor = mod.mountMarkdownEditor({
        container: mount, layout: "comment", markdown: textarea.value,
        locale: host.opts.i18n.getLocale(), theme: getTheme(),
        placeholder: textarea.placeholder || t("taskPane.commentEdit"),
        getMentionMembers: () => options.getMembers().filter(m => m.effectiveRole !== null),
        onChange: value => {
          if (locked() || token !== generation || textarea.value === value) return;
          textarea.value = value;
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        },
      });
      sync();
      if (shouldFocus) editor.focus();
    } catch {
      if (!signal.aborted && token === generation) useMarkdown(preview.matches(":focus"));
    }
  };
  raw.addEventListener("click", () => { if (!markdown) useMarkdown(true); });
  preview.addEventListener("click", () => void activate());
  rich.addEventListener("click", () => void activate());
  // Forward composition to TimelineKit so its submit guard also covers the nested editor.
  for (const type of ["compositionstart", "compositionend"]) {
    mount.addEventListener(type, () => {
      composing = type === "compositionstart";
      textarea.dispatchEvent(new Event(type));
    });
  }
  textarea.addEventListener("input", sync, { signal });
  const observer = typeof MutationObserver === "undefined" ? null : new MutationObserver(sync);
  observer?.observe(textarea, { attributes: true, attributeFilter: ["readonly", "disabled", "placeholder"] });
  sync();
  signal.addEventListener("abort", () => {
    observer?.disconnect();
    reset();
    row.remove();
    mount.remove();
    toolbar.hidden = false;
    textarea.hidden = false;
  }, { once: true });
  return {
    activate,
    focus: () => editor ? editor.focus() : (markdown ? textarea : preview).focus(),
    setTheme: () => editor?.setTheme(getTheme()),
    clear: () => {
      if (signal.aborted) return;
      // Destroy the undo history as well as the document on post or discard.
      reset();
      sync();
    },
  };
}
