import {
  blocksToMarkdown,
  createDoc,
  markdownToBlocks,
  type Block,
  type Doc,
  type InlineRun,
} from "@nobita/core";
import {
  createEditor,
  type MentionItem,
  type NobitaEditor,
  type NobitaOptions,
} from "@nobita/element/lite";
import { ja as nobitaJa } from "@nobita/element/locales/ja";
import {
  findMentionSpans,
  parseAttachmentProxyPath,
  unescapeMentionMarkdown,
  type LocaleCode,
} from "@prood/domain";

export interface MountMarkdownEditorOptions {
  container: HTMLElement;
  markdown: string;
  readonly?: boolean;
  locale?: LocaleCode;
  theme?: "light" | "dark";
  placeholder?: string;
  onChange?: (markdown: string) => void;
  getMentionMembers?: () => ReadonlyArray<{
    userId: string;
    email: string;
    displayName?: string | null;
  }>;
  uploadImage?: (file: File) => Promise<{ src: string; alt?: string }>;
  onBlockedMediaUrl?: (url: string) => void;
}

export interface MarkdownEditorHandle {
  getMarkdown(): string;
  setMarkdown(markdown: string): void;
  focus(): void;
  setReadonly(readonly: boolean): void;
  setTheme(theme: "light" | "dark"): void;
  destroy(): void;
}

const hiddenTitleRoots = new WeakSet<ShadowRoot>();

function ensureHideTitleStylesheet(root: ShadowRoot): void {
  if (
    hiddenTitleRoots.has(root) ||
    typeof CSSStyleSheet === "undefined" ||
    !("adoptedStyleSheets" in root)
  ) {
    return;
  }
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    :host {
      --nb-min-height: 5.5rem;
      --nb-page-padding-y: 0.45rem;
      --nb-page-padding-x: 0.65rem;
      --nb-page-padding-bottom: 0.65rem;
    }
    .nb-title-wrap {
      display: none !important;
    }
    .nb-page {
      padding: 0.45rem 0.65rem !important;
      min-height: 5.5rem;
    }
  `);
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  hiddenTitleRoots.add(root);
}

/**
 * Restores `marks.mention` on `@identifier` tokens inside plain inline runs
 * after `markdownToBlocks()` (since `@nobita/core` does not parse mentions
 * back from Markdown).
 */
function hydrateMentionMarksInRuns(runs: InlineRun[]): InlineRun[] {
  const next: InlineRun[] = [];
  for (const run of runs) {
    if (
      !run.text ||
      run.marks?.code ||
      run.marks?.mention ||
      !run.text.includes("@")
    ) {
      next.push(run);
      continue;
    }
    const spans = findMentionSpans(run.text);
    if (spans.length === 0) {
      next.push(run);
      continue;
    }
    let cursor = 0;
    for (const span of spans) {
      if (span.start < cursor) continue;
      if (span.start > cursor) {
        next.push({ ...run, text: run.text.slice(cursor, span.start) });
      }
      const matched = run.text.slice(span.start, span.end);
      next.push({
        text: matched,
        marks: {
          ...(run.marks ?? {}),
          mention: { id: span.identifier, label: span.identifier },
        },
      });
      cursor = span.end;
    }
    if (cursor < run.text.length) {
      next.push({ ...run, text: run.text.slice(cursor) });
    }
  }
  return next;
}

function hydrateMentionMarksInBlocks(blocks: Block[]): Block[] {
  return blocks.map((block) => {
    const text = Array.isArray(block.text)
      ? hydrateMentionMarksInRuns(block.text)
      : block.text;
    const children = Array.isArray(block.children)
      ? hydrateMentionMarksInBlocks(block.children)
      : block.children;
    return {
      ...block,
      text,
      children,
    };
  });
}

function docFromMarkdown(markdown: string): Doc {
  const normalized = typeof markdown === "string" ? markdown.replace(/\r\n?/g, "\n") : "";
  const doc = createDoc({ title: "" });
  if (!normalized.trim()) {
    return doc;
  }
  const parsed = markdownToBlocks(normalized, { extractTitle: false });
  if (parsed.blocks.length > 0) {
    doc.blocks = hydrateMentionMarksInBlocks(parsed.blocks);
  }
  return doc;
}

function docToCanonicalMarkdown(doc: Doc): string {
  const raw = blocksToMarkdown(doc, { title: false });
  if (raw.trim() === "") {
    return "";
  }
  return unescapeMentionMarkdown(raw).replace(/\n+$/, "");
}

function sanitizeImageOnlyMediaUrl(raw: string): string | null {
  const attId = parseAttachmentProxyPath(raw);
  if (!attId) {
    return null;
  }
  return `/api/v1/attachments/${attId}`;
}

export function mountMarkdownEditor(
  options: MountMarkdownEditorOptions,
): MarkdownEditorHandle {
  let applyingExternal = false;
  let lastEmitted = options.markdown ?? "";

  const editorOptions: NobitaOptions = {
    doc: docFromMarkdown(lastEmitted),
    readonly: options.readonly ?? false,
    theme: options.theme ?? "light",
    ...(options.locale === "ja" ? { dictionary: nobitaJa } : {}),
    ...(options.placeholder !== undefined ? { placeholder: options.placeholder } : {}),
    sanitizeMediaUrl: (raw, _kind) => sanitizeImageOnlyMediaUrl(raw),
    ...(options.onBlockedMediaUrl
      ? {
          onBlockedMediaUrl: (url) => {
            options.onBlockedMediaUrl?.(url);
          },
        }
      : {}),
    ...(options.getMentionMembers
      ? {
          mentionProvider: {
            search: (query: string): readonly MentionItem[] => {
              const members = options.getMentionMembers?.() ?? [];
              const q = query.trim().toLowerCase();
              const filtered = q
                ? members.filter(
                    (m) =>
                      m.email.toLowerCase().includes(q) ||
                      (m.displayName ?? "").toLowerCase().includes(q),
                  )
                : members;
              return filtered.slice(0, 8).map((m) => ({
                id: m.userId,
                // Whitespace-free email keeps `@identifier` mention tokens unambiguous in Markdown.
                label: m.email,
                kind: "user",
                ...(m.displayName ? { keywords: [m.displayName] } : {}),
              }));
            },
          },
        }
      : {}),
    ...(options.uploadImage ? { uploadImage: options.uploadImage } : {}),
    onChange: (doc) => {
      if (applyingExternal) {
        return;
      }
      const md = docToCanonicalMarkdown(doc);
      lastEmitted = md;
      options.onChange?.(md);
    },
  };

  const editor: NobitaEditor = createEditor(options.container, editorOptions);
  if (editor.root) {
    ensureHideTitleStylesheet(editor.root);
  }

  return {
    getMarkdown(): string {
      return docToCanonicalMarkdown(editor.getDoc());
    },
    setMarkdown(markdown: string): void {
      if (markdown === lastEmitted) {
        return;
      }
      applyingExternal = true;
      try {
        lastEmitted = markdown;
        editor.setDoc(docFromMarkdown(markdown), { history: false });
      } finally {
        applyingExternal = false;
      }
    },
    focus(): void {
      editor.focus();
    },
    setReadonly(readonly: boolean): void {
      editor.setReadonly(readonly);
    },
    setTheme(theme: "light" | "dark"): void {
      editor.setTheme(theme);
    },
    destroy(): void {
      editor.destroy();
    },
  };
}
