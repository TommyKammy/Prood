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
  layout?: "description" | "comment";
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

function ensureHideTitleStylesheet(root: ShadowRoot, layout: MountMarkdownEditorOptions["layout"]): void {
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
    ${layout === "description" ? `
      :host { --nb-tail-min-height: 12px; }
      .nb-page { padding-inline-start: 56px !important; }
      .nb-gutter { left: -52px; opacity: 1; }
    ` : layout === "comment" ? `
      :host { --nb-min-height: 2rem; --nb-tail-min-height: 8px; }
      .nb-root { font-size: 14px; }
      .nb-page { padding: .3rem .55rem !important; min-height: 2rem; }
      .nb-gutter { display: none; }
    ` : ""}
    .nb-menu-item[hidden] {
      display: none !important;
    }
  `);
  root.adoptedStyleSheets = [...root.adoptedStyleSheets, sheet];
  hiddenTitleRoots.add(root);
}

const DATABASE_MENU_LABELS = new Set<string>([
  "Database",
  nobitaJa["Database"] ?? "データベース",
]);

function isDatabaseMenuItem(el: Element | null): boolean {
  if (!el || !el.matches(".nb-menu-item")) {
    return false;
  }
  const label = el.querySelector(".nb-menu-label")?.textContent?.trim();
  return typeof label === "string" && DATABASE_MENU_LABELS.has(label);
}

function hideDatabaseMenuItems(root: ShadowRoot): void {
  for (const item of root.querySelectorAll("#nb-menu .nb-menu-item")) {
    if (isDatabaseMenuItem(item)) {
      item.setAttribute("hidden", "");
      item.setAttribute("aria-hidden", "true");
    }
  }
}

function hasDatabaseBlock(blocks: readonly Block[]): boolean {
  for (const block of blocks) {
    if (block.type === "database") {
      return true;
    }
    if (Array.isArray(block.children) && hasDatabaseBlock(block.children)) {
      return true;
    }
  }
  return false;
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

function parseBlockquotePrefix(line: string): {
  quotePrefix: string;
  indent: string;
  rest: string;
} {
  let i = 0;
  while (i < line.length) {
    let spaces = 0;
    let j = i;
    while (j < line.length && spaces < 3 && line[j] === " ") {
      j += 1;
      spaces += 1;
    }
    if (j < line.length && line[j] === ">") {
      j += 1;
      if (j < line.length && (line[j] === " " || line[j] === "\t")) {
        j += 1;
      }
      i = j;
    } else {
      break;
    }
  }
  let indentEnd = i;
  while (indentEnd < line.length && indentEnd - i < 3 && line[indentEnd] === " ") {
    indentEnd += 1;
  }
  return {
    quotePrefix: line.slice(0, i),
    indent: line.slice(i, indentEnd),
    rest: line.slice(indentEnd),
  };
}

function countLeadingChar(text: string, ch: "`" | "~"): number {
  let count = 0;
  while (count < text.length && text[count] === ch) {
    count += 1;
  }
  return count;
}

/**
 * Normalizes tilde-fenced code blocks (`~~~`) into backtick-fenced code blocks
 * (` ``` ` or longer when body contains backtick runs) because `@nobita/core`'s
 * `markdownToBlocks()` only recognizes backtick fences.
 */
export function normalizeTildeFencesForEditor(markdown: string): string {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  if (!normalized.includes("~~~")) {
    return normalized;
  }
  const lines = normalized.split("\n");
  const out: string[] = [];
  let i = 0;
  let activeBacktick: { prefix: string; len: number } | null = null;

  while (i < lines.length) {
    const line = lines[i]!;
    const parsed = parseBlockquotePrefix(line);
    if (activeBacktick) {
      out.push(line);
      const btLen = countLeadingChar(parsed.rest, "`");
      if (
        btLen >= activeBacktick.len &&
        parsed.quotePrefix === activeBacktick.prefix &&
        parsed.rest.slice(btLen).trim() === ""
      ) {
        activeBacktick = null;
      }
      i += 1;
      continue;
    }

    const btOpenLen = countLeadingChar(parsed.rest, "`");
    if (btOpenLen >= 3) {
      activeBacktick = { prefix: parsed.quotePrefix, len: btOpenLen };
      out.push(line);
      i += 1;
      continue;
    }

    const tildeOpenLen = countLeadingChar(parsed.rest, "~");
    if (tildeOpenLen >= 3) {
      const prefix = parsed.quotePrefix;
      const indent = parsed.indent;
      const openLen = tildeOpenLen;
      const info = parsed.rest.slice(tildeOpenLen);
      const bodyLines: string[] = [];
      let closed = false;
      i += 1;
      while (i < lines.length) {
        const cur = lines[i]!;
        if (prefix && !cur.startsWith(prefix.trimEnd())) {
          break;
        }
        const curParsed = parseBlockquotePrefix(cur);
        const curTildeLen = countLeadingChar(curParsed.rest, "~");
        if (
          curTildeLen >= openLen &&
          curParsed.quotePrefix === prefix &&
          curParsed.rest.slice(curTildeLen).trim() === ""
        ) {
          closed = true;
          i += 1;
          break;
        }
        bodyLines.push(cur);
        i += 1;
      }
      const joined = bodyLines.join("\n");
      let fenceLen = 3;
      for (const m of joined.matchAll(/`{3,}/g)) {
        if (m[0].length >= fenceLen) {
          fenceLen = m[0].length + 1;
        }
      }
      const fence = "`".repeat(fenceLen);
      out.push(`${prefix}${indent}${fence}${info}`);
      for (const bLine of bodyLines) {
        out.push(bLine);
      }
      if (closed) {
        out.push(`${prefix}${indent}${fence}`);
      } else {
        // Close unclosed fence only at end so Nobita parses it as code, not literal text.
        out.push(`${prefix}${indent}${fence}`);
      }
      continue;
    }

    out.push(line);
    i += 1;
  }

  return out.join("\n");
}

function docFromMarkdown(markdown: string): Doc {
  const normalized =
    typeof markdown === "string"
      ? normalizeTildeFencesForEditor(markdown)
      : "";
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
  let destroyed = false;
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
      if (hasDatabaseBlock(doc.blocks)) {
        // Markdown-only descriptions cannot preserve database schemas/views;
        // revert instead of emitting lossy Markdown.
        queueMicrotask(() => {
          if (destroyed) return;
          applyingExternal = true;
          try {
            editor.setDoc(docFromMarkdown(lastEmitted), { history: false });
          } finally {
            applyingExternal = false;
          }
        });
        return;
      }
      const md = docToCanonicalMarkdown(doc);
      lastEmitted = md;
      options.onChange?.(md);
    },
  };

  const editor: NobitaEditor = createEditor(options.container, editorOptions);
  const root = editor.root;
  let menuObserver: MutationObserver | null = null;
  const blockMenuPointerOrClick = (ev: Event) => {
    const target = ev.target;
    if (
      target instanceof Element &&
      isDatabaseMenuItem(target.closest(".nb-menu-item"))
    ) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  };
  const blockMenuEnter = (ev: Event) => {
    if (!(ev instanceof KeyboardEvent) || ev.key !== "Enter" || !root) return;
    const active = root.querySelector('#nb-menu .nb-menu-item[data-active="true"]');
    if (isDatabaseMenuItem(active)) {
      ev.preventDefault();
      ev.stopImmediatePropagation();
    }
  };
  if (root) {
    ensureHideTitleStylesheet(root, options.layout);
    if (options.layout && options.placeholder) {
      const body = root.querySelector<HTMLElement>(".nb-body");
      if (body) {
        body.setAttribute("aria-label", options.placeholder);
        body.tabIndex = 0;
      }
    }
    hideDatabaseMenuItems(root);
    if (typeof MutationObserver !== "undefined") {
      menuObserver = new MutationObserver(() => {
        if (!destroyed) {
          hideDatabaseMenuItems(root);
        }
      });
      menuObserver.observe(root, { childList: true, subtree: true });
    }
    root.addEventListener("pointerdown", blockMenuPointerOrClick, true);
    root.addEventListener("click", blockMenuPointerOrClick, true);
    root.addEventListener("keydown", blockMenuEnter, true);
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
      destroyed = true;
      menuObserver?.disconnect();
      menuObserver = null;
      if (root) {
        root.removeEventListener("pointerdown", blockMenuPointerOrClick, true);
        root.removeEventListener("click", blockMenuPointerOrClick, true);
        root.removeEventListener("keydown", blockMenuEnter, true);
      }
      editor.destroy();
    },
  };
}
